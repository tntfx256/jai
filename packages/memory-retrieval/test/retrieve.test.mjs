import assert from "node:assert/strict";
import test from "node:test";
import { rankEvidence, retrieve } from "../src/index.ts";

const hit = (excerpt, attribution = "fixture") => ({ excerpt, attribution });
const batch = (...hits) => ({ hits, truncated: false });
const source = (...hits) => ({ search: async () => batch(...hits) });
const signal = () => new AbortController().signal;

test("a parallel batch is capped and ranked by relevance, not result counts or completion order", async () => {
  const slow = Promise.withResolvers();
  const started = [];
  const out = retrieve({
    query: "release deadline",
    signal: signal(),
    sources: [
      {
        async search(args) {
          started.push(args);
          return slow.promise;
        },
      },
      {
        async search(args) {
          started.push(args);
          return batch(hit("Release deadline is Friday", "todo"));
        },
      },
      {
        async search(args) {
          started.push(args);
          return batch(hit("Release"));
        },
      },
      {
        async search() {
          assert.fail("fourth source ran");
        },
      },
    ],
  });
  assert.equal(started.length, 3);
  assert.ok(started.every((args) => args.query === "release deadline" && args.limit === 6));
  slow.resolve(batch(...Array.from({ length: 6 }, () => hit("release release release", "chat"))));
  const result = await out;
  assert.equal(result.status, "partial");
  assert.equal(result.skipped, 1);
  assert.deepEqual(
    result.hits.map((h) => h.attribution),
    ["todo", "chat", "fixture"],
  );
});

test("deadline retains completed sibling evidence, cancels pending sources and ignores a late hit", async () => {
  const late = Promise.withResolvers();
  let expire;
  let sourceSignal;
  let cleared = false;
  const result = retrieve({
    query: "release",
    signal: signal(),
    sources: [
      {
        async search({ signal }) {
          sourceSignal = signal;
          return late.promise;
        },
      },
      source(hit("release decision")),
      {
        async search() {
          throw Error("private provider error");
        },
      },
    ],
    schedule(callback) {
      expire = callback;
      return () => {
        cleared = true;
      };
    },
  });
  await Promise.resolve();
  expire();
  const evidence = await result;
  late.resolve(batch(hit("private late reply")));
  assert.equal(evidence.status, "partial");
  assert.deepEqual(evidence.hits, [hit("release decision")]);
  assert.equal(sourceSignal.aborted, true);
  assert.equal(cleared, true);
});

test("cancellation discards even completed sibling evidence", async () => {
  const controller = new AbortController();
  const slow = Promise.withResolvers();
  const result = retrieve({
    query: "release",
    signal: controller.signal,
    sources: [source(hit("release")), { search: () => slow.promise }],
  });
  await Promise.resolve();
  controller.abort();
  assert.deepEqual((await result).hits, []);
  assert.equal((await result).status, "cancelled");
  slow.resolve(batch());
});

test("empty, unavailable, and invalid queries are distinct", async () => {
  assert.equal(
    (await retrieve({ query: "missing", signal: signal(), sources: [source()] })).status,
    "ok",
  );
  assert.equal(
    (
      await retrieve({
        query: "missing",
        signal: signal(),
        sources: [{ search: async () => null }],
      })
    ).status,
    "unavailable",
  );
  for (const query of ["  ", "🌱".repeat(513)]) {
    const result = await retrieve({
      query,
      signal: signal(),
      sources: [
        {
          async search() {
            assert.fail("invalid query dispatched");
          },
        },
      ],
    });
    assert.equal(result.status, "invalid_query");
  }
});

test("one UTF-8 budget includes metadata; oversized hits don't hide a later hit that fits", () => {
  const result = rankEvidence("تصمیم", [batch(hit("تصمیم 😀".repeat(1000)), hit("تصمیم جمعه"))]);
  assert.equal(result.truncated, true);
  assert.deepEqual(result.hits, [hit("تصمیم جمعه")]);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 4096);
});

