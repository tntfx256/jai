// A fake DebuggerLike that answers the commands the CDP session sends from a recorded page (test/fixtures/ax/*.json): the frame tree,
// each frame's accessibility tree, and the attributes and frame ids of nodes. A cross-site frame (one the recording gave its own
// session) answers only on that session, as in Chromium. It records every command, and `emit` plays a page's events.
//
// Sessions are strict, as in Chromium: a node id means something only within the session (process) that holds the node (the recordings
// repeat ids across processes, as the browser does), a command that names a frame must go to the session the frame lives in, and the
// page's own session has none of the frames of another process in its frame tree (a child session's tree has its own frame, which
// names its parent, and the frames of its own process inside it). A frame nested in a cross-site frame belongs to that frame's session
// unless the recording gave it one too.
//
// Isolated worlds are per frame, as in Chromium: `Page.createIsolatedWorld` gives each frame its own context (MAIN is 7, a frame
// "F1" is 101), and `DOM.resolveNode` refuses a node whose frame is not the context's (a node is wrapped in the world it is resolved
// in; a test that resolves a frame's node in the page's world must fail). A frame of another process (one the recording gave a
// session) has no world in the page's session, and a frame a test removed (`removeFrame`) has none anywhere.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const loadCapture = (name) =>
  JSON.parse(readFileSync(join(here, "ax", name + ".json"), "utf8"));

/** A handler returns this to leave the command to the fake's own answer. */
export const NEXT = Symbol("next");

const frameIdOf = (key) => (key === "main" ? "MAIN" : key.toUpperCase());

