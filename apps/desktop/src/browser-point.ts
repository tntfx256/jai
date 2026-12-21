import type { DebuggerLike } from "./browser-port.ts";

/**
 * Point at an Element (docs/design/browser-pane.md, stage D): the person points at an element of the page in their own Browser tab, and it
 * becomes a reference in the chat. The page engine's own inspector draws the outline and its tag inside the page (`Overlay.setInspectMode`,
 * measured 2026-12-09 in a Browser view: it draws, and reports hover and click), so nothing of ours goes into the page but a script run in
 * an isolated world of the debugger's, which the page cannot see or change.
 *
 * What is taken at the click is a snapshot: the page's address, the element's role, name, a short path and its visible text (at most 200
 * characters). Never a form field's value: a field is named, and the text of anything picked is read from a copy with every field and
 * editable region taken out. A password field cannot be picked (seen from the engine's side, `DOM.describeNode`, not from the page).
 */

/** What the chat receives: the engine's `element` ref, without its id. */
export type PickedElement = {
  url: string;
  role: ElementRole;
  label: string;
  path: string;
  text: string;
  field?: boolean;
  /** The site of the frame from another site the element is in. */
  frame?: string;
};
export type ElementRole = "Button" | "Heading" | "Link" | "Text" | "Image" | "Field";

export const ELEMENT_TEXT = 200;
export const ELEMENT_LABEL = 120;
export const ELEMENT_PATH = 300;

/** The engine's outline: the accent at a quarter over the element, a solid accent edge, and its tag and size (no accessibility card). */
const HIGHLIGHT = {
  showInfo: true,
  showAccessibilityInfo: false,
  showStyles: false,
  contentColor: { r: 10, g: 132, b: 255, a: 0.22 },
  paddingColor: { r: 10, g: 132, b: 255, a: 0.12 },
  borderColor: { r: 10, g: 132, b: 255, a: 1 },
  marginColor: { r: 10, g: 132, b: 255, a: 0.06 },
};

/**
 * Run in the isolated world on the element: its tag, the facts that make it a field, a short path, its name and its text from a copy with
 * every form control and editable region removed. Nothing in the page is changed. (Copying a custom element runs its constructor in the
 * page's own world: the page learns nothing it did not have.) Its accessible name is never used for words: Chromium computes it from the
 * live page, with what is typed in a field, chosen in a select or written in an editor inside the element (measured 2026-12-09).
 */
const SNAPSHOT = `function () {
  const el = this.nodeType === 1 ? this : this.parentElement;
  if (!el) return null;
  const tag = el.localName;
  // Inside an editable region, or one itself: what is in it is what the person typed. It is named, never read.
  const inEditor = el.isContentEditable || Boolean(el.closest("[contenteditable]:not([contenteditable=false])"));
  const field = ["input", "textarea", "select", "option"].includes(tag) || inEditor;
  const landmarks = ["main", "nav", "header", "footer", "aside", "section", "article", "form", "dialog"];
  const steps = [];
  for (let at = el; at && at.nodeType === 1 && steps.length < 5; at = at.parentElement) {
    const id = at.id && at.id.length <= 40 ? "#" + at.id : "";
    const cls = at.classList && at.classList.length ? "." + [...at.classList].slice(0, 2).join(".") : "";
    steps.unshift(at.localName + (id || cls));
    if (at !== el && (landmarks.includes(at.localName) || at.localName === "body")) break;
  }
  // The text of a copy with every field and editable region taken out (a copy has no shadow root, so nothing of one either): the page's
  // own words, never what the person typed or chose.
  const words = (node) => {
    const copy = node.cloneNode(true);
    for (const inner of copy.querySelectorAll("input, textarea, select, option, [contenteditable], script, style, template, noscript"))
      inner.remove();
    return copy.textContent || "";
  };
  let name = el.getAttribute("aria-label") || "";
  if (!name && !inEditor && el.labels && el.labels.length) name = words(el.labels[0]);
  if (!name) name = el.getAttribute("placeholder") || el.getAttribute("name") || el.getAttribute("title") || el.getAttribute("alt") || "";
  const text = field ? "" : words(el);
  return { tag, field, path: steps.join(" › "), name: String(name), text: String(text) };
}`;

