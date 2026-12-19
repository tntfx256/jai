// A test process that holds a DOM must be able to fail, and to fail safely. Two parts, both started by `install` (fixtures/dom.mjs calls it):
//
// 1. Safe comparisons. node:assert prints both operands of a failed comparison in full and ignores util.inspect.custom, and a happy-dom
//    element links to its document and its window, so printing one never finishes: memory grew about 4 GB a second (two real runs reached
//    306 GB and 329 GB). `install` wraps the comparisons of node:assert and node:assert/strict. A call that passes is Node's own call, and
//    a call whose operands hold no DOM object runs the original untouched, so ordinary failures and diffs stay byte-identical. When an
//    operand of a failing call holds a live DOM object (a node, an event, the window, a collection such as a NodeList, a classList or a
//    style, a React event; `isLive` says which), the call is decided on copies in which each such object is a stand-in, and a failure is
//    reported with a short name for each one (`<div.card>`, `DOMTokenList`) in its place: the object is never printed. So a DOM
//    collection is compared by identity and named, not compared by its contents: a test that wants its contents spreads it into an array.
// 2. A watchdog for what part 1 cannot see: a worker thread that kills the process, with one line on stderr, when it holds too much
//    memory or its main thread stops answering. A failing assert can also be reached through a DOM object inside a Date, a RegExp, a typed
//    array, a boxed primitive, an Error, a Promise, a WeakMap or a WeakSet (the copies leave those alone: their contents are not
//    reachable from outside), or through a function with a DOM object in a property (a function is never searched), or through `t.assert`
//    from node:test when it was first read before `install` (node:test copies the methods of node:assert the first time `t.assert` is
//    read in a process, and follows a patch made before that, not after), or through an `Assert` instance. For these the watchdog is the
//    answer, not the patch.
import inspector from "node:inspector";
import { writeSync } from "node:fs";
import module from "node:module";
import assert from "node:assert";
import strict from "node:assert/strict";
import { types } from "node:util";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

/* ---------- The watchdog ---------- */

const PING_MS = 100;
const RSS_POLL_MS = 25;
/**
 * A command-line flag that asks for an inspector: `--inspect`, `--inspect-brk` and `--inspect-wait`, bare or with `=[host:]port`. Not
 * every flag that starts with `--inspect` does: `--inspect-port` and `--inspect-publish-uid` only set up an inspector that something
 * else opens, and `node --test` gives both to every test file it starts (Node 26: `--inspect-port=127.0.0.1:9229` and
 * `--inspect-publish-uid=stderr,http`, with no inspector open), so counting them switched the stall check off in every such run.
 */
const OPENS_INSPECTOR = /^--inspect(?:-brk|-wait)?(?:=|$)/;
const USUAL_CAUSE =
  "Usual cause: a failing assertion printing a DOM node, event or window in full (use node:assert, and import the DOM fixture before t.assert is first used). Off: JAI_DOM_GUARD=0; limits: JAI_DOM_GUARD_RSS_MB, JAI_DOM_GUARD_STALL_MS.";

const limit = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

/** The worker thread's side. It lives in this file so that it is real code, not a string: `startWatchdog` starts this module again. */
function watch({ rssMb, stallMs }) {
  let missed = 0;
  let attached = false;
  // Each answer says whether the main thread has a debugger now. A debugger attached after start-up is seen from then on, and the stall
  // check stays off for good: a breakpoint is a stalled thread.
  parentPort.on("message", (debugging) => {
    missed = 0;
    if (debugging === true) attached = true;
  });
  const kill = (why) => {
    try {
      writeSync(2, `jai DOM test guard: killed this process: ${why}. ${USUAL_CAUSE}\n`);
    } catch {
      // A closed or full stderr must not save the process.
    }
    process.kill(process.pid, "SIGKILL");
  };
  // Memory is polled faster than the pings go out: a printing assertion grew a process by about 4 GB every second. Even at 25 ms a kill
  // comes late: against a limit of 600 MB, measured kills were at 658 to 879 MB, so a limit is a floor and not a ceiling.
  setInterval(() => {
    const rss = process.memoryUsage.rss() / 1048576;
    if (rss > rssMb) kill(`RSS ${Math.round(rss)} MB (limit ${rssMb} MB)`);
  }, RSS_POLL_MS);
  // Each ping the main thread has not answered counts once, however long the tick took: a process paused by SIGSTOP or a sleeping
  // laptop, or a machine too busy to run it, loses ticks and does not add up to a kill the way a wall-clock "idle for" would.
  setInterval(() => {
    if (stallMs > 0 && !attached && missed * PING_MS >= stallMs)
      kill(
        `main thread unresponsive for ${((missed * PING_MS) / 1000).toFixed(1)} s (limit ${stallMs} ms)`,
      );
    missed++;
    parentPort.postMessage(0);
  }, PING_MS);
}

