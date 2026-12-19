// The guard that lets a DOM test fail (fixtures/dom-guard.mjs, installed by fixtures/dom.mjs). node:assert prints both operands of a failed
// comparison in full, and a DOM element links to its document and window, so a failing `assert.equal(element, null)` used to grow a test
// process by about 4 GB a second. These tests check that such a failure now takes milliseconds and names the element, that every other
// comparison is Node's own, and that a process which still balloons or blocks is killed with one line saying why.
//
// Whatever could run away runs in a child process that has the guard's memory limit set low, never here: a broken guard must cost a test
// failure, not a machine, and this file keeps a memory bound of its own on every child (`child`), so that no test depends only on the
// guard it is testing. The children are asynchronous (`spawn`), because this file has the watchdog too and a blocked main thread is
// exactly what it kills.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import looseAssert from "node:assert";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import dom from "./fixtures/dom.mjs";
import { originals } from "./fixtures/dom-guard.mjs";

after(() => dom.close());
const h = React.createElement;
const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fixture = pathToFileURL(join(desktopRoot, "test", "fixtures", "dom.mjs")).href;
const guard = pathToFileURL(join(desktopRoot, "test", "fixtures", "dom-guard.mjs")).href;

/* ---------- Children ---------- */

/** What a child may hold, itself and everything it starts, before this file kills it whatever the guard in it is doing. */
const BOUND_MB = 1500;
const BOUND_POLL_MS = 100;
/** How many looks in a row may fail before a child that cannot be watched is killed. */
const BOUND_BLIND = 3;

/**
 * Runs node (or electron as node, the way this file was started) with `argv` and waits for it. The environment is this one's, with the
 * guard's settings made explicit, and without NODE_TEST_CONTEXT, which would make a nested `node --test` think it is a worker of this run.
 *
 * The guard in the child is what these tests are about, so it cannot be what keeps the child from running away: this file watches too.
 * Ten times a second it looks at the memory of the child and of every process below it (a `node --test` child has a child of its own),
 * and past `boundMb` it kills them all and fails the test, whatever the guard did. (A runaway grows by about 4 GB a second, so what it
 * reaches before it is seen is a few hundred MB more than the bound.) A look that is still running is not started again, and a child that
 * cannot be looked at (`ps` failing three times in a row) is killed too, for a bound that is not watching is not a bound.
 *
 * Memory is not the only way to run away: a child that spins allocates nothing. `deadlineMs`, when a test sets it, ends the whole tree of
 * a child that is still there after that long, the same way, so that a guard that does not kill a spinning child costs a failing test
 * and not a process at 100% CPU for ever. (The `timeout` of `spawn` below signals only the child itself, which for `node --test` is the
 * runner: the test file it started would be left running.)
 */
function child(
  argv,
  { env = {}, onStart, boundMb = BOUND_MB, ps = "ps", deadlineMs = Infinity } = {},
) {
  return new Promise((done, fail) => {
    const started = Date.now();
    const environment = {
      ...process.env,
      JAI_DOM_GUARD: "1",
      JAI_DOM_GUARD_RSS_MB: "2048",
      JAI_DOM_GUARD_STALL_MS: "5000",
      ...env,
    };
    delete environment.NODE_TEST_CONTEXT;
    const proc = spawn(process.execPath, argv, {
      cwd: desktopRoot,
      env: environment,
      timeout: 60_000,
    });
    let stdout = "";
    let stderr = "";
    let stopped = null;
    proc.stdout.on("data", (chunk) => {
      stdout += chunk;
      onStart?.(proc, stdout, stderr);
    });
    proc.stderr.on("data", (chunk) => {
      stderr += chunk;
      onStart?.(proc, stdout, stderr);
    });
    const stop = (reason, pids) => {
      stopped ??= reason;
      for (const pid of pids) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    };
    let looking = false;
    let blind = 0;
    const watch = setInterval(() => {
      if (looking || stopped) return;
      looking = true;
      execFile(ps, ["-A", "-o", "pid=,ppid=,rss="], (error, listing) => {
        looking = false;
        if (stopped) return;
        if (error) {
          blind += 1;
          if (blind >= BOUND_BLIND)
            stop(`could not look at the child's memory (${ps}: ${error.message})`, [proc.pid]);
          return;
        }
        blind = 0;
        const rows = listing
          .trim()
          .split("\n")
          .map((line) => line.trim().split(/\s+/).map(Number));
        const tree = new Set([proc.pid]);
        for (let grew = true; grew;) {
          grew = false;
          for (const [pid, parent] of rows)
            if (tree.has(parent) && !tree.has(pid)) grew = !!tree.add(pid);
        }
        const big = rows.find(([pid, , kb]) => tree.has(pid) && kb / 1024 > boundMb);
        if (big)
          stop(
            `a child held ${Math.round(big[2] / 1024)} MB (process ${big[0]}), past this file's bound of ${boundMb} MB, and was killed by it`,
            tree,
          );
        else if (Date.now() - started > deadlineMs)
          stop(
            `a child was still running after ${deadlineMs} ms, and was killed by this file`,
            tree,
          );
      });
    }, BOUND_POLL_MS);
    proc.on("close", (status, signal) => {
      clearInterval(watch);
      if (stopped) fail(new Error(`${stopped}: ${stderr}`));
      else done({ status, signal, stdout, stderr });
    });
  });
}

/**
 * Runs the function `body` as an ES module in a child, with `options` (JSON) as its argument; its own code, not a string. `run.flags`
 * are options for node itself (`--inspect=…`), put before the script.
 */