/** One line, no control or direction characters, cut to `max` characters (with an ellipsis). */
export function pageLine(value: unknown, max: number): string {
  const clean = String(value ?? "")
    .replace(/(?![‌‍])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (clean.length <= max) return clean;
  // Counted in UTF-16 units, as the engine checks the ref (`parseRefs`), and never cut inside a character.
  let cut = "";
  for (const char of clean) {
    if (cut.length + char.length > max - 1) break;
    cut += char;
  }
  return cut + "…";
}

/** The app's word for an accessibility role and a tag. */
export function roleOf(axRole: string | undefined, tag: string, field: boolean): ElementRole {
  if (field) return "Field";
  const role = (axRole ?? "").toLowerCase();
  if (
    /^(textbox|searchbox|combobox|checkbox|radio|switch|slider|spinbutton|listbox|option)$/.test(
      role,
    )
  )
    return "Field";
  if (/^(button|menuitem|menuitemcheckbox|menuitemradio|tab)$/.test(role)) return "Button";
  if (role === "link") return "Link";
  if (role === "heading") return "Heading";
  if (/^(img|image|figure|graphics-document)$/.test(role)) return "Image";
  if (tag === "button") return "Button";
  if (tag === "a") return "Link";
  if (/^h[1-6]$/.test(tag)) return "Heading";
  if (tag === "img" || tag === "svg" || tag === "picture" || tag === "canvas") return "Image";
  return "Text";
}

export type PointerOptions = {
  debugger: DebuggerLike;
  /** The page's address as the person and the model read it (a local page's `file:` address, never its token). */
  pageUrl(): string;
  /** What the strip says while pointing: the element under the pointer, or a reason it cannot be picked. */
  onHover(hover: { label: string } | { refused: string } | null): void;
  /** Keep physical presses out of the page while the agent owns the mouse. */
  onInputBlocked?(blocked: boolean): void;
  /** An element was picked: pointing goes on (more may be picked) until Done, Esc or the page goes. */
  onPick(element: PickedElement): void;
  /**
   * The sessions an agent's session has of the page's frames from other sites (browser.ts tracks them): the pointer uses them, and never
   * changes how the agent attaches. With none (no agent holds the debugger), the pointer attaches the frames itself, and lets them go.
   */
  frameSessions?(): { sessionId: string; url: string }[] | null;
  /** Pointing ended (picked, Esc, Done, or the page went): the inspector is off, and the pointer has let the debugger go. */
  onEnd(): void;
};

/** After the agent's last mouse command, how long the inspector waits before it takes the mouse again. */
export const RESUME_MS = 300;
const RESTORE_LIMIT_MS = 2_000;

export type Pointer = {
  /** Attaches (the debugger is shared with an agent's session that has the tab) and turns the engine's inspector on. */
  start(): Promise<void>;
  /** A key the person pressed while pointing: ↑ the parent, ↓ the first child, Return picks, Escape ends. */
  key(key: "up" | "down" | "enter" | "escape"): Promise<void>;
  /** Ends pointing and lets the debugger go. */
  stop(): void;
  /**
   * An agent working in the tab sends a mouse command: the inspector would take it as the person's pick, so it lets the mouse go until
   * the command is answered (`resume`), and takes it again `RESUME_MS` after the last.
   */
  pause(): Promise<void>;
  resume(): void;
  /** The inspector has let go of the mouse for the agent: a press of the person's now would reach the page, so it is dropped. */
  readonly paused: boolean;
  /**
   * An agent's session is about to attach: the frames the pointer attached itself are let go first, so the agent's own auto-attach
   * announces them to it. The pointer takes them up again from the agent's announcements.
   */
  yieldFrames(): void;
  /** The agent's session let go while pointing goes on: the pointer attaches the page's frames itself again. */
  takeFrames(): void;
  readonly active: boolean;
};

/** A password field, as the engine describes the node: never picked. */
const isPassword = (node: { localName?: string; attributes?: string[] }) => {
  if (node.localName !== "input") return false;
  const attributes = node.attributes ?? [];
  for (let i = 0; i + 1 < attributes.length; i += 2)
    if (
      attributes[i].toLowerCase() === "type" &&
      attributes[i + 1].trim().toLowerCase() === "password"
    )
      return true;
  return false;
};

type Seen = { refused: string } | { element: PickedElement };

export const PASSWORD_REFUSED = "Password fields can’t be added.";
export const GONE_REFUSED = "That element is gone.";
export const FRAME_REFUSED = "That element is inside a frame, and can’t be added.";
/** A frame session the pointer knows: whether it attached it itself, and the frame's site, for the label. */
type FrameSession = { own: boolean; host: string };
const hostIn = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
};