/**
 * Starts the watchdog: a worker thread (it has its own event loop and its own timers, so a blocked or timer-mocked main thread cannot
 * stop it) that pings the main thread every 100 ms and kills the process, with one line on stderr, when it stops answering for
 * `JAI_DOM_GUARD_STALL_MS` (default 5000) or when the process holds more than `JAI_DOM_GUARD_RSS_MB` (default 2048). `JAI_DOM_GUARD=0`
 * turns it off. Under a debugger the stall check is off (a breakpoint is a stalled thread); the memory check stays. A debugger is seen
 * at start-up (an inspector that is open: `--inspect` on the command line or in `NODE_OPTIONS`, which is not in `process.execArgv`; or
 * a flag that asks for one, `OPENS_INSPECTOR`, for an inspector that could not bind its port), in every answer to a ping (one attached
 * while the process runs), and when `inspector.open()` is called, before it runs (a main thread that blocks right after it, or inside
 * it while it waits for a debugger, has no ping to answer).
 */
function startWatchdog() {
  if (process.env.JAI_DOM_GUARD === "0") return;
  const debugging =
    inspector.url() !== undefined || process.execArgv.some((arg) => OPENS_INSPECTOR.test(arg));
  const worker = new Worker(new URL(import.meta.url), {
    workerData: {
      domGuard: {
        rssMb: limit("JAI_DOM_GUARD_RSS_MB", 2048),
        stallMs: debugging ? 0 : limit("JAI_DOM_GUARD_STALL_MS", 5000),
      },
    },
    execArgv: [],
  });
  worker.on("message", () => worker.postMessage(inspector.url() !== undefined));
  // The worker is told before `open` runs: `open(port, host, true)` does not return until a debugger connects, and the thread is still
  // all that time. (If `open` then fails, the stall check stays off; the memory check does not.)
  const open = inspector.open;
  inspector.open = function (...args) {
    worker.postMessage(true);
    return Reflect.apply(open, this, args);
  };
  worker.on("error", (error) =>
    process.stderr.write(`jai DOM test guard: the watchdog could not run: ${error?.message}\n`),
  );
  // Neither side may keep the process alive: a test file that has finished must exit.
  worker.unref();
}

/* ---------- Naming a DOM object ---------- */

const clip = (text, size = 24) => {
  const flat = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > size ? `${flat.slice(0, size)}…` : flat;
};

/** The name of a value's class, read from its prototype: a Proxy over a record (a `dataset`) answers `constructor` with its own data. */
const className = (value) =>
  String(Object.getPrototypeOf(value)?.constructor?.name || value.constructor?.name || "object");

/**
 * A short name for a DOM node, event, window or collection, for a failure message: `<button#save.btn.primary "Save">` (the quoted part
 * is its aria-label, else the start of its text; ` (detached)` when it is not in a document), `#text "…"`, `#document`, `Window`,
 * `MouseEvent(click)`, `React click on <button.x>`, `NodeList(3)`, `DOMTokenList(2)`, `CSSStyleDeclaration`, `DOMRect`. It never throws and
 * never returns more than a line.
 */
