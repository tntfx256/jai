// A DOM for the renderer tests that run components for real (effects, state, events, focus): happy-dom behind react-dom/client. Importing this
// sets the globals the components read (window, document, requestAnimationFrame, ...) before react-dom is loaded (it checks for a DOM once,
// when it loads), and the default export has helpers that act like a person at the keyboard and mouse. A test file that imports it is its
// own process, so the globals stay in that file.
//
// It also makes a failing assertion safe. node:assert prints both operands of a failed comparison in full and ignores util.inspect.custom,
// and a DOM element links to its document and its window: the print never finished and a test process grew by about 4 GB a second (two
// real runs reached 306 GB and 329 GB). So importing this installs fixtures/dom-guard.mjs: `assert.equal(element, null)`,
// `assert.deepEqual([event], [name])` and the other comparisons of `node:assert` and `node:assert/strict` fail at once with the object's
// name (`<div.card>`) in the message, and a process that still balloons past 2 GB or stops answering for 5 s is killed with one line on
// stderr saying why (JAI_DOM_GUARD=0 turns that off; JAI_DOM_GUARD_RSS_MB and JAI_DOM_GUARD_STALL_MS change the limits). What counts as a
// DOM object is wider than nodes and events: any instance of a class the DOM library has (see `domPrototypes` below), so a NodeList, an
// HTMLCollection, a classList, a style, a DOMRect and a Location are named too (`NodeList(3)`, `DOMTokenList(1)`). Consequence: such a
// collection is compared by identity and named, never by its contents; a test that wants its contents spreads it into an array
// (`[...el.classList]`). Limits:
// - `t.assert` from node:test is covered only because this is imported first: node:test copies the methods of node:assert the first time
//   `t.assert` is read in a process, and a patch made after that is not seen. A test file imports this at its top, so it is; the watchdog
//   is what catches a `t.assert` that was read before.
// - A DOM object inside a Date, a RegExp, a typed array, a boxed primitive, an Error, a Promise, a WeakMap or a WeakSet is not looked for,
//   and neither is a DOM object held in a property of a function.
// `dom.describe(value)` is the name the failure message uses, for a test that wants it: `assert.equal(dom.describe(el), "<div.card>")`.
import { describe, install } from "./dom-guard.mjs";
import { runInNewContext } from "node:vm";
import { Window } from "happy-dom";

const win = new Window({ url: "file:///JAI/renderer.html", width: 1200, height: 900 });