test("one hop only: missing, duplicate and cross-source IDs are not graph evidence", () => {
  const first = [
    { ...hit("launch decision"), id: "seed", links: ["missing", "ambiguous", "neighbor", "other"] },
    { ...hit("noise 1"), id: "ambiguous" },
    { ...hit("noise 2"), id: "ambiguous" },
    { ...hit("source evidence"), id: "neighbor", links: ["far"] },
    { ...hit("noise 3"), id: "far" },
  ];
  const result = rankEvidence(
    "launch",
    [batch(...first), batch({ ...hit("noise 4"), id: "other" })],
    { graph: true },
  );
  assert.deepEqual(result.hits.slice(0, 2), [hit("launch decision"), hit("source evidence")]);
  assert.deepEqual(
    result.hits.slice(2).map((h) => h.excerpt),
    ["noise 4", "noise 1", "noise 2", "noise 3"],
  );
});

test("stalled discovery shares the deadline and cannot dispatch after abort or expiry", async () => {
  for (const cancel of [true, false]) {
    const controller = new AbortController();
    const discovery = Promise.withResolvers();
    let expire;
    let dispatches = 0;
    const pending = retrieve({
      query: "release",
      signal: controller.signal,
      sources: () => discovery.promise,
      schedule(callback) {
        expire = callback;
        return () => {};
      },
    });
    if (cancel) controller.abort();
    else expire();
    assert.equal((await pending).status, cancel ? "cancelled" : "unavailable");
    discovery.resolve([
      {
        async search() {
          dispatches++;
          return batch();
        },
      },
    ]);
    await Promise.resolve();
    assert.equal(dispatches, 0);
  }
});

test("late discovery rejection is handled after deadline and cancellation", async () => {
  for (const cancel of [true, false]) {
    const controller = new AbortController();
    const discovery = Promise.withResolvers();
    let expire;
    const result = retrieve({
      query: "release",
      signal: controller.signal,
      sources: () => discovery.promise,
      schedule(callback) {
        expire = callback;
        return () => {};
      },
    });
    if (cancel) controller.abort();
    else expire();
    assert.equal((await result).status, cancel ? "cancelled" : "unavailable");
    discovery.reject(new Error("late discovery failure"));
    await new Promise((resolve) => setImmediate(resolve));
  }
});

test("successful discovery with no sources is distinct from a source failure", async () => {
  assert.equal(
    (await retrieve({ query: "release", signal: signal(), sources: [] })).status,
    "no_sources",
  );
});

test("common words cannot outrank the key term; links break ties between relevant hits", () => {
  const seed = { ...hit("release deadline"), id: "seed", links: ["target"] };
  const noise = hit("the is in with an");
  const distractor = hit("release rehearsal");
  const target = { ...hit("release details"), id: "target" };
  const result = rankEvidence(
    "the release deadline is in",
    [batch(noise, seed, distractor, target)],
    { graph: true },
  );
  assert.deepEqual(
    result.hits.map((item) => item.excerpt),
    [seed.excerpt, target.excerpt, distractor.excerpt, noise.excerpt],
  );
});

test("UTF-8 and UTF-16 limits apply independently", () => {
  const item = hit("تصمیم".repeat(22));
  const result = rankEvidence("تصمیم", [batch(item)], { byteLimit: 4096, charLimit: 275 });
  const serialized = JSON.stringify(result);
  assert.deepEqual(result.hits, [item]);
  assert.ok(serialized.length <= 275);
  assert.ok(Buffer.byteLength(serialized) > 275);
});

test("the character cap rejects budgets that cannot hold even an empty reply", async () => {
  for (const charLimit of [20, NaN, Infinity, 128.5]) {
    assert.throws(() => rankEvidence("release", [], { charLimit }), RangeError);
    await assert.rejects(
      retrieve({ query: "release", signal: signal(), sources: [], charLimit }),
      RangeError,
    );
  }
  const result = await retrieve({
    query: "release",
    signal: signal(),
    sources: [],
    charLimit: 128,
  });
  assert.equal(result.status, "no_sources");
  assert.ok(JSON.stringify(result).length <= 128);
});