export function describe(value) {
  try {
    if (value.window === value) return "Window";
    if (typeof value.nodeType === "number") {
      if (value.nodeType === 1) {
        const classes = String(value.getAttribute?.("class") ?? "")
          .split(/\s+/)
          .filter(Boolean);
        const label = clip(value.getAttribute?.("aria-label") || value.textContent);
        return (
          `<${String(value.localName ?? value.tagName).toLowerCase()}` +
          `${value.id ? `#${value.id}` : ""}${classes.map((name) => `.${name}`).join("")}` +
          `${label ? ` "${label}"` : ""}>${value.isConnected === false ? " (detached)" : ""}`
        );
      }
      if (value.nodeType === 3) return `#text "${clip(value.data)}"`;
      return value.nodeName ? String(value.nodeName).toLowerCase() : className(value);
    }
    if (typeof value.type === "string" && typeof value.preventDefault === "function") {
      if ("nativeEvent" in value) {
        const target = value.target ?? value.nativeEvent?.target;
        return `React ${value.type}${typeof target?.nodeType === "number" ? ` on ${describe(target)}` : ""}`;
      }
      return `${className(value)}(${value.type})`;
    }
    // A DOM collection or another object a DOM hands out: its class, and its length for a list.
    const name = className(value);
    return /(List|Collection|Map)$/.test(name) && typeof value.length === "number"
      ? `${name}(${value.length})`
      : name;
  } catch {
    return "<DOM object>";
  }
}

/* ---------- Looking for a DOM object inside an operand ---------- */

/** The most values one comparison's operands are searched for a DOM object (a bigger operand is left as it is). */
const MAX_VISITS = 100_000;

/** What holds its contents in internal slots: the search does not enter it and a copy would not keep them. */
const opaque = (value) =>
  types.isDate(value) ||
  types.isRegExp(value) ||
  types.isAnyArrayBuffer(value) ||
  ArrayBuffer.isView(value) ||
  types.isBoxedPrimitive(value) ||
  types.isNativeError(value) ||
  types.isPromise(value) ||
  types.isWeakMap(value) ||
  types.isWeakSet(value);

const own = (object) => {
  const keys = [
    ...Object.keys(object),
    ...Object.getOwnPropertySymbols(object).filter((key) =>
      Object.prototype.propertyIsEnumerable.call(object, key),
    ),
  ];
  return keys;
};
const read = (object, key) => {
  try {
    return object[key];
  } catch {
    return undefined;
  }
};

/**
 * What a container holds, in order: a Map's keys and values, a Set's values, the own enumerable values of anything else. A value whose
 * keys cannot be read (a revoked Proxy) holds nothing here: Node compares it without reading them, and so must a search that only looks.
 */
const members = (container) => {
  try {
    if (types.isMap(container)) return [...Map.prototype.entries.call(container)].flat();
    if (types.isSet(container)) return [...Set.prototype.values.call(container)];
    return own(container).map((key) => read(container, key));
  } catch {
    return [];
  }
};

/**
 * Searches the operands, never entering a live object. Returns null when there is none. Otherwise `lives` (each distinct live object)
 * and `copies` (the containers on a path that leads to one: the only ones a copy has to replace).
 */
function scan(operands, isLive) {
  const lives = new Set();
  const holders = new Set();
  const parents = new Map();
  const seen = new Set();
  const queue = [];
  const enter = (value, holder) => {
    if (value === null || typeof value !== "object") return;
    if (isLive(value)) {
      lives.add(value);
      if (holder) holders.add(holder);
      return;
    }
    if (opaque(value)) return;
    if (holder) {
      if (!parents.has(value)) parents.set(value, new Set());
      parents.get(value).add(holder);
    }
    if (!seen.has(value)) {
      seen.add(value);
      queue.push(value);
    }
  };
  for (const operand of operands) enter(operand, null);
  for (let i = 0; i < queue.length && i < MAX_VISITS; i++)
    for (const member of members(queue[i])) enter(member, queue[i]);
  if (lives.size === 0) return null;
  const copies = new Set(holders);
  for (const container of copies)
    for (const parent of parents.get(container) ?? []) copies.add(parent);
  return { lives, copies };
}

/** An empty copy of a container, with its prototype (and, for an array, its length, so that a hole stays a hole). */
const blank = (container) => {
  const proto = Object.getPrototypeOf(container);
  let copy;
  if (Array.isArray(container)) {
    copy = [];
    copy.length = container.length;
  } else if (types.isMap(container)) copy = new Map();
  else if (types.isSet(container)) copy = new Set();
  else return Object.create(proto);
  if (Object.getPrototypeOf(copy) !== proto) Object.setPrototypeOf(copy, proto);
  return copy;
};

