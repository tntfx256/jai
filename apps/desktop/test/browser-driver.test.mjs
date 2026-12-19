import test from "node:test";
import assert from "node:assert/strict";
import {
  LOAD_CAP_MS,
  READY_CAP_MS,
  QUIET_MS,
  SETTLE_CAP_MS,
  STALE_REQUEST_MS,
  createBrowserDriver,
} from "../src/browser-driver.ts";
import { fakeClock } from "./fixtures/fake-clock.mjs";
import { loadCapture } from "./fixtures/fake-debugger.mjs";
import { fakePort } from "./fixtures/fake-browser-port.mjs";
import { CLOSED_BY_USER } from "../src/browser-port.ts";

const ORIGIN = "http://127.0.0.1:8790";
/** A tab whose pages are the recorded ones: /form.html shows ax/form.json. `plans` overrides what a navigation does, by page name. */
function setup(plans = {}, driverOptions = {}, portOptions = {}) {
  const clock = fakeClock();
  const port = fakePort({
    clock,
    ...portOptions,
    script: (url) => {
      const name = new URL(url).pathname.slice(1).replace(/\.html$/, "");
      const plan = typeof plans[name] === "function" ? plans[name]() : (plans[name] ?? {});
      return { loadMs: 100, title: name, capture: loadCapture(name), ...plan };
    },
  });
  const driver = createBrowserDriver({ port, clock, ...driverOptions });
  const call = (signal = new AbortController().signal) => driver.forCall(signal);
  /** Runs an action against the fake clock and reports how long it took in fake time. */
  const timed = async (promise) => {
    const started = clock.now();
    const result = await clock.run(promise);
    return { result, ms: clock.now() - started };
  };
  return { clock, port, driver, call, timed, dbg: port.debuggerLike };
}

test("the waiting constants are the ones spike C0 measured", () => {
  assert.deepEqual(
    [LOAD_CAP_MS, SETTLE_CAP_MS, QUIET_MS, STALE_REQUEST_MS],
    [10_000, 4_000, 500, 2_000],
  );
});

