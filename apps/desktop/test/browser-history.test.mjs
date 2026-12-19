import test from "node:test";
import assert from "node:assert/strict";
import { createBrowserHistory } from "../src/browser-history.ts";

// The address list's file and memory: browser-history.json in the user-data folder, over a fake file system that records every call. No
// real file is touched. What may be kept of a page is in browser-history-url.test.mjs, how it is matched in browser-history-match.test.mjs.

const FILE = "/data/browser-history.json";
const PART = "persist:jai-browser";
const OTHER = "persist:jai-browser-dev";
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 30, 12);

/** A file system in memory: files by path, every call recorded, and ways to make a call fail or never answer. */
function fakeFs(files = {}, options = {}) {
  const state = { files: { ...files }, calls: [], hold: null, failRead: false };
  let failedOnce = false;
  const fail = (kind) => {
    if (options.failOn === kind)
      throw Object.assign(new Error("SENTINEL_MESSAGE"), { code: options.code ?? "EACCES" });
    // A read that fails (always, until a test sets `state.failRead` back, or once with `failReadOnce`).
    if (kind === "readFile" && (state.failRead || (options.failReadOnce && !failedOnce))) {
      failedOnce = true;
      throw Object.assign(new Error("SENTINEL_MESSAGE"), { code: "EMFILE" });
    }
  };
  const fs = {
    async readFile(file) {
      state.calls.push(["readFile", file]);
      fail("readFile");
      if (state.hold) await state.hold;
      if (!(file in state.files)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return state.files[file];
    },
    async writeFile(file, data, opts) {
      state.calls.push(["writeFile", file, opts]);
      fail("writeFile");
      if (file in state.files) throw Object.assign(new Error("exists"), { code: "EEXIST" });
      state.files[file] = data;
    },
    async rename(from, to) {
      state.calls.push(["rename", from, to]);
      fail("rename");
      state.files[to] = state.files[from];
      delete state.files[from];
    },
    async rm(file) {
      state.calls.push(["rm", file]);
      delete state.files[file];
    },
  };
  return {
    fs,
    state,
    writes: () => state.calls.filter(([name]) => name === "writeFile").length,
    written: () => JSON.parse(state.files[FILE]),
  };
}

/** Timers the test moves: `advance(ms)` runs what is due. */
function fakeTimers() {
  let at = 0;
  const waiting = new Map();
  let n = 0;
  return {
    set(callback, ms) {
      const id = ++n;
      waiting.set(id, { due: at + ms, callback });
      return id;
    },
    clear(id) {
      waiting.delete(id);
    },
    pending: () => waiting.size,
    async advance(ms) {
      // What is already on its way (the file's first read, a write) is done first: time moves only when the code is waiting for it.
      for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
      at += ms;
      for (const [id, timer] of waiting) {
        if (timer.due > at) continue;
        waiting.delete(id);
        timer.callback();
      }
      for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

function make(files, options = {}, depsOptions = {}) {
  const store = fakeFs(files, options);
  const timers = fakeTimers();
  const errors = [];
  let n = 0;
  let clock = NOW;
  const history = createBrowserHistory({
    fs: store.fs,
    file: FILE,
    partition: PART,
    timers,
    now: () => clock,
    onError: (code) => errors.push(code),
    newId: () => `id${++n}`,
    ...depsOptions,
  });
  return {
    history,
    timers,
    errors,
    ...store,
    at: (time) => void (clock = time),
    urls: async (query = "e") => (await history.search(query)).map((hit) => hit.url),
  };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

test("a visit is kept in memory at once and in the file 2 seconds after the change, once, through a temporary file and a rename", async () => {
  const { history, timers, state, written, writes } = make();
  history.visit("https://ferries.example/fares", "Ferry fares");
  await settle();
  assert.equal(writes(), 0, "nothing is written for a visit that has only just happened");
  assert.deepEqual(
    (await history.search("fares")).map((hit) => hit.url),
    ["https://ferries.example/fares"],
  );
  await timers.advance(1_999);
  assert.equal(writes(), 0);
  await timers.advance(1);
  assert.equal(writes(), 1);
  const write = state.calls.find(([name]) => name === "writeFile");
  assert.equal(write[1], `${FILE}.id1.tmp`);
  assert.deepEqual(write[2], { mode: 0o600, flag: "wx" });
  assert.deepEqual(state.calls.find(([name]) => name === "rename").slice(1), [
    `${FILE}.id1.tmp`,
    FILE,
  ]);
  assert.deepEqual(written(), {
    version: 1,
    partitions: {
      [PART]: { "https://ferries.example/fares": { t: "Ferry fares", v: 1, l: NOW } },
    },
  });
});

test("the 2 seconds are counted from the first change and not moved by the next: a busy tab does not keep the file from being written", async () => {
  const { history, timers, writes, written } = make();
  history.visit("https://a.example/1");
  await timers.advance(1_000);
  history.visit("https://a.example/2");
  await timers.advance(900);
  history.visit("https://a.example/3");
  await timers.advance(99);
  assert.equal(writes(), 0);
  await timers.advance(1);
  assert.equal(writes(), 1);
  assert.equal(Object.keys(written().partitions[PART]).length, 3);
  // A change after that starts the next 2 seconds.
  history.visit("https://a.example/4");
  await timers.advance(1_999);
  assert.equal(writes(), 1);
  await timers.advance(1);
  assert.equal(writes(), 2);
});

test("a page is one entry: another visit counts, takes the newest title and moves it to the front; one with no title keeps the title it had", async () => {
  const { history, at, urls } = make();
  history.visit("https://a.example/x", "First");
  history.visit("https://b.example/x", "Other");
  at(NOW + 5 * DAY);
  history.visit("https://a.example/x", "");
  assert.deepEqual(
    await urls("x"),
    ["https://a.example/x", "https://b.example/x"].sort(),
    "same text: the later visit first",
  );
  const [top] = await history.search("a.example");
  assert.equal(top.title, "First");
  history.visit("https://a.example/x", "Second");
  assert.equal((await history.search("a.example"))[0].title, "Second");
});

test("a title that is only the address is not a title, in the way Chromium writes one for a page that has none", async () => {
  const { history } = make();
  history.visit("https://a.example/x", "https://a.example/x");
  assert.equal((await history.search("a.example"))[0].title, "");
  history.visit("https://www.b.example/y/", "b.example/y");
  history.retitle("https://www.b.example/y/", "www.b.example/y/");
  assert.equal((await history.search("b.example"))[0].title, "");
  history.visit("https://c.example/z", "Z");
  history.retitle("https://c.example/z", "c.example/z");
  assert.equal(
    (await history.search("c.example"))[0].title,
    "Z",
    "a title that is lost to the address does not take the one it had",
  );
});

test("a title that arrives later is added to the page that is kept, and to no other", async () => {
  const { history, timers, written } = make();
  history.visit("https://a.example/x");
  history.retitle("https://a.example/x", "Late title");
  history.retitle("https://never.example/", "Not kept");
  assert.equal((await history.search("late"))[0].url, "https://a.example/x");
  assert.deepEqual(await history.search("never"), []);
  await timers.advance(2_000);
  assert.deepEqual(Object.keys(written().partitions[PART]), ["https://a.example/x"]);
});

test("nothing is kept that is not an http or https page, and nothing secret reaches the file", async () => {
  const { history, timers, state } = make();
  for (const url of [
    "about:blank",
    "file:///etc/hosts",
    "data:text/html,x",
    "javascript:1",
    "",
    undefined,
    7,
  ])
    history.visit(url, "x");
  history.visit(
    "https://me:SENTINEL_PASSWORD@a.example/cb?code=SENTINEL_CODE&x=1#SENTINEL_FRAGMENT",
    "Sign in",
  );
  history.visit("https://b.example/p?v=" + "SENTINEL_VALUE_".repeat(4), "SENTINEL_TITLE_IS_KEPT");
  await timers.advance(2_000);
  const text = state.files[FILE];
  assert.deepEqual(Object.keys(JSON.parse(text).partitions[PART]), [
    "https://a.example/cb",
    "https://b.example/p",
  ]);
  assert.doesNotMatch(text, /SENTINEL_(PASSWORD|CODE|FRAGMENT|VALUE)/);
  assert.match(text, /SENTINEL_TITLE_IS_KEPT/, "a title is the page's own words");
});

test("2,000 entries at most: the one visited longest ago goes", async () => {
  const { history, at, urls, timers, written } = make();
  for (let i = 0; i < 2001; i++) {
    at(NOW + i * 1_000);
    history.visit(`https://s${i}.example/`, "");
  }
  await timers.advance(2_000);
  const kept = Object.keys(written().partitions[PART]);
  assert.equal(kept.length, 2000);
  assert.ok(!kept.includes("https://s0.example/"));
  assert.ok(kept.includes("https://s1.example/") && kept.includes("https://s2000.example/"));
  // A page seen again is not the oldest any more.
  history.visit("https://s1.example/");
  history.visit("https://new.example/");
  assert.ok(!(await urls("s2.example")).includes("https://s2.example/"));
  assert.ok((await urls("s1.example")).includes("https://s1.example/"));
});

test("what the file holds is read once, before any visit is added to it; a visit that comes before the read is over is not lost", async () => {
  const old = {
    version: 1,
    partitions: {
      [PART]: { "https://old.example/": { t: "Old", v: 4, l: NOW - 3 * DAY } },
      [OTHER]: { "https://dev.example/": { t: "Dev", v: 1, l: NOW } },
    },
  };
  const { history, state, timers, written } = make({ [FILE]: JSON.stringify(old) });
  let release;
  state.hold = new Promise((resolve) => (release = resolve));
  history.visit("https://new.example/", "New");
  history.visit("https://old.example/", "");
  release();
  const found = await history.search("example");
  assert.deepEqual(found.map((hit) => hit.url).sort(), [
    "https://new.example/",
    "https://old.example/",
  ]);
  assert.equal(state.calls.filter(([name]) => name === "readFile").length, 1, "read once");
  await timers.advance(2_000);
  const body = written();
  assert.equal(
    body.partitions[PART]["https://old.example/"].v,
    5,
    "the visit counted on the entry the file had",
  );
  assert.equal(body.partitions[PART]["https://old.example/"].t, "Old");
  assert.deepEqual(
    body.partitions[OTHER],
    old.partitions[OTHER],
    "another partition's entries are as they were",
  );
});

test("a file with a bad entry keeps the good ones; a secret in a key is cleaned, and the most recent 2,000 stay", async () => {
  const entries = {
    "https://good.example/": { t: "Good", v: 2, l: NOW },
    "https://leak.example/p?token=SENTINEL_TOKEN": { t: "Leak", v: 1, l: NOW - 1 },
    "file:///etc/passwd": { t: "No", v: 1, l: NOW },
    "https://nov.example/": { t: "No visits", l: NOW },
    "https://noint.example/": { t: 5, v: 1.5, l: "now" },
    "https://huge.example/": { t: "x".repeat(900), v: 99999999999, l: NOW },
    "https://array.example/": [],
  };
  const { history, timers, state } = make({
    [FILE]: JSON.stringify({ version: 1, partitions: { [PART]: entries } }),
  });
  const rows = await history.search("example");
  const urls = rows.map((row) => row.url).sort();
  assert.deepEqual(urls, [
    "https://good.example/",
    "https://huge.example/",
    "https://leak.example/p",
  ]);
  assert.ok(rows.every((row) => row.title.length <= 200));
  history.visit("https://another.example/");
  await timers.advance(2_000);
  assert.doesNotMatch(state.files[FILE], /SENTINEL_TOKEN|file:/);
  // More than the cap in the file: the newest are the ones that stay.
  const many = Object.fromEntries(
    Array.from({ length: 2300 }, (_, i) => [
      `https://m${i}.example/`,
      { t: "", v: 1, l: NOW - 5_000_000 + i },
    ]),
  );
  const big = make({ [FILE]: JSON.stringify({ version: 1, partitions: { [PART]: many } }) });
  big.history.visit("https://last.example/");
  await big.timers.advance(2_000);
  const kept = Object.keys(big.written().partitions[PART]);
  assert.equal(kept.length, 2000);
  assert.ok(kept.includes("https://m2299.example/") && !kept.includes("https://m0.example/"));
});

test("a corrupt file is empty: said once as a code, never a crash, never in the way, and the next write replaces it", async () => {
  for (const [files, code] of [
    [{ [FILE]: "{ not json SENTINEL_BODY" }, "corrupt"],
    [{ [FILE]: "[]" }, "corrupt"],
  ]) {
    const { history, errors, timers, written } = make(files);
    assert.deepEqual(await history.search("e"), []);
    history.visit("https://a.example/", "A");
    assert.equal((await history.search("a.example")).length, 1, code);
    await history.search("a.example");
    assert.deepEqual(errors, [code], "told once");
    assert.doesNotMatch(JSON.stringify(errors), /SENTINEL/);
    await timers.advance(2_000);
    assert.deepEqual(
      Object.keys(written().partitions[PART]),
      ["https://a.example/"],
      "the next write puts the file right",
    );
  }
});

test("a page does not wait for the file: a visit returns at once while the read has not answered, and one that throws does not reach the caller", async () => {
  const { history, state } = make();
  state.hold = new Promise(() => {});
  assert.equal(history.visit("https://a.example/", "A"), undefined);
  assert.equal(history.retitle("https://a.example/", "B"), undefined);
  assert.equal(
    history.visit(
      {
        toString() {
          throw new Error("x");
        },
      },
      "A",
    ),
    undefined,
  );
});

test("a write that fails is told as a code, keeps the change, and is tried again when the app quits", async () => {
  const bad = make({}, { failOn: "writeFile", code: "ENOSPC" });
  bad.history.visit("https://a.example/", "A");
  await bad.timers.advance(2_000);
  assert.deepEqual(bad.errors, ["ENOSPC"]);
  assert.ok(
    bad.state.calls.some(([name]) => name === "rm"),
    "the temporary file is not left behind",
  );
  await bad.history.flush();
  assert.equal(bad.writes(), 2, "tried again at quit");
  assert.deepEqual(bad.errors, ["ENOSPC"], "the same fault is not told twice");
  assert.equal(
    (await bad.history.search("a.example")).length,
    1,
    "and the page is still in memory",
  );
});

test("flush writes what waits now, and nothing when nothing waits", async () => {
  const { history, timers, writes, written } = make();
  await history.flush();
  assert.equal(writes(), 0);
  history.visit("https://a.example/", "A");
  await history.flush();
  assert.equal(writes(), 1);
  assert.equal(timers.pending(), 0, "the timer that was waiting is gone");
  assert.equal(Object.keys(written().partitions[PART]).length, 1);
  await history.flush();
  assert.equal(writes(), 1);
});

test("a row is removed by its address, and only that one", async () => {
  const { history, timers, written } = make();
  history.visit("https://a.example/1", "One");
  history.visit("https://a.example/2", "Two");
  assert.equal(await history.remove("https://a.example/1"), true);
  assert.equal(await history.remove("https://a.example/1"), false);
  assert.equal(await history.remove("https://nobody.example/"), false);
  assert.deepEqual(
    (await history.search("a.example")).map((hit) => hit.url),
    ["https://a.example/2"],
  );
  await timers.advance(2_000);
  assert.deepEqual(Object.keys(written().partitions[PART]), ["https://a.example/2"]);
});

test("an error is a code and never the text of the file, a message or an address", async () => {
  const { errors, history } = make({
    [FILE]: "SENTINEL_BODY https://secret.example/?token=SENTINEL",
  });
  await history.search("x");
  assert.deepEqual(errors, ["corrupt"]);
});

/* ---------- A file that could not be read is not an empty file ---------- */

const many = (count, partition = PART) => {
  const entries = {};
  for (let i = 0; i < count; i++)
    entries[`https://s${i}.example/`] = { t: `T${i}`, v: 3, l: NOW - i * 1000 };
  return { version: 1, partitions: { [partition]: entries, [OTHER]: entries } };
};
const kept = (written) => Object.keys(written().partitions[PART]).length;

test("a read that fails once does not wipe the file: the write waits for a read that works, and keeps what the file held and the other partition's", async () => {
  const { history, written, writes, errors } = make(
    { [FILE]: JSON.stringify(many(500)) },
    { failReadOnce: true },
  );
  history.visit("https://new.example/", "New");
  await history.flush();
  assert.equal(writes(), 1);
  assert.equal(kept(written), 501, "the 500 the file had, and the page");
  assert.equal(Object.keys(written().partitions[OTHER]).length, 500);
  assert.deepEqual(errors, ["EMFILE"]);
});

test("a file that cannot be read, or is of another version, is never written over: the pages are kept in memory and tried again when the app quits", async () => {
  for (const [label, files, options, code] of [
    ["another version", { [FILE]: JSON.stringify({ ...many(5), version: 2 }) }, {}, "version"],
    ["not allowed", { [FILE]: JSON.stringify(many(5)) }, { failOn: "readFile" }, "EACCES"],
  ]) {
    const { history, state, errors, timers, writes } = make(files, options);
    const before = state.files[FILE];
    history.visit("https://new.example/", "New");
    await timers.advance(2_000);
    await history.flush();
    assert.equal(state.files[FILE], before, `${label}: the file is as it was`);
    assert.equal(writes(), 0, label);
    assert.deepEqual(errors, [code], `${label}: told once`);
    assert.equal(
      (await history.search("new.example")).length,
      1,
      `${label}: and the page is in memory`,
    );
  }
  // The read works the next time: what was kept in memory is written together with what the file had.
  const { history, state, written, writes } = make({ [FILE]: JSON.stringify(many(5)) });
  state.failRead = true;
  history.visit("https://new.example/", "New");
  await history.flush();
  assert.equal(writes(), 0);
  state.failRead = false;
  await history.flush();
  assert.equal(writes(), 1);
  assert.equal(kept(written), 6);
  assert.deepEqual(
    (await history.search("s3.example")).map((hit) => hit.title),
    ["T3"],
    "and it is read back",
  );
});

test("what was forgotten before the file could be read is not brought back by a read that comes later", async () => {
  const { history, state, written } = make({ [FILE]: JSON.stringify(many(10)) });
  state.failRead = true;
  await history.remove("https://s1.example/");
  await history.remove("https://s2.example/");
  state.failRead = false;
  history.visit("https://s1.example/", "Again");
  await history.flush();
  const urls = Object.keys(written().partitions[PART]);
  assert.equal(urls.includes("https://s2.example/"), false, "the page stays forgotten");
  assert.equal(
    urls.includes("https://s1.example/"),
    true,
    "a page visited after it was forgotten is a page",
  );
  assert.equal(written().partitions[PART]["https://s1.example/"].v, 1, "and not the old one");
  assert.equal(urls.length, 9);
});

test("a row is forgotten in the file at once, not 2 seconds on, and the same write is not made twice", async () => {
  const { history, writes, written } = make({ [FILE]: JSON.stringify(many(10)) });
  assert.equal(await history.remove("https://s1.example/"), true);
  assert.equal(writes(), 1);
  assert.equal(kept(written), 9);
  assert.equal(await history.remove("https://s2.example/"), true);
  assert.equal(writes(), 2);
  assert.equal(kept(written), 8);
  assert.equal(await history.remove("https://nobody.example/"), false);
  assert.equal(writes(), 2, "nothing to forget, nothing written");
});

test("a title that changes does not start the 2 seconds: only the first title of a page does", async () => {
  const { history, timers, writes, written } = make();
  history.visit("https://a.example/", "One");
  await timers.advance(2_000);
  assert.equal(writes(), 1);
  history.retitle("https://a.example/", "Two");
  assert.equal(timers.pending(), 0, "a page that changes its title every second writes nothing");
  await timers.advance(10_000);
  assert.equal(writes(), 1);
  // It goes to the file with the next write, which quitting is.
  await history.flush();
  assert.equal(writes(), 2);
  assert.equal(written().partitions[PART]["https://a.example/"].t, "Two");
  // The first title of a page is a change.
  history.visit("https://b.example/", "");
  await timers.advance(2_000);
  assert.equal(writes(), 3);
  history.retitle("https://b.example/", "Late");
  assert.equal(timers.pending(), 1);
  await timers.advance(2_000);
  assert.equal(writes(), 4);
});

test("a page forgotten while the file could not be read is written as forgotten when it can be, though nothing of it was in memory", async () => {
  const { history, state, written, writes } = make({ [FILE]: JSON.stringify(many(10)) });
  state.failRead = true;
  assert.equal(await history.remove("https://s2.example/"), false, "nothing of it is in memory");
  assert.equal(await history.remove("https://s4.example/"), false);
  assert.equal(writes(), 0, "and the file could not be read, so it is not written");
  state.failRead = false;
  // The next write, with nothing else changed, carries it: the quit that follows is enough.
  await history.flush();
  assert.equal(writes(), 1);
  const urls = Object.keys(written().partitions[PART]);
  assert.equal(urls.length, 8);
  assert.equal(urls.includes("https://s2.example/") || urls.includes("https://s4.example/"), false);
  assert.equal(
    Object.keys(written().partitions[OTHER]).length,
    10,
    "another partition is as it was",
  );
});