/**
 * Copies the operands with each live object replaced by `tokenOf(it)`: the same object gets the same token everywhere, so identity still
 * decides equality. Only the containers that lead to a live object are copied (arrays, Maps, Sets, objects with their prototype and
 * their own enumerable properties); everything else is shared with the original.
 */
function rebuild({ lives, copies }, tokenOf, operands) {
  const tokens = new Map([...lives].map((live) => [live, tokenOf(live)]));
  const shells = new Map([...copies].map((container) => [container, blank(container)]));
  const swap = (value) => tokens.get(value) ?? shells.get(value) ?? value;
  for (const [container, copy] of shells) {
    if (types.isMap(container)) {
      for (const [key, item] of Map.prototype.entries.call(container))
        Map.prototype.set.call(copy, swap(key), swap(item));
    } else if (types.isSet(container)) {
      for (const item of Set.prototype.values.call(container))
        Set.prototype.add.call(copy, swap(item));
    } else {
      for (const key of own(container))
        Object.defineProperty(copy, key, {
          value: swap(read(container, key)),
          enumerable: true,
          writable: true,
          configurable: true,
        });
    }
  }
  return operands.map(swap);
}

/* ---------- The safe comparisons ---------- */

/**
 * Every comparison that prints its operands, with how many of its leading arguments are operands (`match` and `ifError` have only their
 * first). `ok`, `fail`, `throws`, `rejects`, `doesNotThrow` and `doesNotReject` print no operand and are left alone.
 */
const COVERED = {
  equal: 2,
  notEqual: 2,
  strictEqual: 2,
  notStrictEqual: 2,
  deepEqual: 2,
  notDeepEqual: 2,
  deepStrictEqual: 2,
  notDeepStrictEqual: 2,
  partialDeepStrictEqual: 2,
  match: 1,
  doesNotMatch: 1,
  ifError: 1,
};
const MESSAGE_AT = 2;

/**
 * The four comparisons that are one `==` or one `Object.is`, as Node decides them: whether the call passes. A passing call needs no
 * search and no copy and nothing else, however big the operands are and whatever their getters or `valueOf` do. (Which of the two a
 * method is follows its function's name: `equal` in node:assert/strict is `strictEqual`.)
 */
const bothNaN = (a, b) => Number.isNaN(a) && Number.isNaN(b);
const PASSES = {
  equal: (a, b) => a == b || bothNaN(a, b),
  notEqual: (a, b) => !(a == b || bothNaN(a, b)),
  strictEqual: (a, b) => Object.is(a, b),
  notStrictEqual: (a, b) => !Object.is(a, b),
};
/** "passes", "fails", or "unknown" when `==` itself throws (a `valueOf` that does): that is for Node's own call to say. */
const verdict = (name, a, b) => {
  try {
    return PASSES[name](a, b) ? "passes" : "fails";
  } catch {
    return "unknown";
  }
};

const pick = (target) =>
  Object.fromEntries(
    Object.keys(COVERED)
      .filter((name) => typeof target[name] === "function")
      .map((name) => [name, target[name]]),
  );
/** The methods as node:assert has them, before `install`: `originals.assert` (equal is loose) and `originals.strict`. */
export const originals = { assert: pick(assert), strict: pick(strict) };

/** A failure thrown from a wrapper starts at the test that called it, with the header Node gives it (`AssertionError [ERR_ASSERTION]`). */
function fromCaller(error, from) {
  if (!(error instanceof assert.AssertionError)) return error;
  const { name } = error;
  error.name = `${name} [${error.code}]`;
  Error.captureStackTrace(error, from);
  void error.stack;
  error.name = name;
  return error;
}