const inChild = (body, options = {}, { flags = [], ...run } = {}) =>
  child(
    [
      ...flags,
      "--input-type=module",
      "-e",
      `await (${body})(${JSON.stringify({ fixture, guard, ...options })})`,
    ],
    run,
  );

const guardLine = /jai DOM test guard: killed this process: /;

/* ---------- What the children run ---------- */

/** Every way of failing a comparison with a DOM object in it that the tests of this app use, timed, and the peak memory after them. */
async function failures({ fixture }) {
  const { default: dom } = await import(fixture);
  const { default: assert } = await import("node:assert/strict");
  const { default: loose, strictEqual: named } = await import("node:assert");
  const { default: React } = await import("react");
  const { writeSync } = await import("node:fs");
  let event;
  const view = await dom.mount(
    React.createElement("button", { className: "go", onClick: (e) => (event = e) }, "Go"),
  );
  await dom.click(view.container.querySelector("button"));
  const el = dom.document.createElement("div");
  el.className = "card";
  const other = dom.document.createElement("div");
  other.className = "card";
  // Three children, to count: a list says how long it is.
  const holder = dom.document.createElement("section");
  holder.append(dom.document.createElement("a"), dom.document.createElement("b"), "text");
  class Box {
    constructor(element) {
      this.element = element;
    }
  }
  const cases = [
    ["equal(el, null)", () => assert.equal(el, null)],
    ["equal(el, null, message)", () => assert.equal(el, null, "the card is gone")],
    ["strictEqual(el, other)", () => assert.strictEqual(el, other)],
    ["deepEqual([name, reactEvent], [name])", () => assert.deepEqual(["click", event], ["click"])],
    ["deepEqual([el], [other])", () => assert.deepEqual([el], [other])],
    ["loose equal(el, null)", () => loose.equal(el, null)],
    ["a named import of strictEqual(window, null)", () => named(dom.win, null)],
    [
      "deepStrictEqual of Maps keyed by elements",
      () => assert.deepStrictEqual(new Map([[el, 1]]), new Map([[other, 1]])),
    ],
    ["equal(text node, null)", () => assert.equal(dom.document.createTextNode("hello"), null)],
    ["notStrictEqual(el, el)", () => assert.notStrictEqual(el, el)],
    ["match(el, /x/)", () => assert.match(el, /x/)],
    [
      "deepStrictEqual of objects holding an element",
      () => assert.deepStrictEqual(new Box(el), new Box(other)),
    ],
    ["ifError(el)", () => assert.ifError(el)],
    // What a DOM hands out besides nodes: happy-dom gives most of these as Proxies, which show nothing of their link to the element until
    // they are printed.
    ["equal(el.style, null)", () => assert.equal(el.style, null)],
    ["equal(el.classList, null)", () => assert.equal(el.classList, null)],
    ["equal(holder.children, null)", () => assert.equal(holder.children, null)],
    ["equal(holder.childNodes, null)", () => assert.equal(holder.childNodes, null)],
    ["equal(el.attributes, null)", () => assert.equal(el.attributes, null)],
    ["equal(el.dataset, null)", () => assert.equal(el.dataset, null)],
    [
      "equal(el.getBoundingClientRect(), null)",
      () => assert.equal(el.getBoundingClientRect(), null),
    ],
    ["equal(window.location, null)", () => assert.equal(dom.win.location, null)],
    ["equal(window.localStorage, null)", () => assert.equal(dom.win.localStorage, null)],
    ["equal(window.matchMedia(), null)", () => assert.equal(dom.win.matchMedia("print"), null)],
  ];
  // One line per case, written the moment the case is over: a pipe is written asynchronously, and a child that is killed in the middle
  // of a case (the guard's job) would take its buffered output with it, and with it the name of the case that ran away.
  for (const [name, run] of cases) {
    const started = performance.now();
    let error = null;
    try {
      run();
    } catch (thrown) {
      error = thrown;
    }
    const result = {
      name,
      ms: performance.now() - started,
      threw: error !== null,
      message: error?.message ?? null,
      header: error?.stack.split("\n")[0] ?? null,
      frames: error?.stack.split("\n").filter((line) => line.startsWith("    at ")) ?? [],
    };
    writeSync(1, `${JSON.stringify(result)}\n`);
  }
  await view.unmount();
  dom.close();
  const maxRssMb = process.resourceUsage().maxRSS / 1024;
  writeSync(1, `${JSON.stringify({ maxRssMb, ran: cases.length })}\n`);
}

/** A healthy process: mount, click, unmount, close, and end by itself. */
async function cleanRun({ fixture }) {
  const { default: dom } = await import(fixture);
  const { default: React } = await import("react");
  const view = await dom.mount(React.createElement("button", { onClick() {} }, "Go"));
  await dom.click(view.container.querySelector("button"));
  await view.unmount();
  dom.close();
}

/** A main thread that never returns to its event loop. */
async function blocked({ fixture }) {
  await import(fixture);
  for (;;) {
    // Spinning is the point.
  }
}

/** A process that keeps taking memory, yielding between allocations so that only the memory limit can stop it. */
async function ballooning({ fixture }) {
  await import(fixture);
  const keep = [];
  for (;;) {
    keep.push(Buffer.alloc(16 << 20, 1));
    await new Promise((next) => setImmediate(next));
  }
}

/** A healthy process whose timers are mocked, as the tests that drive time do; it stays busy for `ms` of real time. */
async function mockedTimers({ fixture, ms }) {
  await import(fixture);
  const { mock } = await import("node:test");
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const started = performance.now();
  while (performance.now() - started < ms) await new Promise((next) => setImmediate(next));
}