// Which values are DOM objects, and so must never be printed. Not only nodes and events: happy-dom hands out collections and records
// (a NodeList, a classList, a style, a DOMRect, a Location, ...) that link back to their element and its document, some of them as
// Proxies that show nothing of the link until they are printed. So a DOM object is an instance of any class the DOM library has, other
// than Node's own and the language's: the classes its window exposes, and the classes of what an element, a document and the window hand
// out through their properties (a few, like DOMTokenList, are not exposed anywhere), each with the classes it extends. This runs before
// the window's names are copied onto globalThis below, so that "Node's own" is still only Node's.
const domPrototypes = new Set();
const notDom = new Set();
const get = (holder, key) => {
  try {
    return holder[key];
  } catch {
    return undefined;
  }
};
const own = (holder, key) => Object.getOwnPropertyDescriptor(holder, key)?.value;
/** A class that is not the DOM's, with every class it extends. */
const takeAsNotDom = (value) => {
  if (typeof value === "function" && value.prototype)
    for (let p = value.prototype; p; p = Object.getPrototypeOf(p)) notDom.add(p);
};
// Node's own classes are the ones on globalThis and the ones its built-in modules export (the window exposes some of them under a name of
// its own: its WritableStream is `stream.Writable`, and its chain reaches EventEmitter). Which modules? The ones that are loaded now,
// happy-dom's among them, for a class of a module that is not loaded cannot be in the chain of anything: `process.moduleLoadList` says
// which, so that nothing is loaded here (loading `punycode`, `sys` or `wasi` prints a deprecation warning). Exports are read as
// property descriptors, never as properties, so that a getter (`crypto.fips` is a deprecated one) is never run.
for (const key of Object.getOwnPropertyNames(globalThis)) takeAsNotDom(own(globalThis, key));
for (const entry of process.moduleLoadList ?? []) {
  const exports = entry.startsWith("NativeModule ")
    ? process.getBuiltinModule(`node:${entry.slice("NativeModule ".length)}`)
    : undefined;
  if (!exports) continue;
  takeAsNotDom(exports);
  for (const key of Object.getOwnPropertyNames(exports)) takeAsNotDom(own(exports, key));
}
// The window's own copies of the language's built-ins (Array, Map, Promise, ... are not the ones on globalThis: it is another realm).
const builtIns = new Set(runInNewContext("Object.getOwnPropertyNames(globalThis)"));
for (const key of builtIns) takeAsNotDom(get(win, key));
const takeWithBases = (proto) => {
  for (let p = proto; p && !notDom.has(p); p = Object.getPrototypeOf(p)) domPrototypes.add(p);
};
for (const key of Object.getOwnPropertyNames(win)) {
  const value = get(win, key);
  if (typeof value === "function" && !builtIns.has(key) && value !== get(globalThis, key))
    takeWithBases(value.prototype);
}
for (const sample of [
  win,
  win.document,
  win.document.createElement("div"),
  win.document.createTextNode(""),
]) {
  takeWithBases(Object.getPrototypeOf(sample));
  for (let level = sample; level && !notDom.has(level); level = Object.getPrototypeOf(level))
    for (const key of Object.getOwnPropertyNames(level)) {
      const value = get(sample, key);
      if (value !== null && typeof value === "object") takeWithBases(Object.getPrototypeOf(value));
    }
}
const isDomObject = (value) => {
  for (let p = Object.getPrototypeOf(value); p; p = Object.getPrototypeOf(p))
    if (domPrototypes.has(p)) return true;
  return false;
};
install({ isLive: (value) => value === win || isDomObject(value) });
for (const key of Object.getOwnPropertyNames(win)) {
  if (key in globalThis || key === "window") continue;
  const value = win[key];
  const bound = typeof value === "function" && !/^[A-Z]/.test(key) ? value.bind(win) : value;
  Object.defineProperty(globalThis, key, { value: bound, configurable: true, writable: true });
}
for (const [key, value] of Object.entries({
  window: win,
  document: win.document,
  IS_REACT_ACT_ENVIRONMENT: true,
}))
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");

const inside = (fn) => act(async () => void (await fn()));
const dispatch = (element, event) => inside(() => element.dispatchEvent(event));
const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value").set;

export default {
  win,
  document: win.document,
  describe,
  close: () => win.happyDOM.close(),
  /** Renders `element` into the document; `unmount` stops everything it started (the pane measures itself every frame). */
  async mount(element) {
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => root.render(element));
    return {
      container,
      rerender: (next) => inside(() => root.render(next)),
      unmount: async () => {
        await act(async () => root.unmount());
        container.remove();
      },
    };
  },
  /** Lets what is already queued run: promises, then the timers and animation frames due within `ms`. */
  settle: (ms = 0) => inside(() => new Promise((done) => setTimeout(done, ms))),
  run: inside,
  click: (element) =>
    dispatch(element, new win.MouseEvent("click", { bubbles: true, cancelable: true })),
  /** A key pressed on `element` (usually the focused one). */
  key: (element, key) =>
    dispatch(element, new win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })),
  /** Types `value` into an input the way a person does: React sees an input event. */
  type: (input, value) =>
    inside(() => {
      // A textarea has its own value setter.
      if (input.tagName === "TEXTAREA")
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value").set.call(
          input,
          value,
        );
      else setter.call(input, value);
      // React drops an input event whose value it believes is the one it already has, and happy-dom's setter reaches React's tracker:
      // say that the last value was something else.
      input._valueTracker?.setValue(value + "\u0000");
      input.dispatchEvent(new win.Event("input", { bubbles: true }));
    }),
};