export function createPointer(options: PointerOptions): Pointer {
  const dbg = options.debugger;
  let active = false;
  let ended = false;
  /** The element under the pointer, or the one ↑ ↓ moved to, and the session it is in ("" for the page's own). */
  let current: { node: number; session: string } | null = null;
  /** The isolated worlds made for reading, by session and frame. */
  const worlds = new Map<string, number>();
  /** The sessions whose document has been asked for (`DOM.requestNode` needs it). */
  const documented = new Set<string>();
  /** The page's frames from other sites that pointing reaches, by session. */
  const frames = new Map<string, FrameSession>();
  /** The pointer turned auto-attach on itself (no agent holds the debugger): it turns it off at the end. */
  let autoAttached = false;
  /** Hover answers out of order are dropped: only the latest counts. */
  let hoverSeq = 0;
  /** The agent's mouse commands not answered yet, and the timer that gives the inspector the mouse back after the last. */
  let paused = 0;
  let resumeTimer: ReturnType<typeof setTimeout> | null = null;
  let restoreDeadline: ReturnType<typeof setTimeout> | null = null;
  let restoreGeneration = 0;
  let restoring = false;
  /** The inspector letting go of the mouse: every command that waits for it waits for the same answer, so they go out in their order. */
  let letGo: Promise<void> | null = null;
  const agentHasMouse = () => paused > 0 || resumeTimer !== null || restoring;

  // A frame session that went is never sent anything (browser-cdp.ts: a command to a session in its own detach turn ends the app): the
  // continuation of a command that settled after it went is refused here, at once.
  const send = (method: string, params?: object, session = ""): Promise<any> =>
    !session
      ? dbg.sendCommand(method, params)
      : frames.has(session)
        ? dbg.sendCommand(method, params, session)
        : Promise.reject(new Error("that frame is gone"));
  /** Every session the inspector runs in: the page's own, then its frames from other sites. */
  const sessions = () => ["", ...frames.keys()];
  const quietly = (sent: unknown) => void Promise.resolve(sent).catch(() => {});

  /** An isolated world of one frame of a session, made once. */
  async function worldOf(session: string, frameId: string): Promise<number> {
    const key = `${session}|${frameId}`;
    const known = worlds.get(key);
    if (known !== undefined) return known;
    const made = await send(
      "Page.createIsolatedWorld",
      { frameId, worldName: "jai-pointer", grantUniveralAccess: false },
      session,
    );
    worlds.set(key, made.executionContextId as number);
    return made.executionContextId as number;
  }
  /** The frames of a session, its own first: the page's frames of the same site are in the page's session. */
  async function framesOf(session: string): Promise<string[]> {
    const { frameTree } = await send("Page.getFrameTree", undefined, session);
    const ids: string[] = [];
    const walk = (tree: { frame: { id: string }; childFrames?: unknown[] }) => {
      ids.push(tree.frame.id);
      for (const child of (tree.childFrames ?? []) as (typeof tree)[]) walk(child);
    };
    walk(frameTree);
    return ids;
  }
  /** The node as an object of an isolated world of the frame it is in: the session's main frame, else each of its other frames. */
  async function resolve(
    backendNodeId: number,
    session: string,
  ): Promise<{ objectId: string; world: number }> {
    const ids = await framesOf(session);
    for (const frameId of ids) {
      // A world made before the frame went to another page is gone with that page: made again once.
      for (let attempt = 0; attempt < 2; attempt++) {
        const cached = worlds.has(`${session}|${frameId}`);
        try {
          const world = await worldOf(session, frameId);
          const { object } = await send(
            "DOM.resolveNode",
            { backendNodeId, executionContextId: world },
            session,
          );
          if (object?.objectId) return { objectId: object.objectId, world };
          break;
        } catch {
          if (!cached) break;
          worlds.delete(`${session}|${frameId}`);
        }
      }
    }
    throw new Error("not in any frame");
  }

  /** The element as an isolated world reads it, its role from the accessibility tree, and whether it may be picked. */
  async function read(backendNodeId: number, session: string): Promise<Seen> {
    const { node } = await send("DOM.describeNode", { backendNodeId }, session);
    if (isPassword(node)) return { refused: PASSWORD_REFUSED };
    let snapshot: { tag: string; field: boolean; path: string; name: string; text: string } | null;
    try {
      const { objectId } = await resolve(backendNodeId, session);
      const answer = await send(
        "Runtime.callFunctionOn",
        { objectId, functionDeclaration: SNAPSHOT, returnByValue: true },
        session,
      );
      snapshot = answer.result?.value ?? null;
    } catch {
      return { refused: FRAME_REFUSED };
    }
    if (!snapshot) return { refused: GONE_REFUSED };
    let axRole: string | undefined;
    try {
      const { nodes } = await send(
        "Accessibility.getPartialAXTree",
        { backendNodeId, fetchRelatives: true },
        session,
      );
      const own = (nodes as Array<Record<string, any>>).find(
        (ax) => ax.backendDOMNodeId === backendNodeId && !ax.ignored,
      );
      axRole = own?.role?.value;
    } catch {
      /* the tag says enough */
    }
    const role = roleOf(axRole, snapshot.tag, snapshot.field);
    const field = role === "Field";
    const text = field ? "" : pageLine(snapshot.text, ELEMENT_TEXT);
    // A field's name is its label, never what is in it; anything else is named by its own words, else its label.
    const label = pageLine(
      field ? snapshot.name || snapshot.tag : snapshot.text || snapshot.name || snapshot.tag,
      ELEMENT_LABEL,
    );
    // An element in a frame from another site says so: its path starts at the frame.
    const frame = session ? frames.get(session)?.host : "";
    return {
      element: {
        url: options.pageUrl(),
        role,
        label: label || snapshot.tag,
        path: pageLine((frame ? `frame ${frame} › ` : "") + snapshot.path, ELEMENT_PATH),
        text,
        ...(field ? { field: true } : {}),
        ...(frame ? { frame } : {}),
      },
    };
  }

  const said = (element: PickedElement) =>
    `${element.role} “${element.label}”` +
    (element.frame ? ` · in a frame from ${element.frame}` : "");

  async function hover(backendNodeId: number, session: string) {
    const seq = ++hoverSeq;
    current = { node: backendNodeId, session };
    try {
      const seen = await read(backendNodeId, session);
      if (seq !== hoverSeq || !active) return;
      options.onHover(
        "refused" in seen ? { refused: seen.refused } : { label: said(seen.element) },
      );
    } catch {
      if (seq === hoverSeq && active) options.onHover({ refused: GONE_REFUSED });
    }
  }

  /** The inspector on in one session, unless the agent has the mouse now (`resume` turns it on then). */
  async function arm(session: string) {
    // Pointing may end, or the frame go, between these: nothing is turned on again after that.
    const still = () => active && (!session || frames.has(session));
    await send("DOM.enable", undefined, session);
    if (!still() || agentHasMouse()) return;
    await send("Overlay.enable", undefined, session);
    if (still() && !agentHasMouse())
      await send(
        "Overlay.setInspectMode",
        { mode: "searchForNode", highlightConfig: HIGHLIGHT },
        session,
      );
  }

  function cancelRestore() {
    restoreGeneration++;
    if (restoreDeadline) clearTimeout(restoreDeadline);
    restoreDeadline = null;
    restoring = false;
  }

  /** Suppress person presses until each live inspector has acknowledged being rearmed.
   * An older restoration must never rearm after a new agent pause. */
  function restoreInspector() {
    restoring = true;
    const generation = ++restoreGeneration;
    const live = () => active && paused === 0 && generation === restoreGeneration;
    const fail = () => {
      if (!live()) return;
      restoreGeneration++;
      if (restoreDeadline) clearTimeout(restoreDeadline);
      restoreDeadline = null;
      // Keep suppressing presses when CDP does not prove that the inspector has the mouse.
      options.onHover({ refused: "Could not resume pointing. Press Escape to stop pointing." });
    };
    restoreDeadline = setTimeout(fail, RESTORE_LIMIT_MS);
    const restore = async () => {
      const restored = new Set<string>();
      while (live()) {
        const pending = sessions().filter((session) => !restored.has(session));
        if (pending.length === 0) {
          cancelRestore();
          options.onInputBlocked?.(false);
          return;
        }
        await Promise.all(
          pending.map(async (session) => {
            const present = () => !session || frames.has(session);
            try {
              await send("Overlay.enable", undefined, session);
              if (!live() || !present()) return;
              await send(
                "Overlay.setInspectMode",
                { mode: "searchForNode", highlightConfig: HIGHLIGHT },
                session,
              );
              restored.add(session);
            } catch (error) {
              if (present()) throw error;
            }
          }),
        );
      }
    };
    void restore().catch(fail);
  }
  /** After a pick the engine's inspector is off in the session that picked: on again everywhere, so the next can be picked. */
  function rearm() {
    if (!active || agentHasMouse()) return;
    for (const session of sessions())
      quietly(
        send(
          "Overlay.setInspectMode",
          { mode: "searchForNode", highlightConfig: HIGHLIGHT },
          session,
        ),
      );
  }

  async function pick(backendNodeId: number, session: string) {
    current = { node: backendNodeId, session };
    hoverSeq++;
    let seen: Seen;
    try {
      seen = await read(backendNodeId, session);
    } catch {
      seen = { refused: GONE_REFUSED };
    }
    if (!active) return;
    // Still pointing either way: after a refusal the person picks something else, after a pick another one, until Done or Esc.
    if ("refused" in seen) options.onHover({ refused: seen.refused });
    else options.onPick(seen.element);
    rearm();
  }

  /** A frame session to point in: armed one turn later (nothing is sent from inside the engine's own announcement of it). */
  function adopt(sessionId: string, url: string, own: boolean) {
    if (frames.has(sessionId)) return;
    frames.set(sessionId, { own, host: hostIn(url) });
    setTimeout(() => {
      if (!active || !frames.has(sessionId)) return;
      void arm(sessionId).catch(() => frames.delete(sessionId));
    }, 0);
  }

  const onMessage = (_event: unknown, method: string, params: any, sessionId?: string) => {
    if (!active) return;
    // The page's frames from other sites: the agent's sessions of them, or the pointer's own when it attached them.
    if (method === "Target.attachedToTarget" && params?.targetInfo?.type === "iframe") {
      adopt(String(params.sessionId), String(params.targetInfo.url ?? ""), autoAttached);
      return;
    }
    if (method === "Target.detachedFromTarget") {
      frames.delete(String(params?.sessionId));
      return;
    }
    const session = sessionId ?? "";
    if (session && !frames.has(session)) return;
    if (agentHasMouse()) return;
    if (method === "Overlay.inspectNodeRequested" && typeof params?.backendNodeId === "number")
      void pick(params.backendNodeId, session);
    else if (method === "Overlay.nodeHighlightRequested" && typeof params?.nodeId === "number")
      void send("DOM.describeNode", { nodeId: params.nodeId }, session)
        .then(({ node }) => hover(node.backendNodeId, session))
        .catch(() => {});
  };
  const onDetach = () => end(false);

  /** The pointer attaches the page's frames from other sites itself (no agent holds the debugger): announced, then adopted as its own. */
  async function attachFrames() {
    autoAttached = true;
    await send("Target.setAutoAttach", {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    });
  }
  /** Lets go of the frames the pointer attached itself, and of auto-attach. The agent's sessions are only told to stop pointing. */
  function letFramesGo() {
    for (const [sessionId, frame] of Array.from(frames)) {
      if (!frame.own) continue;
      frames.delete(sessionId);
      quietly(send("Target.detachFromTarget", { sessionId }));
    }
    if (autoAttached) {
      autoAttached = false;
      quietly(
        send("Target.setAutoAttach", {
          autoAttach: false,
          waitForDebuggerOnStart: false,
          flatten: true,
        }),
      );
    }
  }

  function end(detach = true) {
    if (ended) return;
    ended = true;
    active = false;
    hoverSeq++;
    if (resumeTimer) clearTimeout(resumeTimer);
    resumeTimer = null;
    cancelRestore();
    options.onInputBlocked?.(false);
    dbg.removeListener("message", onMessage);
    dbg.removeListener("detach", onDetach);
    if (detach)
      try {
        if (dbg.isAttached()) {
          // An agent's session may keep the debugger: the inspector and its outline are turned off here, not by detaching, in every
          // session. Off whole, not only its mode: with the mode none the inspector still takes a press that follows a move (measured),
          // and an agent's session that keeps the debugger would lose its clicks.
          for (const session of sessions()) {
            quietly(send("Overlay.setInspectMode", { mode: "none" }, session));
            quietly(send("Overlay.hideHighlight", undefined, session));
            quietly(send("Overlay.disable", undefined, session));
          }
          letFramesGo();
          dbg.detach();
        }
      } catch {
        /* the page is gone */
      }
    frames.clear();
    options.onEnd();
  }

  /** The node a step from the current one, in its session: its parent, or its first child element. */
  async function step(towards: "up" | "down"): Promise<{ node: number; session: string } | null> {
    if (current === null) return null;
    const { node: from, session } = current;
    const { objectId } = await resolve(from, session);
    const answer = await send(
      "Runtime.callFunctionOn",
      {
        objectId,
        functionDeclaration:
          towards === "up"
            ? "function () { const p = this.parentElement; return p && p.localName !== 'html' ? p : null; }"
            : "function () { return this.firstElementChild; }",
      },
      session,
    );
    if (!answer.result?.objectId) return null;
    if (!documented.has(session)) {
      // `DOM.requestNode` needs the document known to the client: its first level is enough.
      await send("DOM.getDocument", { depth: 0 }, session);
      documented.add(session);
    }
    const { nodeId } = await send("DOM.requestNode", { objectId: answer.result.objectId }, session);
    const { node } = await send("DOM.describeNode", { nodeId }, session);
    return { node: node.backendNodeId as number, session };
  }

  return {
    get active() {
      return active;
    },
    get paused() {
      return active && agentHasMouse();
    },
    async start() {
      if (active || ended) return;
      // The view has one debugger: shared with an agent's session that has the tab (browser.ts), which keeps it attached.
      dbg.attach("1.3");
      active = true;
      dbg.on("message", onMessage);
      dbg.on("detach", onDetach);
      try {
        await send("DOM.enable");
        // The hover event names the node by an id of the document as this client knows it: its first level is enough to have one.
        await send("DOM.getDocument", { depth: 0 });
        documented.add("");
        await arm("");
        // The page's frames from other sites: the agent's sessions when an agent holds the debugger, else the pointer attaches them
        // (announced as `Target.attachedToTarget`, adopted above), never paused.
        // Asked now, not when pointing was asked for: an agent may have attached in between.
        const known = options.frameSessions?.() ?? null;
        if (known) for (const frame of known) adopt(frame.sessionId, frame.url, false);
        else if (active) await attachFrames();
      } catch (error) {
        end();
        throw error;
      }
    },
    async key(key) {
      if (!active) return;
      if (key === "escape") return end();
      if (key === "enter") {
        if (current !== null) await pick(current.node, current.session);
        return;
      }
      try {
        const next = await step(key);
        if (next === null || !active) return;
        await send(
          "Overlay.highlightNode",
          { backendNodeId: next.node, highlightConfig: HIGHLIGHT },
          next.session,
        );
        await hover(next.node, next.session);
      } catch {
        /* nothing there */
      }
    },
    stop: () => end(),
    yieldFrames() {
      if (active) letFramesGo();
    },
    takeFrames() {
      if (!active || autoAttached) return;
      // The agent's sessions of the frames are let go of, and the pointer's own take their place.
      for (const [sessionId, frame] of Array.from(frames)) {
        if (frame.own) continue;
        frames.delete(sessionId);
        quietly(send("Target.detachFromTarget", { sessionId }));
      }
      void attachFrames().catch(() => {});
    },
    pause() {
      paused++;
      if (resumeTimer) clearTimeout(resumeTimer);
      resumeTimer = null;
      cancelRestore();
      if (!active) return Promise.resolve();
      // The native host covers the real view before disabling the inspector. A physical click
      // and a debugger event can otherwise have indistinguishable coordinates and buttons.
      try {
        options.onInputBlocked?.(true);
      } catch (error) {
        return Promise.reject(error);
      }
      // The person's own presses are dropped meanwhile (browser.ts, `before-mouse-event`): `Input.setIgnoreInputEvents` would drop the
      // agent's too (measured 2026-12-10).
      // The inspector is turned off whole, in every session: with its mode only set to none it still takes a press that follows a move
      // (measured).
      letGo ??= Promise.all(
        sessions().map((session) =>
          Promise.resolve(send("Overlay.disable", undefined, session)).catch(() => {}),
        ),
      ).then(() => {});
      return letGo;
    },
    resume() {
      paused = Math.max(0, paused - 1);
      if (paused > 0 || !active) return;
      if (resumeTimer) clearTimeout(resumeTimer);
      resumeTimer = setTimeout(() => {
        resumeTimer = null;
        if (!active || paused > 0) return;
        letGo = null;
        restoreInspector();
      }, RESUME_MS);
    },
  };
}