/** A healthy process that says it is ready, then yields until the parent tells it to stop. */
async function waiting({ fixture }) {
  await import(fixture);
  let stop = false;
  process.stdin.on("data", () => (stop = true));
  console.log("ready");
  while (!stop) await new Promise((next) => setImmediate(next));
  process.stdin.destroy();
}

/** A process that keeps taking memory slowly enough for a poll to see it (the test file's bound is what is under test). */
async function growing({ fixture }) {
  await import(fixture);
  const keep = [];
  for (;;) {
    keep.push(Buffer.alloc(16 << 20, 1));
    await new Promise((next) => setTimeout(next, 10));
  }
}

/** A process on which a tool calls `inspector.open()`, and whose main thread then stops at once, at a breakpoint. */
async function opensInspector({ fixture, ms }) {
  await import(fixture);
  const { default: inspector } = await import("node:inspector");
  inspector.open(0, "127.0.0.1", false);
  const stopped = performance.now();
  while (performance.now() - stopped < ms) {
    // The breakpoint: the main thread does not return to its event loop.
  }
  inspector.close();
  console.log("held");
}

/** A process whose main thread waits inside `inspector.open()` for a debugger to connect (the parent connects one). */
async function waitsForDebugger({ fixture }) {
  await import(fixture);
  const { default: inspector } = await import("node:inspector");
  inspector.open(0, "127.0.0.1", true);
  inspector.close();
  console.log("released");
}

/** A process that a debugger is attached to from outside while it runs (SIGUSR1 starts the inspector), and that stops later. */
async function attachedBySignal({ fixture, ms }) {
  const { default: inspector } = await import("node:inspector");
  await import(fixture);
  console.log("ready");
  const started = performance.now();
  while (inspector.url() === undefined && performance.now() - started < 10_000)
    await new Promise((next) => setImmediate(next));
  if (inspector.url() === undefined) return console.log("no inspector");
  // The pings answered from here on say that a debugger is there; then a breakpoint.
  await new Promise((next) => setTimeout(next, 300));
  const stopped = performance.now();
  while (performance.now() - stopped < ms) {
    // The breakpoint: the main thread does not return to its event loop.
  }
  inspector.close();
  console.log("held");
}

/** A process whose main thread is busy, without allocating, for `ms`: a stall for a guard that is looking, and a breakpoint for a debugger. */
async function busyFor({ fixture, ms }) {
  await import(fixture);
  const started = performance.now();
  while (performance.now() - started < ms) {
    // Busy is the point.
  }
  console.log("done");
}

/**
 * The two shapes that count as a DOM object by what they point at, under an `isLive` of this child's own (a class `Doc` and a class
 * `Ev`, so that nothing here is a DOM that could be printed): what each failure says, as JSON lines.
 */
async function pointingShapes({ guard }) {
  const { install } = await import(guard);
  const { default: assert } = await import("node:assert/strict");
  const { writeSync } = await import("node:fs");
  class Doc {}
  class Ev {}
  install({
    isLive: (value) => value instanceof Doc || value instanceof Ev,
    describe: (value) =>
      value instanceof Doc ? "Doc" : value instanceof Ev ? "Ev" : "a thing that points at one",
  });
  const prevent = () => {};
  const cases = {
    "ownerDocument is a live object": () =>
      assert.strictEqual({ ownerDocument: new Doc() }, { ownerDocument: new Doc() }),
    "nativeEvent is a live object": () =>
      assert.strictEqual(
        { nativeEvent: new Ev(), preventDefault: prevent },
        { nativeEvent: new Ev(), preventDefault: prevent },
      ),
    // A `nativeEvent` without a `preventDefault` is not an event.
    "nativeEvent without a preventDefault": () =>
      assert.strictEqual({ nativeEvent: new Ev() }, { nativeEvent: new Ev() }),
    "ownerDocument is null": () =>
      assert.strictEqual({ ownerDocument: null }, { ownerDocument: null }),
  };
  for (const [name, run] of Object.entries(cases)) {
    let message = null;
    try {
      run();
    } catch (error) {
      message = error.message;
    }
    writeSync(1, `${JSON.stringify({ name, message })}\n`);
  }
}

/* ---------- A failing comparison with a DOM object in it ---------- */