function guard(original, count, { isLive, describe: nameOf }) {
  function wrapper(...args) {
    // Node's own call, whose failure starts at the caller. (`ifError` builds its stack from the error it was given, frames and all, and
    // that must stay as it made it.)
    const native = () => {
      try {
        return Reflect.apply(original, this, args);
      } catch (error) {
        throw original.name === "ifError" ? error : fromCaller(error, wrapper);
      }
    };
    // A call that is missing an argument is Node's to refuse (it says which), and a plain comparison that passes is Node's to pass.
    if (args.length < count) return native();
    const plain = Object.hasOwn(PASSES, original.name);
    if (plain) {
      const decided = verdict(original.name, args[0], args[1]);
      // A passing comparison throws nothing and returns nothing, so Node's call would only run `valueOf` a second time.
      if (decided === "passes") return undefined;
      if (decided === "unknown") return native();
    }
    const operands = args.slice(0, count);
    const found = scan(operands, isLive);
    if (!found) return native();
    const call = (replacements) =>
      Reflect.apply(original, this, [...replacements, ...args.slice(count)]);
    // The comparison is decided on stand-ins that cannot be mistaken for each other or for anything else: a Symbol for each live object.
    // The four plain comparisons were decided above, on the real operands: this call fails, and the stand-ins only have to say how.
    if (!plain) {
      try {
        return call(rebuild(found, (live) => Symbol(nameOf(live)), operands));
      } catch (error) {
        // `match`, `doesNotMatch` and `ifError` take one value: with a DOM object there, what Node says is a failure about it, and a
        // Symbol with the object's name in it says so readably (a string for a name would be a string, and could pass `match`).
        if (count === 1) throw fromCaller(error, wrapper);
        // Otherwise it failed: say so with names. Strings read in a message; a name that looks like another object's gets a number.
      }
    }
    const used = new Map();
    const names = [];
    const tokenOf = (live) => {
      const name = nameOf(live);
      const n = (used.get(name) ?? 0) + 1;
      used.set(name, n);
      names.push(n > 1 ? `${name} (${n})` : name);
      return names.at(-1);
    };
    try {
      call(rebuild(found, tokenOf, operands));
    } catch (error) {
      throw fromCaller(error, wrapper);
    }
    // Only a real string that equals a name can get here: it passed with names, and failed on the real operands or with Symbols.
    const message = args[MESSAGE_AT];
    if (message instanceof Error) throw message;
    // No actual and expected: they would be the objects, and Node adds a diff of them to the message it is given.
    const error = new assert.AssertionError({ message: "failed", operator: original.name });
    error.message =
      typeof message === "string"
        ? message
        : `${original.name} failed on DOM objects that a name does not tell apart: ${names.join(", ")}`;
    error.generatedMessage = typeof message !== "string";
    throw fromCaller(error, wrapper);
  }
  Object.defineProperty(wrapper, "name", { value: original.name });
  return wrapper;
}

let installed = false;
/**
 * Turns the guard on for this process: the comparisons of node:assert and node:assert/strict are replaced (a named import is covered
 * too), and the watchdog starts. `isLive(value)` says whether a value is a DOM object the comparisons must not print. Two shapes count
 * as one as a whole, without `isLive` saying so of the value itself, when what they point at is a DOM object: an object whose
 * `ownerDocument` is one (a node `isLive` does not know), and an object with a `preventDefault` function whose `nativeEvent` is one
 * (a React synthetic event, which is taken whole: its fiber links are never walked). The property names alone are
 * not enough: `{ ownerDocument: 1 }` and `{ type, nativeEvent: { x: 1 }, preventDefault }` hold no DOM object, and are compared as
 * Node compares them.
 */
export function install({ isLive = () => false, describe: nameOf = describe } = {}) {
  if (installed) return;
  installed = true;
  const live = (value) => {
    // Whether the property `key` of `value` holds a DOM object (a number, a string or a plain record there is not one, and `isLive` need
    // not be able to answer for a value that is not an object).
    const holdsLive = (key) => {
      const held = read(value, key);
      return held !== null && typeof held === "object" && isLive(held);
    };
    try {
      return (
        isLive(value) ||
        ("ownerDocument" in value && holdsLive("ownerDocument")) ||
        ("nativeEvent" in value &&
          typeof read(value, "preventDefault") === "function" &&
          holdsLive("nativeEvent"))
      );
    } catch {
      return false;
    }
  };
  for (const [target, methods] of [
    [assert, originals.assert],
    [strict, originals.strict],
  ])
    for (const [name, original] of Object.entries(methods))
      target[name] = guard(original, COVERED[name], { isLive: live, describe: nameOf });
  startWatchdog();
  // `import { equal } from "node:assert"` is a copy of the property taken when the module loaded; this brings it up to date.
  module.syncBuiltinESMExports();
}

if (!isMainThread && workerData?.domGuard) watch(workerData.domGuard);
