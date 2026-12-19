// A fake BrowserPort over a fake debugger and a fake clock. `script` decides what a navigation does: it gets the address and the
// port, may change the page the debugger shows, plays page events at later virtual times, and returns how long the load takes.
import { fakeDebugger } from "./fake-debugger.mjs";

export function fakePort({
  clock,
  capture = null,
  script = () => ({ loadMs: 100 }),
  url = "about:blank",
  delays = {},
  readyNever = false,
  readyMs = 0,
  hang = [],
  handlers = {},
} = {}) {
  const debuggerLike = fakeDebugger({ capture, clock, delays, hang, handlers });
  const listeners = { navigated: [], person: [], notice: [], gone: [] };
  const calls = [];
  let current = { url, title: "" };
  let failure = null;
  let alive = true;
  let history = [];
  let readyCount = 0;
  const emit = (event, payload) => {
    for (const listener of listeners[event]) listener(payload);
  };
  const port = {
    calls,
    debuggerLike,
    listenerCount: () => Object.values(listeners).reduce((n, list) => n + list.length, 0),
    get readyCount() {
      return readyCount;
    },
    async ready() {
      readyCount++;
      calls.push({ call: "ready" });
      if (readyNever) return new Promise(() => {});
      if (readyMs) await clock.sleep(readyMs);
      alive = true;
    },
    debugger() {
      if (!alive) throw new Error("tab closed");
      return debuggerLike;
    },
    async navigate(target) {
      calls.push({ call: "navigate", url: target });
      // The blank page a tab starts on is not a page that was opened: back does not return to it.
      if (current.url !== "about:blank") history.push(current);
      const plan = script(target, port) ?? { loadMs: 100 };
      current = { url: plan.finalUrl ?? target, title: plan.title ?? "" };
      failure = plan.failure ?? null;
      if (plan.capture) debuggerLike.setPage(plan.capture);
      // The page plays its events: loading starts now and stops when the load ends.
      debuggerLike.emit("Page.frameStartedLoading", { frameId: "MAIN" });
      // The new document commits: the frame's navigation count (and so every ref scope of the page) moves on.
      debuggerLike.emit("Page.frameNavigated", { frame: { id: "MAIN" } });
      for (const request of plan.requests ?? []) {
        clock.after(request.at, () =>
          debuggerLike.emit("Network.requestWillBeSent", {
            requestId: request.id,
            type: request.type ?? "XHR",
          }),
        );
        if (request.duration !== undefined)
          clock.after(request.at + request.duration, () =>
            debuggerLike.emit("Network.loadingFinished", { requestId: request.id }),
          );
      }
      await clock.sleep(plan.loadMs ?? 100);
      debuggerLike.emit("Page.frameStoppedLoading", { frameId: "MAIN" });
      return plan.result ?? { ok: true };
    },
    async back() {
      calls.push({ call: "back" });
      const previous = history.pop();
      if (!previous) return { ok: false, reason: "there is no earlier page" };
      current = previous;
      debuggerLike.emit("Page.frameNavigated", { frame: { id: "MAIN" } });
      await clock.sleep(50);
      return { ok: true };
    },
    url: () => current.url,
    title: () => current.title,
    failure: () => failure,
    on(event, listener) {
      listeners[event].push(listener);
      return () => {
        listeners[event] = listeners[event].filter((l) => l !== listener);
      };
    },
    /** `download` ({ id, phase }) is set on the notices of a download, as the manager sets it. */
    notice: (kind, text, download) =>
      emit("notice", { kind, text, ...(download ? { download } : {}) }),
    navigated: (target, inPage = false) => emit("navigated", { url: target, inPage }),
    /** The person took the tab to `target` from the pane (said when they act, before the page commits), or reloaded it. */
    person: (event) => emit("person", event),
    gone(reason = "closed") {
      alive = false;
      emit("gone", { reason });
    },
    setCurrent: (next) => (current = { ...current, ...next }),
  };
  return port;
}