test("a failing comparison with a DOM element, a React event or the window fails in milliseconds with the object's name", async () => {
  const run = await inChild(failures, {}, { env: { JAI_DOM_GUARD_RSS_MB: "600" } });
  const lines = run.stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const results = lines.filter((line) => line.name);
  const { maxRssMb, ran } = lines.find((line) => "maxRssMb" in line) ?? {};
  assert.equal(
    run.status,
    0,
    `the child ended with ${run.signal ?? run.status} during the case after ${results.at(-1)?.name ?? "the start"}: ${run.stderr}`,
  );
  assert.equal(results.length, ran, "every case ran");
  const names = {
    "deepEqual([name, reactEvent], [name])": /React click on <button\.go "Go">/,
    "a named import of strictEqual(window, null)": /Window/,
    "equal(text node, null)": /#text "hello"/,
    "match(el, /x/)": /must be of type string.*<div\.card>/s,
    "ifError(el)": /ifError got unwanted exception: .*<div\.card>/,
    // A collection is named by its class, and by its length when it is a list.
    "equal(el.style, null)": /CSSStyleDeclaration/,
    "equal(el.classList, null)": /DOMTokenList\(1\)/,
    "equal(holder.children, null)": /HTMLCollection\(2\)/,
    "equal(holder.childNodes, null)": /NodeList\(3\)/,
    "equal(el.attributes, null)": /NamedNodeMap\(1\)/,
    "equal(el.dataset, null)": /DOMStringMap/,
    "equal(el.getBoundingClientRect(), null)": /DOMRect/,
    "equal(window.location, null)": /Location/,
    "equal(window.localStorage, null)": /Storage/,
    "equal(window.matchMedia(), null)": /MediaQueryList/,
  };
  for (const name of Object.keys(names))
    assert.ok(
      results.some((result) => result.name === name),
      `${name} must be one of the cases`,
    );
  for (const result of results) {
    assert.equal(result.threw, true, `${result.name} must fail`);
    assert.ok(result.ms < 2000, `${result.name} took ${result.ms} ms`);
    assert.match(result.message, names[result.name] ?? /<div\.card>/, result.name);
    assert.ok(result.message.length < 2048, `${result.name}: a ${result.message.length} B message`);
  }
  // The message the test wrote stays the message.
  assert.match(
    results.find((result) => result.name === "equal(el, null, message)").message,
    /^the card is gone/,
  );
  // The failure is reported from the test that made the comparison, in Node's own words, not from inside the guard.
  for (const result of results.filter((result) => !result.name.startsWith("match"))) {
    assert.match(result.header, /^AssertionError \[ERR_ASSERTION\]: /, result.name);
    assert.doesNotMatch(result.frames[0], /dom-guard/, result.name);
  }
  assert.ok(maxRssMb < 400, `the child peaked at ${maxRssMb} MB`);
});

/* ---------- Everything else is as it was ---------- */

const failure = (run) => {
  try {
    run();
  } catch (error) {
    return error;
  }
  return assert.fail("it did not fail");
};

/** What a call does, as text that two calls can be compared by: "passes", or what it threw (its class, its code, its message). */
const outcome = (call) => {
  try {
    call();
    return "passes";
  } catch (error) {
    return `${error?.constructor?.name} ${error?.code} generated=${error?.generatedMessage}: ${error?.message}`;
  }
};

test("a comparison that passes still passes with a DOM object in it: the same object, deep, in a Map, negated", async () => {
  let seen;
  const view = await dom.mount(h("button", { onClick: (event) => (seen = event) }, "Go"));
  await dom.click(view.container.querySelector("button"));
  const el = view.container.querySelector("button");
  const other = dom.document.createElement("button");
  assert.equal(el, el);
  assert.strictEqual(el, el);
  assert.deepEqual(el, el);
  looseAssert.equal(el, el);
  looseAssert.deepEqual({ el }, { el });
  assert.notEqual(el, null);
  assert.notStrictEqual(el, other);
  assert.notDeepEqual([el], [other]);
  assert.notDeepStrictEqual({ el }, { el: other });
  assert.deepEqual({ a: [el], b: { seen } }, { a: [el], b: { seen } });
  assert.deepStrictEqual(new Map([[el, { seen }]]), new Map([[el, { seen }]]));
  assert.deepStrictEqual(new Set([el, dom.win]), new Set([el, dom.win]));
  const loop = { el };
  loop.self = loop;
  assert.deepStrictEqual(loop, loop);
  assert.partialDeepStrictEqual({ el, n: 1 }, { el });
  // What the stand-in copies keep: a hole in an array and the prototype of an object are still compared.
  const holey = [undefined, el];
  delete holey[0];
  assert.deepStrictEqual(holey, holey.slice());
  assert.throws(() => assert.deepStrictEqual(holey, [undefined, el]), /deep-equal/);
  class Card {
    constructor(element) {
      this.element = element;
    }
  }
  assert.deepStrictEqual(new Card(el), new Card(el));
  assert.throws(() => assert.deepStrictEqual(new Card(el), { element: el }), /deep-equal/);
  await view.unmount();
});

test("a comparison that passes is Node's own call: it reads nothing and gives the verdict Node gives", () => {
  const el = dom.document.createElement("div");
  // `==` turns an element into a string (happy-dom's is its HTML), and Node passes a comparison with that string: so does this.
  looseAssert.equal(el, String(el));
  looseAssert.notEqual(el, `${String(el)} `);
  assert.throws(() => looseAssert.equal(el, `${String(el)} `), /<div> \(detached\)/);
  // A passing strictEqual of one object with itself does not read its getters, however many its properties are.
  let reads = 0;
  const watched = {
    get value() {
      reads += 1;
      return el;
    },
  };
  assert.strictEqual(watched, watched);
  assert.notStrictEqual(watched, {});
  looseAssert.equal(watched, watched);
  assert.equal(reads, 0);
  // Every pair of plain values gets the verdict Node gives, for each of the four, loose and strict.
  const values = [0, -0, NaN, 1, "1", "", null, undefined, true, 0n, {}, [], Symbol.for("x")];
  for (const [ours, theirs] of [
    [assert, originals.strict],
    [looseAssert, originals.assert],
  ])
    for (const name of ["equal", "notEqual", "strictEqual", "notStrictEqual"])
      for (const a of values)
        for (const b of values)
          assert.equal(
            outcome(() => ours[name](a, b)),
            outcome(() => theirs[name](a, b)),
            `${name}(${String(a)}, ${String(b)})`,
          );
  // `valueOf` runs once in a passing comparison, as in Node, and not a second time.
  let converted = 0;
  const counted = {
    valueOf() {
      converted += 1;
      return 1;
    },
  };
  looseAssert.equal(counted, 1);
  looseAssert.notEqual(counted, 2);
  assert.equal(converted, 2);
  // A call missing an argument is refused by Node, and says so without printing the element.
  assert.throws(() => assert.strictEqual(el), { code: "ERR_MISSING_ARGS" });
  assert.throws(() => assert.deepEqual(el), { code: "ERR_MISSING_ARGS" });
});