test("open loads the page, waits for it to be quiet, and returns the page", async () => {
  const { call, port, timed, dbg } = setup({ form: { title: "Form test" } });
  const { result, ms } = await timed(call().open({ url: ORIGIN + "/form.html" }));
  assert.deepEqual(
    port.calls.map((c) => c.call),
    ["ready", "navigate"],
  );
  assert.equal(port.calls[1].url, ORIGIN + "/form.html");
  assert.equal(result.isError, undefined);
  assert.equal(result.outcome, `opened ${ORIGIN}/form.html`);
  assert.equal(result.url, ORIGIN + "/form.html");
  assert.equal(result.title, "Form test");
  assert.equal(result.status, "loaded · 13 elements · full");
  assert.match(result.body, /^# Contact\n\(form\)\nName \[1 textbox "Name" required\]/);
  // Load (100 ms) and then the quiet period: nothing is waited for beyond it.
  assert.ok(ms >= 100 + QUIET_MS && ms < 100 + QUIET_MS + 100, `${ms} ms`);
  assert.ok(dbg.methods().includes("Accessibility.getFullAXTree"));
  assert.ok(!dbg.methods().includes("Runtime.enable"));
});

test("only http and https addresses are opened, and a refused one touches no tab", async () => {
  const { call, port, timed } = setup();
  for (const url of [
    "javascript:alert(1)",
    "file:///etc/hosts",
    "not an address",
    "data:text/html,x",
    42,
    undefined,
  ]) {
    const { result } = await timed(call().open({ url }));
    assert.equal(result.isError, true, String(url));
    assert.match(result.outcome, /^open failed: /);
  }
  assert.deepEqual(port.calls, []);
});

test("a page that never finishes loading is read at the load cap and says so", async () => {
  const { call, timed } = setup({ form: { loadMs: 60_000 } });
  const { result, ms } = await timed(call().open({ url: ORIGIN + "/form.html" }));
  assert.ok(ms >= LOAD_CAP_MS && ms < LOAD_CAP_MS + 100, `${ms} ms`);
  assert.match(result.status, /^loading: still · 13 elements/);
  assert.match(result.body, /# Contact/);
});

test("a page that keeps fetching is read at the settle cap, not before and not much after", async () => {
  // A request starts every 300 ms and lasts 200 ms, for ever: never quiet.
  const requests = Array.from({ length: 80 }, (_, i) => ({
    id: "r" + i,
    at: 150 + i * 300,
    duration: 200,
  }));
  const { call, timed } = setup({ form: { requests } });
  const { result, ms } = await timed(call().open({ url: ORIGIN + "/form.html" }));
  assert.ok(ms >= 100 + SETTLE_CAP_MS && ms < 100 + SETTLE_CAP_MS + 100, `${ms} ms`);
  assert.match(result.status, /^loading: still /);
});

test("the page is quiet when no request started or finished for 500 ms", async () => {
  const { call, timed } = setup({ form: { requests: [{ id: "a", at: 150, duration: 300 }] } });
  const { result, ms } = await timed(call().open({ url: ORIGIN + "/form.html" }));
  assert.ok(ms >= 450 + QUIET_MS && ms < 450 + QUIET_MS + 100, `${ms} ms`);
  assert.match(result.status, /^loaded /);
});

test("a request that never finishes is ignored once it is older than 2 s; a ping never counts", async () => {
  const { call, timed } = setup({
    form: {
      requests: [
        { id: "hang", at: 50 }, // never finishes
        { id: "beacon", at: 700, type: "Ping", duration: 10 },
        { id: "beacon2", at: 1500, type: "Ping", duration: 10 },
      ],
    },
  });
  const { result, ms } = await timed(call().open({ url: ORIGIN + "/form.html" }));
  assert.ok(ms >= 50 + STALE_REQUEST_MS && ms < 50 + STALE_REQUEST_MS + 100, `${ms} ms`);
  assert.match(result.status, /^loaded /);
});

test("a stopped call stops waiting at once and sends nothing more to the page", async () => {
  const { call, clock, dbg, timed } = setup({ form: { requests: [{ id: "hang", at: 50 }] } });
  const controller = new AbortController();
  let commandsAtAbort = -1;
  clock.after(1000, () => {
    commandsAtAbort = dbg.commands.length;
    controller.abort();
  });
  const started = clock.now();
  await assert.rejects(
    timed(call(controller.signal).open({ url: ORIGIN + "/form.html" })),
    /abort/i,
  );
  assert.ok(clock.now() - started < 1000 + 100, "returned at once");
  assert.equal(dbg.commands.length, commandsAtAbort);
  assert.ok(commandsAtAbort > 0);
});

test("a call stopped while the page is being read sends nothing more to it", async () => {
  // Reading a page with frames is several commands; the tree of the page takes 300 ms to come back, and the call is stopped meanwhile.
  const { call, clock, dbg, timed } = setup(
    {},
    {},
    { delays: { "Accessibility.getFullAXTree": 300 } },
  );
  const controller = new AbortController();
  // The load ends at 100 ms and the quiet period at 600 ms; the first tree is asked for then.
  let commandsAtAbort = -1;
  clock.after(800, () => {
    commandsAtAbort = dbg.commands.length;
    controller.abort();
  });
  await assert.rejects(
    timed(call(controller.signal).open({ url: ORIGIN + "/iframe.html" })),
    /abort/i,
  );
  await clock.run(clock.sleep(2000));
  assert.ok(commandsAtAbort > 0);
  assert.equal(dbg.commands.length, commandsAtAbort);
});

test("an abort after the result was returned does nothing", async () => {
  const { call, dbg, timed } = setup();
  const controller = new AbortController();
  const { result } = await timed(call(controller.signal).open({ url: ORIGIN + "/form.html" }));
  assert.equal(result.isError, undefined);
  const count = dbg.commands.length;
  controller.abort();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(dbg.commands.length, count);
});

test("a call that was stopped before it started does not touch the tab", async () => {
  const { call, port, timed } = setup();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    timed(call(controller.signal).open({ url: ORIGIN + "/form.html" })),
    /abort/i,
  );
  assert.deepEqual(port.calls, []);
});

test("the tab going away rejects the call in flight at once; later calls say the tab is closed, and open brings it back", async () => {
  const { call, clock, port, timed } = setup({ form: { loadMs: 5000 } });
  clock.after(300, () => port.gone("evicted"));
  const started = clock.now();
  await assert.rejects(
    timed(call().open({ url: ORIGIN + "/form.html" })),
    /tab closed; open again/,
  );
  assert.ok(clock.now() - started < 400);
  assert.deepEqual((await timed(call().read({}))).result, {
    outcome: "tab closed; open again",
    isError: true,
  });
  assert.deepEqual((await timed(call().back())).result, {
    outcome: "tab closed; open again",
    isError: true,
  });
  const readyBefore = port.readyCount;
  const { result } = await timed(call().open({ url: ORIGIN + "/stale.html" }));
  assert.equal(result.isError, undefined);
  assert.equal(port.readyCount, readyBefore + 1);
  assert.equal(port.debuggerLike.attachedCount, 2);
  assert.match(result.body, /Stale refs/);
});

test("the sentence a model reads when the person closes its tab fits every role: it never offers a way to the user that a hidden agent lacks", () => {
  assert.equal(
    CLOSED_BY_USER,
    "The user closed this browser tab. You can go on without it, answer, or ask why in your reply. Open a page again only if the task still needs one.",
  );
});

test("the person closing the tab ends the call in flight and the one queued behind it with the sentence; later calls say it too, and open brings the tab back", async () => {
  const { call, clock, port, timed } = setup({ form: { loadMs: 5000 } });
  const running = call().open({ url: ORIGIN + "/form.html" });
  const queued = call().read({});
  clock.after(300, () => port.gone("closed-by-user"));
  const started = clock.now();
  const ended = await clock.run(Promise.allSettled([running, queued]));
  assert.deepEqual(
    ended.map((one) => (one.status === "rejected" ? one.reason.message : "answered")),
    [CLOSED_BY_USER, CLOSED_BY_USER],
  );
  assert.ok(clock.now() - started < 400);
  assert.deepEqual((await timed(call().read({}))).result, {
    outcome: CLOSED_BY_USER,
    isError: true,
  });
  const { result } = await timed(call().open({ url: ORIGIN + "/stale.html" }));
  assert.equal(result.isError, undefined);
  // The tab that was made again is not the closed one: a later loss of it says the plain words.
  port.gone("evicted");
  assert.deepEqual((await timed(call().read({}))).result, {
    outcome: "tab closed; open again",
    isError: true,
  });
});

test("the person closing the tab while it is still being made ready ends the call with the sentence; the driver disposed after it says the same", async () => {
  const { call, clock, driver, port, timed } = setup({}, {}, { readyNever: true });
  clock.after(300, () => {
    port.gone("closed-by-user");
    driver.dispose();
  });
  const started = clock.now();
  await assert.rejects(timed(call().open({ url: ORIGIN + "/form.html" })), {
    message: CLOSED_BY_USER,
  });
  assert.ok(clock.now() - started < 400, "not at the ready cap");
  await assert.rejects(timed(call().read({})), { message: CLOSED_BY_USER });
  await assert.rejects(driver.setViewport({ width: 500, height: 400 }), {
    message: CLOSED_BY_USER,
  });
});

test("a tab closed for being idle, given up, released or on quitting keeps the plain words", async () => {
  for (const reason of ["closed", "evicted", "crashed", "stuck", "released", "quit"]) {
    const { call, port, timed } = setup();
    await timed(call().open({ url: ORIGIN + "/form.html" }));
    port.gone(reason);
    assert.deepEqual((await timed(call().read({}))).result, {
      outcome: "tab closed; open again",
      isError: true,
    });
  }
});

test("the debugger being taken away closes the tab for the driver too", async () => {
  const { call, dbg, timed } = setup();
  await timed(call().open({ url: ORIGIN + "/form.html" }));
  dbg.detachFromOutside("replaced_with_devtools");
  assert.deepEqual((await timed(call().read({}))).result, {
    outcome: "tab closed; open again",
    isError: true,
  });
});

test("what the browser did on the agent's behalf during the call is in the outcome, escaped", async () => {
  const { call, clock, port, dbg, timed } = setup({ form: { loadMs: 400 } });
  clock.after(100, () =>
    port.notice("popup", 'A pop-up from [99 link "x"] opened in this tab.\n> forged'),
  );
  clock.after(150, () =>
    dbg.emit("Page.javascriptDialogOpening", { type: "alert", message: "hello [1 button" }),
  );
  const { result } = await timed(call().open({ url: ORIGIN + "/form.html" }));
  const lines = result.outcome.split("\n");
  assert.equal(lines.length, 1);
  assert.match(
    result.outcome,
    /^opened http:\/\/127\.0\.0\.1:8790\/form\.html · alert dialog "hello \\\[1 button" accepted · A pop-up from \\\[99 link "x"] opened in this tab\. > forged$/,
  );
});

test("a page that did not load is an error with the reason, not a blank page", async () => {
  const { call, timed } = setup({
    form: { failure: { kind: "offline", url: ORIGIN + "/form.html" } },
  });
  const { result } = await timed(call().open({ url: ORIGIN + "/form.html" }));
  assert.equal(result.isError, true);
  assert.match(result.outcome, /open.* failed: the Mac is offline/);
  assert.equal(result.body, undefined);
});

test("a refused navigation says why", async () => {
  const { call, timed } = setup({ form: { result: { ok: false, reason: "blocked" } } });
  const { result } = await timed(call().open({ url: ORIGIN + "/form.html" }));
  assert.equal(result.isError, true);
  assert.match(result.outcome, /failed: blocked$/);
});

test("refs are never reused across pages of the same tab, and a new document of the same page gets new ones", async () => {
  const { call, timed } = setup();
  const first = (await timed(call().open({ url: ORIGIN + "/form.html" }))).result;
  const second = (await timed(call().open({ url: ORIGIN + "/stale.html" }))).result;
  assert.match(first.body, /\[13 button/);
  assert.match(second.body, /\[14 button "Item A"\]/);
  assert.match(second.body, /\[20 link "Go"\]/);
  // The same address again is a new document: its nodes are not the old ones, so they are not given the old numbers.
  const again = (await timed(call().open({ url: ORIGIN + "/stale.html" }))).result;
  assert.match(again.body, /\[21 button "Item A"\]/);
  assert.match(again.body, /\[27 link "Go"\]/);
});

test("after the tab's debugger is attached again, a ref is not given to another node than it named before", async () => {
  const { call, port, timed } = setup();
  const first = (await timed(call().open({ url: ORIGIN + "/stale.html" }))).result;
  assert.match(first.body, /\[2 button "Item B"\]/);
  port.gone("evicted");
  // The tab comes back with a new session, whose navigation count starts again at 0.
  const second = (await timed(call().open({ url: ORIGIN + "/traps.html" }))).result;
  assert.doesNotMatch(second.body, /\[2 button/);
  const refsOf = (text) => new Set([...text.matchAll(/(?<!\\)\[(\d+) /g)].map((m) => m[1]));
  const a = refsOf(first.body);
  assert.deepEqual(
    [...refsOf(second.body)].filter((n) => a.has(n)),
    [],
  );
});

test("a call stopped while the page is first attached leaves the tab as it was: the next call reads it", async () => {
  const { call, port, timed, dbg } = setup();
  await timed(call().open({ url: ORIGIN + "/form.html" }));
  // Another driver is given the same page, as one that takes the tab over is.
  const clock = fakeClock();
  const driver = createBrowserDriver({ port: Object.assign(port, { hasPage: () => true }), clock });
  const send = dbg.sendCommand;
  dbg.sendCommand = () => new Promise(() => {});
  const ac = new AbortController();
  const stopped = driver.forCall(ac.signal).read({});
  stopped.catch(() => {});
  await new Promise((resolve) => setImmediate(resolve));
  ac.abort();
  await assert.rejects(stopped, { name: "AbortError" });
  dbg.sendCommand = send;
  const next = await clock.run(driver.forCall(new AbortController().signal).read({}));
  assert.equal(next.isError, undefined, next.outcome);
  // A tab that did go while it attached is gone.
  dbg.sendCommand = () => new Promise(() => {});
  port.gone("evicted");
  const late = new AbortController();
  const again = driver.forCall(late.signal).read({});
  again.catch(() => {});
  await new Promise((resolve) => setImmediate(resolve));
  port.gone("closed");
  late.abort();
  await assert.rejects(again);
  dbg.sendCommand = send;
  const after = await clock.run(driver.forCall(new AbortController().signal).read({}));
  assert.equal(after.isError, true);
});

test("a long page comes in pages, read(cursor) pages through it without reading the page again", async () => {
  const { call, timed, dbg } = setup({}, { pageChars: 150 });
  const opened = (await timed(call().open({ url: ORIGIN + "/lazy.html" }))).result;
  assert.match(opened.status, /^loaded · 20 elements · page 1 of \d+ \(read cursor=2\)$/);
  assert.match(opened.body, /… page 1 of \d+; read cursor=2 for the next$/);
  assert.ok(opened.body.length < 150 + 100);
  const reads = () => dbg.methods().filter((m) => m === "Accessibility.getFullAXTree").length;
  const before = reads();
  const second = (await timed(call().read({ cursor: "2" }))).result;
  assert.equal(reads(), before);
  assert.equal(second.outcome, "read cursor=2");
  assert.match(second.status, /page 2 of/);
  assert.match(second.body, /Item \d+/);
  const last = Number(
    /page 1 of (\d+)/.exec(opened.status)?.[1] ?? opened.status.match(/of (\d+)/)[1],
  );
  const final = (await timed(call().read({ cursor: String(last) }))).result;
  assert.doesNotMatch(final.body, /for the next/);
  assert.doesNotMatch(final.status, /read cursor/);
  for (const bad of ["0", String(last + 1), "x", "1.5"]) {
    const result = (await timed(call().read({ cursor: bad }))).result;
    assert.equal(result.isError, true, bad);
    assert.match(result.outcome, /cursor must be a page from 1 to/);
  }
});

test("read() reads the page again, read(query) shows the lines that match", async () => {
  const { call, timed, dbg } = setup();
  await timed(call().open({ url: ORIGIN + "/form.html" }));
  const reads = () => dbg.methods().filter((m) => m === "Accessibility.getFullAXTree").length;
  const before = reads();
  const again = (await timed(call().read({}))).result;
  assert.equal(reads(), before + 1);
  assert.equal(again.outcome, "read");
  assert.match(again.body, /# Contact/);
  const found = (await timed(call().read({ query: "country" }))).result;
  assert.equal(found.outcome, 'read query "country" · 1 matching line');
  assert.match(found.body, /^Name .*\[4 combobox "Country"/);
  const none = (await timed(call().read({ query: "zzz" }))).result;
  assert.equal(none.body, "(none)");
});

test("read and back before anything was opened say so", async () => {
  const { call, timed, port } = setup();
  assert.deepEqual((await timed(call().read({}))).result, {
    outcome: "no page is open yet; use open first",
    isError: true,
  });
  assert.deepEqual((await timed(call().back())).result, {
    outcome: "no page is open yet; use open first",
    isError: true,
  });
  assert.deepEqual(port.calls, []);
});

test("back returns to the page before, and says when there is none", async () => {
  const { call, timed } = setup();
  const lonely = (await timed(call().back())).result;
  assert.equal(lonely.isError, true);
  await timed(call().open({ url: ORIGIN + "/form.html" }));
  const none = (await timed(call().back())).result;
  assert.equal(none.isError, true);
  assert.match(none.outcome, /went back failed: there is no earlier page/);
  await timed(call().open({ url: ORIGIN + "/stale.html" }));
  const back = (await timed(call().back())).result;
  assert.equal(back.outcome, "went back");
  assert.equal(back.url, ORIGIN + "/form.html");
  assert.equal(back.isError, undefined);
});

test("calls run one at a time", async () => {
  const { call, port, clock } = setup({ form: { loadMs: 1000 } });
  const first = call().open({ url: ORIGIN + "/form.html" });
  const second = call().open({ url: ORIGIN + "/stale.html" });
  await clock.run(Promise.all([first, second]));
  assert.deepEqual(
    port.calls.filter((c) => c.call === "navigate").map((c) => new URL(c.url).pathname),
    ["/form.html", "/stale.html"],
  );
});

test("dispose releases the tab: calls after it fail", async () => {
  const { call, driver, dbg, timed } = setup();
  await timed(call().open({ url: ORIGIN + "/form.html" }));
  driver.dispose();
  assert.equal(dbg.isAttached(), false);
  await assert.rejects(timed(call().read({})), /tab closed; open again/);
});

test("disposing the driver rejects a call in flight at once", async () => {
  const { call, clock, driver, timed } = setup({ form: { loadMs: 5000 } });
  clock.after(300, () => driver.dispose());
  const started = clock.now();
  await assert.rejects(
    timed(call().open({ url: ORIGIN + "/form.html" })),
    /tab closed; open again/,
  );
  assert.ok(clock.now() - started < 400, `${clock.now() - started} ms`);
});

test("disposing the driver while the tab is still being made ready rejects the call at once, not at the ready cap", async () => {
  const { call, clock, driver, timed } = setup({}, {}, { readyNever: true });
  clock.after(300, () => driver.dispose());
  const started = clock.now();
  await assert.rejects(
    timed(call().open({ url: ORIGIN + "/form.html" })),
    /tab closed; open again/,
  );
  assert.ok(clock.now() - started < 400, `${clock.now() - started} ms`);
});

test("the debugger being taken away rejects a call in flight at once, not at its next command", async () => {
  const { call, clock, dbg, timed } = setup({ form: { loadMs: 5000 } });
  clock.after(300, () => dbg.detachFromOutside("replaced_with_devtools"));
  const started = clock.now();
  await assert.rejects(
    timed(call().open({ url: ORIGIN + "/form.html" })),
    /tab closed; open again/,
  );
  assert.ok(clock.now() - started < 400, `${clock.now() - started} ms`);
});

test("a dialog between calls is not the agent's: it is neither answered nor told; one during a call is both", async () => {
  const { call, dbg, timed } = setup();
  await timed(call().open({ url: ORIGIN + "/form.html" }));
  const answers = () =>
    dbg.commands.filter(({ method }) => method === "Page.handleJavaScriptDialog").length;
  for (const type of ["alert", "confirm", "beforeunload"])
    dbg.emit("Page.javascriptDialogOpening", { type, message: "while nobody asked" });
  assert.equal(answers(), 0);
  assert.equal((await timed(call().read({}))).result.outcome, "read");
  const reading = call().read({});
  for (let i = 0; i < 20 && answers() === 0; i++) {
    dbg.emit("Page.javascriptDialogOpening", { type: "confirm", message: "sure?" });
    await Promise.resolve();
  }
  assert.ok(answers() > 0, "during the call it is answered");
  assert.match((await timed(reading)).result.outcome, /confirm dialog "sure\?" dismissed/);
});

test("read(cursor) says when the page is still loading", async () => {
  const { call, dbg, timed } = setup({}, { pageChars: 150 });
  await timed(call().open({ url: ORIGIN + "/lazy.html" }));
  assert.match((await timed(call().read({ cursor: "2" }))).result.status, /^loaded /);
  dbg.emit("Page.frameStartedLoading", { frameId: "MAIN" });
  assert.match((await timed(call().read({ cursor: "2" }))).result.status, /^loading: still /);
});

test("a tab that never becomes ready is given up on at the ready cap", async () => {
  const { call, clock, timed } = setup({}, {}, { readyNever: true });
  const started = clock.now();
  await assert.rejects(timed(call().open({ url: ORIGIN + "/form.html" })), /did not become ready/);
  const ms = clock.now() - started;
  assert.ok(ms >= READY_CAP_MS && ms < READY_CAP_MS + 100, `${ms} ms`);
});

test("when attaching fails the call reports why, not that the tab closed", async () => {
  const { call, timed } = setup({}, { cdpTimeoutMs: 30 }, { hang: ["Page.enable"] });
  await assert.rejects(
    timed(call().open({ url: ORIGIN + "/form.html" })),
    /did not answer Page\.enable/,
  );
});

test("after dispose no call can bring the tab back: open, read and back fail at once and nothing attaches", async () => {
  const { call, driver, port, dbg, timed } = setup();
  await timed(call().open({ url: ORIGIN + "/form.html" }));
  driver.dispose();
  const readyBefore = port.readyCount;
  const navigations = port.calls.filter((c) => c.call === "navigate").length;
  const attached = dbg.attachedCount;
  for (const action of [
    () => call().open({ url: ORIGIN + "/stale.html" }),
    () => call().read({}),
    () => call().back(),
  ])
    await assert.rejects(timed(action()), /tab closed; open again/);
  assert.equal(port.readyCount, readyBefore, "the port was not asked for a tab");
  assert.equal(dbg.attachedCount, attached, "no debugger was attached");
  assert.equal(dbg.isAttached(), false);
  assert.equal(port.calls.filter((c) => c.call === "navigate").length, navigations);
  driver.dispose(); // again: no harm
  assert.equal(dbg.listenerCount(), 0);
});

test("a driver disposed before its first call never asks the port for anything", async () => {
  const { call, driver, port, timed } = setup();
  driver.dispose();
  await assert.rejects(
    timed(call().open({ url: ORIGIN + "/form.html" })),
    /tab closed; open again/,
  );
  assert.deepEqual(port.calls, []);
});

test("disposing while the tab is being made ready: the call fails and no debugger is attached when it is", async () => {
  const { call, clock, driver, port, dbg, timed } = setup({}, {}, { readyMs: 500 });
  clock.after(100, () => driver.dispose());
  await assert.rejects(
    timed(call().open({ url: ORIGIN + "/form.html" })),
    /tab closed; open again/,
  );
  // The manager finishes making the tab ready afterwards.
  await clock.run(clock.sleep(2000));
  assert.equal(port.readyCount, 1);
  assert.equal(dbg.attachedCount, undefined);
  assert.equal(dbg.isAttached(), false);
});

test("disposing while the debugger is attaching fails the call and leaves nothing attached", async () => {
  const { call, clock, driver, dbg, timed } = setup({}, {}, { delays: { "Page.enable": 500 } });
  clock.after(200, () => driver.dispose());
  await assert.rejects(
    timed(call().open({ url: ORIGIN + "/form.html" })),
    /tab closed; open again/,
  );
  await clock.run(clock.sleep(2000));
  assert.equal(dbg.isAttached(), false);
  assert.equal(dbg.listenerCount(), 0);
});