export function fakeDebugger({
  capture = null,
  handlers = {},
  hang = [],
  clock = null,
  delays = {},
} = {}) {
  const listeners = { message: [], detach: [] };
  const commands = [];
  // The events being delivered right now: Electron delivers an event inside the browser's own call, and a command sent from inside
  // `Target.attachedToTarget` is not like one sent later (measured, Electron 45.5: a resume sent there leaves the frame paused for
  // good, and a detach of a worker there crashes the app). `reentrant` lists what was sent from inside one.
  const delivering = [];
  const reentrant = [];
  // Which session announced each target, and the commands that were answered with an error: a detach goes on the session that
  // announced the target ("No session with given id" on any other, as in Chromium: a worker of a frame of another site is the frame's).
  const announcedBy = new Map();
  const failures = [];
  let attached = false;
  let page = capture;
  const frames = () => Object.entries(page?.frames ?? {});
  const byFrameId = (frameId) => frames().find(([key]) => frameIdOf(key) === frameId);
  const bySession = (sessionId) => frames().find(([, frame]) => frame.session === sessionId);
  /** The key of the frame whose document holds the iframe element of `key`. */
  const parentKey = (key) =>
    frames().find(([, frame]) => Object.values(frame.iframes ?? {}).includes(key))?.[0];
  /** The session a frame lives in: its own when the recording gave it one, else that of the frame around it ("" is the page's). */
  const sessionOfKey = (key) => {
    const frame = page.frames[key];
    if (frame?.session) return frame.session;
    const parent = parentKey(key);
    return parent === undefined ? "" : sessionOfKey(parent);
  };
  /** The frames (key, frame) of one session's process. */
  const inSession = (sessionId) =>
    frames().filter(([key]) => sessionOfKey(key) === (sessionId ?? ""));
  const urlOf = (key) =>
    page.frames[key].url ||
    page.frames[key].nodes[0]?.properties?.find((p) => p.name === "url")?.value?.value ||
    "";
  /** context id -> { frameId, sessionId } of the worlds made so far. */
  const contexts = new Map();
  const removed = new Set();
  /** The frame (key, frame) that holds a node, within one session's process: a node id means something only there. */
  const frameOfNode = (backendNodeId, sessionId) =>
    inSession(sessionId).find(([, f]) => f.nodes.some((n) => n.backendDOMNodeId === backendNodeId));
  /** The session an object id was made in ("" for the page's), when it is one `DOM.resolveNode` made. */
  const sessionOfObject = (objectId) =>
    /^node-(?:(.+)-)?\d+$/.exec(String(objectId ?? ""))?.[1] ?? "";
  const answer = (method, params, sessionId) => {
    if (
      method === "Target.detachFromTarget" &&
      announcedBy.has(params.sessionId) &&
      announcedBy.get(params.sessionId) !== (sessionId ?? "")
    )
      throw new Error("No session with given id");
    // Code runs on an object only in the session that made it.
    if (method === "Runtime.callFunctionOn") {
      for (const objectId of [params.objectId, ...(params.arguments ?? []).map((a) => a.objectId)])
        if (objectId?.startsWith("node-") && sessionOfObject(objectId) !== (sessionId ?? ""))
          throw new Error("Could not find object with given id");
    }
    if (handlers[method]) {
      const handled = handlers[method](params, sessionId);
      if (handled !== NEXT) return handled;
    }
    switch (method) {
      case "Page.getFrameTree": {
        if (!page)
          return { frameTree: { frame: { id: "MAIN", url: "about:blank" }, childFrames: [] } };
        // The frames of the session's own process only: a frame in a process of its own is a hole in its parent's tree.
        const mine = sessionId ? bySession(sessionId)?.[0] : "main";
        if (mine === undefined) throw new Error("Session with given id not found.");
        const treeOf = (key) => ({
          frame: {
            id: frameIdOf(key),
            url: urlOf(key),
            ...(key === mine && parentKey(key) !== undefined
              ? { parentId: frameIdOf(parentKey(key)) }
              : {}),
          },
          childFrames: Object.values(page.frames[key].iframes ?? {})
            .filter((child) => !page.frames[child].session)
            .map(treeOf),
        });
        const tree = treeOf(mine);
        if (!sessionId) tree.frame.url = page?.url ?? "about:blank";
        return { frameTree: tree };
      }
      case "Accessibility.getFullAXTree": {
        const target = params?.frameId
          ? byFrameId(params.frameId)
          : sessionId
            ? bySession(sessionId)
            : byFrameId("MAIN");
        // A frame with a session of its own is not in the page session's process.
        if (!target || (params?.frameId && sessionOfKey(target[0]) !== (sessionId ?? "")))
          throw new Error("Frame with the given id was not found.");
        return { nodes: target[1].nodes };
      }
      case "DOM.describeNode": {
        const id = String(params.backendNodeId);
        // The frame of an iframe element, and the attributes of a node, searched in the frames of the session that holds it.
        for (const [, frame] of inSession(sessionId)) {
          if (frame.iframes?.[id])
            return {
              node: {
                frameId: frameIdOf(frame.iframes[id]),
                ...(frame.attributes?.[id] ? { attributes: frame.attributes[id] } : {}),
              },
            };
          if (frame.attributes?.[id]) return { node: { attributes: frame.attributes[id] } };
        }
        return { node: {} };
      }
      // The isolated world and a node resolved in it: enough for the actions' page-side calls, which a test answers itself
      // (handlers["Runtime.callFunctionOn"]).
      case "Page.createIsolatedWorld": {
        const entry = byFrameId(params.frameId);
        // A frame of another process is not in the page's session (nor the page's frame in a child's); a removed frame is nowhere.
        if (removed.has(params.frameId) || (entry && sessionOfKey(entry[0]) !== (sessionId ?? "")))
          throw new Error("No frame for given id found");
        const executionContextId =
          params.frameId === "MAIN" ? 7 : 100 + Number(String(params.frameId).replace(/\D/g, ""));
        contexts.set(executionContextId, { frameId: params.frameId, sessionId });
        return { executionContextId };
      }
      case "DOM.resolveNode": {
        const context = contexts.get(params.executionContextId);
        if (context && (context.sessionId ?? "") !== (sessionId ?? ""))
          throw new Error("Cannot find context with specified id");
        const owner = context && frameOfNode(params.backendNodeId, sessionId);
        if (owner && frameIdOf(owner[0]) !== context.frameId)
          throw new Error(
            `Node ${params.backendNodeId} is in frame ${frameIdOf(owner[0])}, not in the context's frame ${context.frameId}`,
          );
        // An object id means something only in the session that made it: a child session's carry its name.
        return {
          object: { objectId: "node-" + (sessionId ? sessionId + "-" : "") + params.backendNodeId },
        };
      }
      // The page's scroll position, which `DOM.getNodeForLocation` needs added to a viewport point (a test sets `fake.scroll`), and the
      // size the page is laid out at: the override's (`fake.viewport`, 1280x800 until one is sent).
      case "Page.getLayoutMetrics": {
        const at = sessionId ? (fake.scrolls[sessionId] ?? { x: 0, y: 0 }) : fake.scroll;
        return {
          cssLayoutViewport: {
            pageX: at.x,
            pageY: at.y,
            clientWidth: fake.viewport.width,
            clientHeight: fake.viewport.height,
          },
        };
      }
      case "Emulation.setDeviceMetricsOverride": {
        // What the browser keeps of an override: the size the page is laid out at (a width or a height of 0 would clear it).
        if (params.width > 0 && params.height > 0)
          fake.viewport = { width: params.width, height: params.height };
        return {};
      }
      case "DOM.getFrameOwner": {
        // The iframe element of the frame, in the document that holds it, which must be in the session the command went to.
        const entry = byFrameId(params.frameId);
        const parent = entry && parentKey(entry[0]);
        if (!entry || parent === undefined || removed.has(params.frameId))
          throw new Error("Frame with the given id was not found.");
        if (sessionOfKey(parent) !== (sessionId ?? ""))
          throw new Error("Frame with the given id does not belong to the target.");
        for (const [id, child] of Object.entries(page.frames[parent].iframes))
          if (frameIdOf(child) === params.frameId) return { backendNodeId: Number(id) };
        throw new Error("Frame with the given id does not belong to the target.");
      }
      // The click probe (ARM_CLICK, CLICK_RECEIVED): by default the element hears a press that was sent after it was armed, as a page
      // does; a test sets `fake.click.received` to false (the press went elsewhere) or "gone" (the element's world went away).
      case "Runtime.callFunctionOn": {
        const fn = params.functionDeclaration ?? "";
        if (fn.includes("jai:armMove")) return { result: { value: true } };
        if (fn.includes("jai:moveReceived")) return { result: { value: fake.move } };
        if (fn.includes("jai:armClick")) {
          if (fake.click.arm === "gone") throw new Error("Cannot find context with specified id");
          fake.click.armedAt = commands.length;
          return { result: { value: fake.click.arm } };
        }
        if (fn.includes("jai:clickReceived")) {
          if (fake.click.received === "gone")
            throw new Error(fake.click.goneWith ?? "Cannot find context with specified id");
          const pressed = commands
            .slice(fake.click.armedAt ?? commands.length)
            .some(
              (c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mousePressed",
            );
          const received = fake.click.received === "auto" ? pressed : fake.click.received;
          fake.click.armedAt = undefined;
          return { result: { value: { received } } };
        }
        return {};
      }
      default:
        return {};
    }
  };
  const fake = {
    move: { received: true, ambiguous: false },
    click: { arm: true, received: "auto", armedAt: undefined },
    commands,
    methods: () => commands.map((c) => c.method),
    attach() {
      attached = true;
      fake.attachedCount = (fake.attachedCount ?? 0) + 1;
    },
    detach() {
      attached = false;
    },
    isAttached: () => attached,
    on(event, listener) {
      listeners[event].push(listener);
    },
    removeListener(event, listener) {
      listeners[event] = listeners[event].filter((l) => l !== listener);
    },
    listenerCount: () => listeners.message.length + listeners.detach.length,
    sendCommand(method, params, sessionId) {
      // Electron throws "Empty session id is not allowed" for an explicit undefined or empty third argument; the fake does too.
      if (arguments.length > 2 && !sessionId)
        return Promise.reject(new Error("Empty session id is not allowed"));
      commands.push({ method, params, sessionId, at: clock?.now() });
      if (delivering.includes("Target.attachedToTarget")) reentrant.push({ method, sessionId });
      if (hang.includes(method)) return new Promise(() => {});
      return new Promise((resolve, reject) => {
        const fail = (error) => {
          failures.push({ method, sessionId, message: String(error.message) });
          reject(error);
        };
        const later =
          clock && delays[method] ? (fn) => clock.after(delays[method], fn) : queueMicrotask;
        later(() => {
          try {
            resolve(answer(method, params, sessionId));
          } catch (error) {
            fail(error);
          }
        });
      });
    },
    emit(method, params, sessionId) {
      if (method === "Target.attachedToTarget") announcedBy.set(params.sessionId, sessionId ?? "");
      delivering.push(method);
      try {
        for (const listener of listeners.message) listener({}, method, params, sessionId);
      } finally {
        delivering.pop();
      }
    },
    /** Commands sent from inside a `Target.attachedToTarget` event, in order. */
    reentrant,
    /** The commands the page answered with an error. */
    failures,
    /** The debugger detaching: the tab was closed or another client took it. */
    detachFromOutside(reason = "target closed") {
      attached = false;
      for (const listener of listeners.detach) listener({}, reason);
    },
    /**
     * Plays what Chromium does after Target.setAutoAttach: a session for each frame the recording gave one, announced in the session
     * of the frame around it (the page's own for a frame of the page; an outer frame's session for a frame of another site inside it).
     */
    attachChildren() {
      for (const [key, frame] of frames())
        if (frame.session) {
          const parent = parentKey(key);
          fake.emit(
            "Target.attachedToTarget",
            {
              sessionId: frame.session,
              targetInfo: {
                targetId: frameIdOf(key),
                type: "iframe",
                url: "",
                ...(parent === undefined ? {} : { parentFrameId: frameIdOf(parent) }),
              },
            },
            parent === undefined ? undefined : sessionOfKey(parent) || undefined,
          );
        }
    },
    scroll: { x: 0, y: 0 },
    /** The size the page is laid out at: what the last override said. */
    viewport: { width: 1280, height: 800 },
    /** The scroll position of a child session's layout viewport, by session id. */
    scrolls: {},
    setPage(next) {
      page = next;
    },
    /** Which frame a world (an execution context id) was made for, once `Page.createIsolatedWorld` made it. */
    frameOfContext: (id) => contexts.get(id)?.frameId,
    /** The frame is removed from the page: it has no world and no ref of it resolves. */
    removeFrame: (frameId) => removed.add(frameId),
    frameIdOf,
  };
  return fake;
}