test("a value whose keys cannot be read is compared as Node compares it", () => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  const el = dom.document.createElement("div");
  // None of these reads the keys of the revoked Proxy, in Node or here.
  originals.strict.deepStrictEqual(proxy, proxy);
  assert.deepStrictEqual(proxy, proxy);
  assert.deepStrictEqual([proxy, el], [proxy, el]);
  assert.strictEqual(proxy, proxy);
  assert.notDeepStrictEqual([proxy], [el]);
});

test("ifError fails with the name of a DOM object as Node fails with a value, and is Node's own for everything else", () => {
  const el = dom.document.createElement("div");
  assert.ifError(null);
  assert.ifError(undefined);
  const error = failure(() => assert.ifError(el));
  assert.match(error.message, /^ifError got unwanted exception: .*<div> \(detached\)/);
  const boom = new Error("boom");
  const ours = failure(() => assert.ifError(boom));
  const theirs = failure(() => originals.strict.ifError(boom));
  assert.equal(ours.message, theirs.message);
  assert.equal(ours.stack.split("\n")[0], theirs.stack.split("\n")[0]);
  // It keeps what it made of the error it was given: the frames of `boom`.
  assert.ok(ours.stack.includes("at "), ours.stack);
  assert.equal(
    ours.stack.includes(boom.stack.split("\n")[1]),
    theirs.stack.includes(boom.stack.split("\n")[1]),
  );
});

test("a failure with no DOM object in it is Node's own: the same message, the same header, no frame from the guard", () => {
  const same = (call, original, ...args) => {
    const ours = failure(() => call(...args));
    const theirs = failure(() => original(...args));
    assert.equal(ours.message, theirs.message);
    assert.equal(ours.stack.split("\n")[0], theirs.stack.split("\n")[0]);
    assert.doesNotMatch(ours.stack, /dom-guard\.mjs/);
    assert.equal(ours.generatedMessage, theirs.generatedMessage);
  };
  const nested = [
    { a: 1, b: [1, 2, { c: 3 }] },
    { a: 1, b: [1, 2, { c: 4 }] },
  ];
  same(assert.deepStrictEqual, originals.strict.deepStrictEqual, ...nested);
  same(assert.deepEqual, originals.strict.deepEqual, ...nested);
  same(assert.strictEqual, originals.strict.strictEqual, "a", "b");
  same(assert.equal, originals.strict.equal, 1, 2);
  same(assert.strictEqual, originals.strict.strictEqual, 1, 2, "one is not two");
  same(assert.notStrictEqual, originals.strict.notStrictEqual, "a", "a");
  same(assert.partialDeepStrictEqual, originals.strict.partialDeepStrictEqual, { a: 1 }, { a: 2 });
  same(looseAssert.equal, originals.assert.equal, 1, 2);
  same(looseAssert.deepEqual, originals.assert.deepEqual, { a: 1 }, { a: "2" });
  same(assert.match, originals.strict.match, "abc", /x/);
  same(assert.doesNotMatch, originals.strict.doesNotMatch, "abc", /b/);
  // A Date holds its time in an internal slot: it is left as it is and compared as Node compares it.
  same(assert.deepStrictEqual, originals.strict.deepStrictEqual, [new Date(0)], [new Date(1)]);
});

test("an object that only has the name of a DOM node's or a React event's property, and holds no DOM object, is compared as Node compares it", () => {
  // `ownerDocument` and `nativeEvent` with `preventDefault` are how a node and a React event are told from a record, but only when they
  // point at a DOM object. A rule that went by the names took these for DOM objects, which are compared by identity: `deepStrictEqual` of
  // two equal ones failed and `notDeepStrictEqual` of them passed (a negated assertion that passes silently).
  class Owned {
    constructor(n) {
      this.ownerDocument = n;
    }
  }
  const prevent = () => {};
  const shapes = {
    "{ ownerDocument }": (n) => ({ ownerDocument: n }),
    "a class instance with an ownerDocument": (n) => new Owned(n),
    "a fake React event": (n) => ({
      type: "click",
      nativeEvent: { x: n },
      preventDefault: prevent,
    }),
    "an ownerDocument inside an array and a Map": (n) => [new Map([["k", { ownerDocument: n }]])],
  };
  const seen = new Set();
  for (const [ours, theirs] of [
    [assert, originals.strict],
    [looseAssert, originals.assert],
  ])
    for (const [shape, make] of Object.entries(shapes)) {
      const same = make(1);
      // Equal, unequal, equal only loosely ("1" for 1), and one object against itself.
      const pairs = [
        ["equal", make(1), make(1)],
        ["unequal", make(1), make(2)],
        ["loosely equal", make(1), make("1")],
        ["the same object", same, same],
      ];
      for (const name of [
        "deepEqual",
        "deepStrictEqual",
        "notDeepEqual",
        "notDeepStrictEqual",
        "strictEqual",
      ])
        for (const [pair, a, b] of pairs) {
          const result = outcome(() => ours[name](a, b));
          assert.equal(
            result,
            outcome(() => theirs[name](a, b)),
            `${name} of ${shape}, ${pair}`,
          );
          seen.add(result === "passes" ? "passes" : "fails");
        }
    }
  // The table has both kinds of outcome in it, so it is not agreeing about one thing.
  assert.deepEqual([...seen].sort(), ["fails", "passes"]);
});

test("what points at a DOM object is one, whatever the object is: an ownerDocument, or a nativeEvent with a preventDefault", async () => {
  // Under an `isLive` that knows nothing of the objects themselves, so that it is the rule that decides. A failure names what it found.
  const run = await inChild(pointingShapes);
  assert.equal(run.status, 0, run.stderr);
  const said = Object.fromEntries(
    run.stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .map(({ name, message }) => [name, message]),
  );
  assert.match(said["ownerDocument is a live object"], /a thing that points at one/);
  assert.match(said["nativeEvent is a live object"], /a thing that points at one/);
  // Not these. A `nativeEvent` without a `preventDefault` is not an event: the object is searched and the live object in it is named,
  // as for any record. An `ownerDocument` that is not a document makes no DOM object, and the failure is Node's own.
  assert.match(said["nativeEvent without a preventDefault"], /nativeEvent: 'Ev'/);
  assert.doesNotMatch(said["nativeEvent without a preventDefault"], /points at one/);
  assert.match(
    said["ownerDocument is null"],
    /Values have same structure but are not reference-equal/,
  );
});

test("what is Node's own is not taken for a DOM object, though the window exposes a class of it: an EventEmitter, a stream", () => {
  // The window's WritableStream is `stream.Writable`, and its chain reaches EventEmitter: a rule that counts what the window exposes
  // would count these, and fail a comparison Node passes. ChatEngine is an EventEmitter, and the tests of the app compare around it.
  assert.deepStrictEqual(new EventEmitter(), new EventEmitter());
  assert.deepStrictEqual({ emitter: new EventEmitter() }, { emitter: new EventEmitter() });
  class Engine extends EventEmitter {
    constructor(turns) {
      super();
      this.turns = turns;
    }
  }
  // And when it fails, it fails as Node says, not with a name.
  const stream = new PassThrough();
  const engine = new Engine(1);
  const same = (call, original, ...args) =>
    assert.equal(failure(() => call(...args)).message, failure(() => original(...args)).message);
  same(assert.strictEqual, originals.strict.strictEqual, stream, null);
  same(assert.deepStrictEqual, originals.strict.deepStrictEqual, stream, null);
  same(assert.deepStrictEqual, originals.strict.deepStrictEqual, engine, new Engine(2));
  same(
    assert.deepStrictEqual,
    originals.strict.deepStrictEqual,
    { engine },
    { engine: new Engine(2) },
  );
  assert.match(failure(() => assert.deepStrictEqual(engine, new Engine(2))).message, /turns/);
});

test("a comparison that fails on a DOM object that a name does not tell apart still fails", () => {
  const el = dom.document.createElement("div");
  // The name of the element is a string that is equal to it once the elements are replaced by names; the stand-ins that decide the
  // result are not names, so this fails, with the name in the message.
  const error = failure(() => assert.deepEqual([el], [dom.describe(el)]));
  assert.match(
    error.message,
    /deepStrictEqual failed on DOM objects that a name does not tell apart: <div> \(detached\)/,
  );
  assert.equal(failure(() => assert.deepEqual([el], [dom.describe(el)], "no")).message, "no");
});

test("a DOM object is named by its tag, id, classes, label and place", async () => {
  const view = await dom.mount(
    h("div", null, h("button", { id: "save", className: "btn primary" }, "Save  it\n now"), h("i")),
  );
  const [button, icon] = view.container.querySelectorAll("button, i");
  const { describe } = dom;
  assert.equal(describe(button), '<button#save.btn.primary "Save it now">');
  assert.equal(describe(icon), "<i>");
  button.setAttribute("aria-label", "Stop");
  assert.equal(describe(button), '<button#save.btn.primary "Stop">');
  button.setAttribute("aria-label", "A label that is far longer than a failure message needs");
  assert.equal(describe(button), '<button#save.btn.primary "A label that is far long…">');
  const loose = dom.document.createElement("section");
  assert.equal(describe(loose), "<section> (detached)");
  assert.equal(describe(dom.document.createTextNode("hello")), '#text "hello"');
  assert.equal(describe(dom.document), "#document");
  assert.equal(describe(dom.win), "Window");
  assert.equal(describe(new dom.win.MouseEvent("click")), "MouseEvent(click)");
  await view.unmount();
  assert.equal(
    describe(button),
    '<button#save.btn.primary "A label that is far long…"> (detached)',
  );
});

/* ---------- The watchdog ---------- */

test("a process whose main thread is blocked is killed within seconds, with one line that says why", async () => {
  const run = await inChild(blocked, {}, { env: { JAI_DOM_GUARD_STALL_MS: "500" } });
  assert.equal(run.signal, "SIGKILL");
  assert.match(run.stderr, /unresponsive .*Usual cause/);
  assert.match(run.stderr, guardLine);
  assert.equal(run.stderr.trim().split("\n").length, 1);
});

test("a process that holds more memory than the limit is killed, with one line that says why", async () => {
  const run = await inChild(
    ballooning,
    {},
    { env: { JAI_DOM_GUARD_RSS_MB: "250", JAI_DOM_GUARD_STALL_MS: "60000" } },
  );
  assert.equal(run.signal, "SIGKILL");
  assert.match(run.stderr, /RSS \d+ MB \(limit 250 MB\)\. Usual cause/);
  assert.equal(run.stderr.trim().split("\n").length, 1);
});

test("a healthy process that mounts, clicks and unmounts ends by itself, and the guard says nothing", async () => {
  const run = await inChild(cleanRun);
  assert.equal(run.signal, null);
  assert.equal(run.status, 0, run.stderr);
  assert.doesNotMatch(run.stderr, /jai DOM test guard/);
});

test("a process whose timers and clock are mocked is not taken for a stuck one", async () => {
  // The pings run on the guard's own thread with its own timers, so a test that mocks setTimeout, setInterval and Date, as the ones that
  // drive time do, still answers them. The limit is 1 s and the process is busy for 2.5 s.
  const run = await inChild(
    mockedTimers,
    { ms: 2500 },
    { env: { JAI_DOM_GUARD_STALL_MS: "1000" } },
  );
  assert.equal(run.signal, null);
  assert.equal(run.status, 0, run.stderr);
  assert.doesNotMatch(run.stderr, /jai DOM test guard/);
});

test("a process that is paused and resumed (SIGSTOP, a sleeping laptop) is not taken for a stuck one", async () => {
  // The guard counts the pings that went unanswered, not the time that passed: a paused process stops its watchdog too, and on waking it
  // has missed one. The pause is 2.5 s against a limit of 1 s.
  const run = await inChild(
    waiting,
    {},
    {
      env: { JAI_DOM_GUARD_STALL_MS: "1000" },
      onStart(proc, stdout) {
        if (!stdout.includes("ready") || proc.paused) return;
        proc.paused = true;
        proc.kill("SIGSTOP");
        setTimeout(() => {
          proc.kill("SIGCONT");
          // Long enough after the wake-up for the guard to have had the chance to be wrong.
          setTimeout(() => proc.stdin.write("stop\n"), 500);
        }, 2500);
      },
    },
  );
  assert.equal(run.signal, null);
  assert.equal(run.status, 0, run.stderr);
  assert.doesNotMatch(run.stderr, /jai DOM test guard/);
});

/**
 * A `node --test` file that holds the DOM fixture: `body` is the source of its tests. Returns what the runner printed, and how it ended.
 * The memory limit is 400 MB, so that a runaway ends in a moment. `run` is for `child` (a test of a file that may never end sets a
 * `deadlineMs`); its `env` is added to the limit.
 */
async function testFile(t, name, body, { env, ...run } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "jai-dom-guard-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, name);
  writeFileSync(file, `import test from "node:test";\n${body}\n`);
  return child(["--test", file], { env: { JAI_DOM_GUARD_RSS_MB: "400", ...env }, ...run });
}

test("a test file that spins is killed under node --test, whose files carry --inspect-* flags though no debugger is there", async (t) => {
  // Node 26's test runner starts each test file with `--inspect-publish-uid=stderr,http` and `--inspect-port=127.0.0.1:9229` in its
  // execArgv, and no inspector open. A guard that took any `--inspect…` flag for a debugger had its stall check off in every
  // `node --test` run (`pnpm test` and the Electron runner included): a test that spun without allocating was never ended. The limit is
  // 2 s; the file's own bound is 20 s, and ends the whole tree (the runner and the file it started) if the guard does not.
  const run = await testFile(
    t,
    "spins.test.mjs",
    [
      'import { writeSync } from "node:fs";',
      `import ${JSON.stringify(fixture)};`,
      'test("spins", () => {',
      '  writeSync(1, "spinning\\n");',
      "  for (;;) {",
      "    // Spinning is the point.",
      "  }",
      "});",
    ].join("\n"),
    { env: { JAI_DOM_GUARD_STALL_MS: "2000" }, deadlineMs: 20_000 },
  );
  const output = run.stdout + run.stderr;
  assert.notEqual(run.status, 0, "the run must fail");
  // The file got as far as the loop, so what ended it was the loop.
  assert.match(output, /spinning/);
  assert.match(
    output,
    /jai DOM test guard: killed this process: main thread unresponsive for \d+\.\d s \(limit 2000 ms\)\. Usual cause/,
  );
});

test("a debugger opened while the process runs is not taken for a stuck thread, even when the thread stops at once", async () => {
  // A tool that calls `inspector.open()` and a breakpoint right after it leave no ping for the main thread to answer in between, so the
  // guard is told at the call. The limit is 0.5 s and the thread is still for 2 s.
  const run = await inChild(
    opensInspector,
    { ms: 2000 },
    { env: { JAI_DOM_GUARD_STALL_MS: "500" } },
  );
  assert.equal(run.signal, null);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /held/);
  assert.doesNotMatch(run.stderr, /jai DOM test guard/);
});

test("a debugger attached from outside while the process runs is not taken for a stuck thread either", async () => {
  // SIGUSR1 starts the inspector on a running process (a random port, so that this does not meet another process's 9229), and the
  // guard learns of it from the answers to its pings. The limit is 1 s and the thread, later, is still for 2.5 s.
  const run = await inChild(
    attachedBySignal,
    { ms: 2500 },
    {
      env: { JAI_DOM_GUARD_STALL_MS: "1000", NODE_OPTIONS: "--inspect-port=0" },
      onStart(proc, stdout) {
        if (stdout.includes("ready") && !proc.signalled) {
          proc.signalled = true;
          proc.kill("SIGUSR1");
        }
      },
    },
  );
  assert.equal(run.signal, null);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /held/);
  assert.doesNotMatch(run.stderr, /jai DOM test guard/);
});

test("a main thread that waits inside inspector.open for a debugger is not taken for a stuck one", async () => {
  // `open(port, host, true)` does not return until a debugger connects, and the thread does not answer a ping all that time. The limit
  // is 0.5 s; the parent connects a debugger (a WebSocket that says it is ready) 1.5 s after the inspector announces its address.
  let socket;
  const run = await inChild(
    waitsForDebugger,
    {},
    {
      env: { JAI_DOM_GUARD_STALL_MS: "500" },
      onStart(proc, stdout, stderr) {
        const address = stderr.match(/ws:\/\/127\.0\.0\.1:\d+\/[0-9a-f-]+/)?.[0];
        if (!address || proc.connecting) return;
        proc.connecting = true;
        setTimeout(() => {
          socket = new WebSocket(address);
          socket.onopen = () =>
            socket.send(JSON.stringify({ id: 1, method: "Runtime.runIfWaitingForDebugger" }));
        }, 1500);
        // If the debugger cannot connect the child would wait for ever: end it, and the test says why.
        setTimeout(() => proc.kill("SIGKILL"), 10_000).unref();
      },
    },
  );
  socket?.close();
  assert.equal(run.signal, null, run.stderr);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /released/);
  assert.doesNotMatch(run.stderr, /jai DOM test guard/);
});

test("a debugger asked for on the command line or in NODE_OPTIONS switches the stall check off; flags that only configure one do not", async () => {
  // Busy for 2 s against a limit of 0.5 s, without a debugger attached: what decides is whether the process was started for one. Only
  // `--inspect`, `--inspect-brk` and `--inspect-wait` ask for an inspector. `--inspect-port` and `--inspect-publish-uid` only set up one
  // that something else opens, and are the flags `node --test` gives its files. (Port 0, so that this does not meet another process's 9229.)
  const cases = [
    ["--inspect=127.0.0.1:0", { flags: ["--inspect=127.0.0.1:0"] }, false],
    [
      "NODE_OPTIONS=--inspect=127.0.0.1:0",
      { env: { NODE_OPTIONS: "--inspect=127.0.0.1:0" } },
      false,
    ],
    ["--inspect-port=0", { flags: ["--inspect-port=0"] }, true],
    ["--inspect-publish-uid=stderr,http", { flags: ["--inspect-publish-uid=stderr,http"] }, true],
  ];
  for (const [name, { flags, env = {} }, killed] of cases) {
    const run = await inChild(
      busyFor,
      { ms: 2000 },
      { flags, env: { JAI_DOM_GUARD_STALL_MS: "500", ...env }, deadlineMs: 20_000 },
    );
    if (killed) {
      assert.equal(run.signal, "SIGKILL", `${name}: the stall must be seen: ${run.stderr}`);
      assert.match(run.stderr, /unresponsive .*Usual cause/, name);
    } else {
      assert.equal(run.signal, null, `${name}: a debugger is there: ${run.stderr}`);
      assert.equal(run.status, 0, `${name}: ${run.stderr}`);
      assert.match(run.stdout, /done/, name);
      assert.doesNotMatch(run.stderr, /jai DOM test guard/, name);
    }
  }
});

test("a child that outgrows the memory bound this file keeps is killed by it, and the test says so", async () => {
  // This child only takes memory; nothing is printed. Its own guard is on, with its limit above this file's bound (1000 MB against
  // 300 MB), so that it would be a second bound and not the only one: what ends the child is the bound under test.
  await assert.rejects(
    inChild(growing, {}, { env: { JAI_DOM_GUARD_RSS_MB: "1000" }, boundMb: 300 }),
    /a child held \d+ MB .* past this file's bound of 300 MB, and was killed by it/,
  );
});

test("a child that cannot be looked at is killed, for a bound that is not watching is not a bound", async () => {
  await assert.rejects(
    inChild(waiting, {}, { ps: "jai-no-such-command" }),
    /could not look at the child's memory \(jai-no-such-command/,
  );
});

test("t.assert from node:test is covered when the fixture comes first: the failure takes milliseconds and names the element", async (t) => {
  // node:test copies the methods of node:assert the first time `t.assert` is read in a process, so a test file that imports the fixture
  // at its top gets the safe ones.
  const run = await testFile(
    t,
    "t-assert-covered.test.mjs",
    [
      `import dom from ${JSON.stringify(fixture)};`,
      'test("t.assert compares an element", (t) => {',
      '  t.assert.strictEqual(dom.document.createElement("div"), null);',
      "});",
    ].join("\n"),
  );
  assert.notEqual(run.status, 0, "the run must fail");
  assert.equal(run.signal, null);
  assert.match(run.stdout, /strictly equal:\s+\+ actual - expected\s+\+ '<div> \(detached\)'/);
  assert.doesNotMatch(run.stdout + run.stderr, /jai DOM test guard/);
});

test("t.assert from node:test read before the fixture is not covered, and the watchdog is what ends it", async (t) => {
  // The gap: a `t.assert` that was read before the fixture patched node:assert keeps the methods it copied then. Here the first test reads
  // it and the second loads the fixture afterwards; comparing an element through it still runs away, and the memory limit ends it.
  const run = await testFile(
    t,
    "t-assert-early.test.mjs",
    [
      'test("t.assert is read first", (t) => t.assert.ok(true));',
      'test("then the fixture loads and t.assert prints an element", async (t) => {',
      `  const { default: dom } = await import(${JSON.stringify(fixture)});`,
      '  t.assert.strictEqual(dom.document.createElement("div"), null);',
      "});",
    ].join("\n"),
  );
  assert.notEqual(run.status, 0, "the run must fail");
  assert.match(
    run.stdout + run.stderr,
    /jai DOM test guard: killed this process: RSS \d+ MB \(limit 400 MB\)/,
  );
});
