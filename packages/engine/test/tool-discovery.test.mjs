import test from "node:test";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { registerCoreTools } from "../src/tools/core-tools.ts";
import { ToolRegistry, toolContracts } from "../src/tools/registry.ts";
import { ToolDiscoveryHost } from "../src/tools/discovery.ts";
import { TurnTools } from "../src/tools/run.ts";
import { federatedMemorySearch } from "../../plugins/memory/src/federated-search.ts";
import { searchEnabled } from "./fixtures/discovery-consumer.ts";

const route = { id: "r", provider: "fake", model: "model" };
const identity = (name, id = name, version = "1") => ({ name, id, version });
const contract = (name, allowedProvides = [], options = {}) => ({
  name,
  description: name,
  inputSchema: { type: "object", properties: {} },
  parse: () => ({}),
  allowedProvides,
  ...options,
});
const legacy = (name, execute = () => ({ content: "ordinary" })) => ({
  id: name,
  version: "1",
  execute,
});
const scope = { account: "approved", workspace: "/approved" };
const secret = "private-evidence-marker";
const query = "private-query-marker";
const denied = (value) => assert.notEqual(value.status, "ok");

function fakeClock() {
  let now = 0;
  const timers = new Map();
  return {
    now: () => now,
    schedule(ms, callback) {
      const id = Symbol();
      timers.set(id, { at: now + ms, callback });
      return () => timers.delete(id);
    },
    advance(ms) {
      now += ms;
      // A timer can schedule another timer; only advance the original set.
      for (const [id, timer] of Array.from(timers)) {
        if (timer.at <= now && timers.delete(id)) timer.callback();
      }
    },
  };
}

function fixture({ consumer = legacy("consumer"), withProvides = true, memorySlot = false } = {}) {
  const origin = new AsyncLocalStorage();
  const clock = fakeClock();
  const audit = [];
  const state = { revision: 1, accessible: true, audit: async () => {}, accessed: [], results: {} };
  const host = new ToolDiscoveryHost({
    origin: {
      current: () => origin.getStore(),
      run: (token, callback) => origin.run(token, callback),
    },
    clock,
    audit: async (event) => {
      audit.push(event);
      await state.audit(event);
    },
  });
  const access = (keys) => (selected) =>
    state.accessible && selected.account === scope.account && selected.workspace === scope.workspace
      ? { revision: String(state.revision), contains: (key) => keys.includes(key) }
      : null;
  const search = (name, keys, reader) => ({
    ...legacy(name),
    ...(withProvides
      ? {
          provides: {
            search: {
              apiVersion: 1,
              access: access(keys),
              async run(input, selected, execution) {
                assert.equal(execution.tools, undefined);
                state.accessed.push({
                  name,
                  account: selected.account,
                  folder: selected.workspace,
                });
                if (state.results[name]) return state.results[name](input, selected, execution);
                return {
                  hits: keys.map((itemKey) => ({
                    itemKey,
                    excerpt: secret,
                    attribution: name,
                    ...(reader ? { reader: { name: reader, itemKey } } : {}),
                  })),
                  hasMore: false,
                };
              },
            },
          },
        }
      : {}),
  });
  const registry = new ToolRegistry([
    memorySlot ? toolContracts.find((item) => item.name === "memory_search") : contract("consumer"),
    contract("other"),
    contract("one", ["search"]),
    contract("two", ["search"]),
    contract("reader", ["read"]),
    contract("restricted", ["search"], { roles: ["agent"] }),
    contract("missing", ["search"], { capability: "planner" }),
    contract("workspace", ["search"], { usesWorkspace: true }),
  ]);
  if (memorySlot) registerCoreTools(registry, (name) => name === "memory_search");
  registry
    .register(memorySlot ? "memory_search" : "consumer", consumer)
    .register("other", legacy("other"))
    .register("one", search("one", ["a"], "reader"))
    .register("two", search("two", ["b"]))
    .register("restricted", search("restricted", ["a"]))
    .register("missing", search("missing", ["a"]))
    .register("workspace", search("workspace", ["a"]))
    .register("reader", {
      ...legacy("reader"),
      ...(withProvides
        ? {
            provides: {
              read: {
                apiVersion: 1,
                access: access(["a", "selected"]),
                run(itemKey, selected, execution) {
                  assert.equal(execution.tools, undefined);
                  state.accessed.push({
                    name: "reader",
                    account: selected.account,
                    folder: selected.workspace,
                  });
                  return { itemKey, text: secret, attribution: "reader", truncated: false };
                },
              },
            },
          }
        : {}),
    });
  const binding = (name) => registry.snapshot().find((b) => b.definition.name === name);
  const permission = (target, operation = "search", owner = "consumer", selected = scope) => ({
    consumer: identity(owner),
    target: identity(target),
    operation,
    scope: selected,
  });
  const grant = (target, operation = "search", owner = "consumer", selected = scope) =>
    host.grant(permission(target, operation, owner, selected), registry.snapshot());
  const revoke = (target, operation = "search", owner = "consumer") =>
    host.revoke(permission(target, operation, owner));
  const begin = (owner = "consumer", signal = new AbortController().signal) =>
    host.begin({
      consumer: binding(owner),
      bindings: registry.snapshot(),
      currentBindings: () => registry.snapshot(),
      context: { chatId: "chat", role: "chat" },
      signal,
      available: (b) => b.roles.includes("chat") && !b.capability,
      execution: async (binding, selected, childSignal) => {
        await state.beforeExecution?.(binding, selected, childSignal);
        return {
          chatId: "chat",
          role: "chat",
          workspaceFolder: selected.workspace,
          turnId: "turn",
          toolCallId: "call",
          signal: childSignal,
        };
      },
    });
  return { host, clock, state, audit, registry, grant, revoke, begin, binding, permission, search };
}

async function discovered(root, operation) {
  const reply = await root.tools.discoverTools(operation);
  assert.equal(reply.status, "ok");
  return reply.tools;
}
const ok = (value) => assert.equal(value.status, "ok", JSON.stringify(value));

test("discovery is per consumer and per operation; a result references only an approved reader", async () => {
  const f = fixture();
  const root = f.begin();
  assert.ok(f.host.settings(identity("consumer"), f.registry.snapshot()).every((d) => !d.enabled));
  await root.run(async () => assert.deepEqual(await discovered(root, "search"), []));
  ok(await f.grant("one"));
  ok(await f.grant("two"));
  ok(await f.grant("reader", "read"));
  const settings = f.host.settings(identity("consumer"), f.registry.snapshot());
  assert.equal(settings.filter((d) => d.enabled).length, 3);
  assert.deepEqual(settings.find((d) => d.name === "reader").scope, scope);
  await root.run(async () => {
    const searches = await discovered(root, "search");
    assert.deepEqual(searches.map((d) => d.name).sort(), ["one", "two"]);
    assert.equal(f.state.accessed.length, 0, "discovery does not query");
    const result = await searchEnabled(root.tools, query);
    assert.equal(result.searches.length, 2);
    assert.equal(result.reads.length, 1);
    assert.equal(result.reads[0].text, secret);
    assert.ok(result.searches.every((r) => r.status === "ok"));
    const searchOnly = result.searches.find((r) => r.hits[0].attribution === "two");
    assert.equal(searchOnly.hits[0].readRef, undefined);
    const ref = result.searches.find((r) => r.hits[0].readRef).hits[0].readRef;
    const [reader] = await discovered(root, "read");
    const selected = root.selectItem(reader.handle, "selected");
    assert.ok(selected);
    ok(await root.tools.read(selected.readerHandle, selected.itemRef));
    denied(await root.tools.read(reader.handle, "forged"));
    denied(await root.tools.read(searches[0].handle, ref.itemRef));
    const other = f.begin("other");
    await other.run(async () => {
      assert.deepEqual(await discovered(other, "search"), []);
      denied(await other.tools.search(searches[0].handle, { query }));
      denied(await root.tools.search(searches[0].handle, { query }));
    });
    other.close();
    await f.revoke("reader", "read");
    denied(await root.tools.read(ref.readerHandle, ref.itemRef));
    const one = await root.tools.search(searches.find((d) => d.name === "one").handle, { query });
    ok(one);
    assert.equal(one.hits[0].readRef, undefined);
  });
  assert.ok(
    f.state.accessed.every(
      (call) => call.account === scope.account && call.folder === scope.workspace,
    ),
  );
  assert.doesNotMatch(JSON.stringify(f.audit), /private-evidence|private-query|\/approved/);
  root.close();
});

test("an approved scope is enforced before the fake operation, even with no matches", async () => {
  const f = fixture();
  ok(await f.grant("one"));
  ok(await f.grant("two", "search", "consumer", { account: "forbidden", workspace: "/forbidden" }));
  f.state.results.one = () => ({ hits: [], hasMore: false });
  const root = f.begin();
  await root.run(async () => {
    const [one] = await discovered(root, "search");
    assert.equal(one.name, "one");
    assert.deepEqual(await root.tools.search(one.handle, { query }), {
      status: "ok",
      hits: [],
      truncated: false,
    });
    assert.deepEqual(f.state.accessed, [{ name: "one", account: "approved", folder: "/approved" }]);
    f.state.results.one = () => ({
      hits: [
        { itemKey: "a", excerpt: secret, attribution: "one" },
        { itemKey: "foreign", excerpt: secret, attribution: "one" },
      ],
      hasMore: false,
    });
    denied(await root.tools.search(one.handle, { query }));
  });
  root.close();
});

test("grant revocation, access revisions and selected provider changes fence pending evidence", async () => {
  const f = fixture();
  ok(await f.grant("one"));
  const root = f.begin();
  await root.run(async () => {
    const [one] = await discovered(root, "search");
    let started = Promise.withResolvers(),
      finish = Promise.withResolvers();
    f.state.results.one = async () => {
      started.resolve();
      await finish.promise;
      return { hits: [{ itemKey: "a", excerpt: secret, attribution: "one" }], hasMore: false };
    };
    let request = root.tools.search(one.handle, { query });
    await started.promise;
    ok(await f.revoke("one"));
    ok(await f.grant("one"));
    finish.resolve();
    denied(await request);
    denied(await root.tools.search(one.handle, { query }));
    // A fresh grant has a distinct discovery handle.
    const [fresh] = await discovered(root, "search");
    assert.notEqual(fresh.handle, one.handle);
    started = Promise.withResolvers();
    finish = Promise.withResolvers();
    request = root.tools.search(fresh.handle, { query });
    await started.promise;
    f.state.accessible = false;
    f.state.revision++;
    f.state.accessible = true;
    f.state.revision++;
    finish.resolve();
    denied(await request);
    const [after] = await discovered(root, "search");
    f.registry.register("one", { ...f.search("replacement", ["a"]), version: "2" });
    f.registry.select({ one: "replacement@2" });
    denied(await root.tools.search(after.handle, { query }));
    assert.deepEqual(await discovered(root, "search"), []);
  });
  root.close();
});

test("a revoked grant cannot dispatch after asynchronous execution preparation", async () => {
  const f = fixture();
  ok(await f.grant("one"));
  const root = f.begin();
  try {
    await root.run(async () => {
      const [one] = await discovered(root, "search");
      const started = Promise.withResolvers(),
        finish = Promise.withResolvers();
      f.state.beforeExecution = async () => {
        started.resolve();
        await finish.promise;
      };
      const request = root.tools.search(one.handle, { query });
      await started.promise;
      ok(await f.revoke("one"));
      // A subsequent grant does not revive the pending call or its handle.
      ok(await f.grant("one"));
      finish.resolve();
      assert.equal((await request).status, "denied");
      assert.deepEqual(f.state.accessed, []);
    });
  } finally {
    root.close();
  }
});

test("a read cannot dispatch after the producing search loses access during execution preparation", async () => {
  const f = fixture();
  ok(await f.grant("one"));
  ok(await f.grant("reader", "read"));
  const root = f.begin();
  try {
    await root.run(async () => {
      const [one] = await discovered(root, "search");
      const found = await root.tools.search(one.handle, { query });
      ok(found);
      const ref = found.hits[0].readRef;
      assert.ok(ref);
      const started = Promise.withResolvers(),
        finish = Promise.withResolvers();
      f.state.beforeExecution = async () => {
        started.resolve();
        await finish.promise;
      };
      const request = root.tools.read(ref.readerHandle, ref.itemRef);
      await started.promise;
      ok(await f.revoke("one"));
      finish.resolve();
      assert.equal((await request).status, "denied");
      assert.deepEqual(
        f.state.accessed.map((call) => call.name),
        ["one"],
      );
    });
  } finally {
    root.close();
  }
});

test("a timed-out or cancelled call waiting for execution preparation cannot dispatch later", async () => {
  for (const reason of ["timed_out", "cancelled"]) {
    const f = fixture();
    ok(await f.grant("one"));
    const stop = new AbortController();
    const root = f.begin("consumer", stop.signal);
    try {
      await root.run(async () => {
        const [one] = await discovered(root, "search");
        const started = Promise.withResolvers(),
          finish = Promise.withResolvers();
        f.state.beforeExecution = async () => {
          started.resolve();
          await finish.promise;
        };
        const request = root.tools.search(one.handle, { query });
        await started.promise;
        if (reason === "timed_out") f.clock.advance(2000);
        else stop.abort();
        assert.equal((await request).status, reason);
        finish.resolve();
        await new Promise((resolve) => setImmediate(resolve));
        assert.deepEqual(f.state.accessed, []);
      });
    } finally {
      root.close();
    }
  }
});

test("post-read audit cannot release evidence after revocation; failed audit cannot block revoke", async () => {
  const f = fixture();
  ok(await f.grant("one"));
  ok(await f.grant("reader", "read"));
  const root = f.begin();
  await root.run(async () => {
    const [one] = await discovered(root, "search");
    const found = await root.tools.search(one.handle, { query });
    ok(found);
    const ref = found.hits[0].readRef;
    const started = Promise.withResolvers(),
      finish = Promise.withResolvers();
    f.state.audit = async (event) => {
      if (event.operation === "read" && event.outcome === "ok") {
        started.resolve();
        await finish.promise;
      }
    };
    const request = root.tools.read(ref.readerHandle, ref.itemRef);
    await started.promise;
    ok(await f.revoke("reader", "read"));
    finish.resolve();
    denied(await request);
    f.state.audit = async () => {
      throw Error(secret);
    };
    denied(await root.tools.search(one.handle, { query }));
    ok(await f.revoke("one"));
    assert.deepEqual(await discovered(root, "search"), []);
  });
  root.close();
});

test("a target cannot use its parent's discovery, and timeout retains occupied slots until work settles", async () => {
  const f = fixture();
  ok(await f.grant("one"));
  const root = f.begin();
  await root.run(async () => {
    const [one] = await discovered(root, "search");
    const finish = Promise.withResolvers(),
      started = Promise.withResolvers();
    let count = 0;
    f.state.results.one = async () => {
      denied(await root.tools.discoverTools("search"));
      denied(await root.tools.search(one.handle, { query }));
      if (++count === 3) started.resolve();
      await finish.promise;
      return { hits: [], hasMore: false };
    };
    const pending = Array.from({ length: 3 }, () => root.tools.search(one.handle, { query }));
    await started.promise;
    assert.equal((await root.tools.search(one.handle, { query })).status, "capacity");
    f.clock.advance(2000);
    for (const result of await Promise.all(pending)) assert.equal(result.status, "timed_out");
    assert.equal((await root.tools.search(one.handle, { query })).status, "capacity");
    finish.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    f.state.results.one = () => ({ hits: [], hasMore: false });
    for (let i = 0; i < 5; i++) ok(await root.tools.search(one.handle, { query }));
    assert.equal((await root.tools.search(one.handle, { query })).status, "capacity");
  });
  root.close();
});

test("cancellation during an ignored read deadline and closed roots never yield late evidence", async () => {
  const f = fixture();
  ok(await f.grant("one"));
  const stop = new AbortController();
  const root = f.begin("consumer", stop.signal);
  const started = Promise.withResolvers(),
    finish = Promise.withResolvers();
  let handle;
  await root.run(async () => {
    [handle] = await discovered(root, "search");
    f.state.results.one = async () => {
      started.resolve();
      await finish.promise;
      return { hits: [{ itemKey: "a", excerpt: secret, attribution: "one" }], hasMore: false };
    };
    const pending = root.tools.search(handle.handle, { query });
    await started.promise;
    stop.abort();
    assert.equal((await pending).status, "cancelled");
    finish.resolve();
  });
  root.close();
  await root.run(async () => denied(await root.tools.search(handle.handle, { query })));
});

test("the host cap spans roots and retains cancelled work until targets actually settle", async () => {
  const f = fixture();
  ok(await f.grant("one"));
  const roots = Array.from({ length: 3 }, () => f.begin());
  const release = Promise.withResolvers();
  const eightStarted = Promise.withResolvers();
  let started = 0;
  f.state.results.one = async () => {
    if (++started === 8) eightStarted.resolve();
    await release.promise;
    return { hits: [], hasMore: false };
  };
  const handles = await Promise.all(
    roots.map((root) => root.run(async () => (await discovered(root, "search"))[0].handle)),
  );
  const pending = roots.flatMap((root, i) =>
    Array.from({ length: i === 2 ? 2 : 3 }, () =>
      root.run(() => root.tools.search(handles[i], { query })),
    ),
  );
  await eightStarted.promise;
  assert.equal(
    (await roots[2].run(() => roots[2].tools.search(handles[2], { query }))).status,
    "capacity",
  );
  roots[0].close();
  for (const p of pending.slice(0, 3)) assert.equal((await p).status, "cancelled");
  assert.equal(
    (await roots[2].run(() => roots[2].tools.search(handles[2], { query }))).status,
    "capacity",
  );
  release.resolve();
  for (const p of pending.slice(3)) ok(await p);
  await new Promise((resolve) => setImmediate(resolve));
  ok(await roots[2].run(() => roots[2].tools.search(handles[2], { query })));
  for (const root of roots) root.close();
});

test("grant capacity is atomic across concurrent additions and failed audit", async () => {
  const origin = new AsyncLocalStorage();
  const registry = new ToolRegistry([
    contract("consumer"),
    ...Array.from({ length: 33 }, (_, i) => contract(`s${i}`, ["search"])),
  ]);
  registry.register("consumer", legacy("consumer"));
  for (let i = 0; i < 33; i++)
    registry.register(`s${i}`, {
      ...legacy(`s${i}`),
      provides: {
        search: {
          apiVersion: 1,
          access: () => ({ revision: "1", contains: () => true }),
          run: () => ({ hits: [], hasMore: false }),
        },
      },
    });
  let auditFails = false;
  const host = new ToolDiscoveryHost({
    origin: { current: () => origin.getStore(), run: (token, fn) => origin.run(token, fn) },
    audit: () => {
      if (auditFails) throw Error("audit failed");
    },
  });
  const grant = (i) =>
    host.grant(
      {
        consumer: identity("consumer"),
        target: identity(`s${i}`),
        operation: "search",
        scope: {},
      },
      registry.snapshot(),
    );
  for (let i = 0; i < 31; i++) ok(await grant(i));
  const outcomes = await Promise.all([grant(31), grant(32)]);
  assert.deepEqual(outcomes.map((r) => r.status).sort(), ["capacity", "ok"]);
  assert.equal(
    host.settings(identity("consumer"), registry.snapshot()).filter((d) => d.enabled).length,
    32,
  );
  auditFails = true;
  denied(await grant(0));
  assert.equal(
    host.settings(identity("consumer"), registry.snapshot()).filter((d) => d.enabled).length,
    32,
  );
  ok(
    await host.revoke({
      consumer: identity("consumer"),
      target: identity("s0"),
      operation: "search",
    }),
  );
  assert.equal(
    host.settings(identity("consumer"), registry.snapshot()).filter((d) => d.enabled).length,
    31,
  );
});

test("grant capacity includes providers currently hidden by selection overrides", async () => {
  const f = fixture();
  const registry = new ToolRegistry([
    contract("consumer"),
    contract("one", ["search"], { description: "a".repeat(5000) }),
    contract("two", ["search"], { description: "b".repeat(5000) }),
  ])
    .register("consumer", legacy("consumer"))
    .register("one", f.search("one", ["a"]))
    .register("one", f.search("replacement", ["a"]))
    .register("two", f.search("two", ["b"]));
  ok(await f.host.grant(f.permission("one"), registry.snapshot()));
  assert.equal(
    (await f.host.grant(f.permission("two"), registry.snapshot({ one: "replacement@1" }))).status,
    "capacity",
  );
  assert.equal(
    f.host.settings(identity("consumer"), registry.snapshot()).filter((d) => d.enabled).length,
    1,
  );
});

test("provider access metadata cannot reenter the consumer's discovery context", async () => {
  const f = fixture();
  let root, handle, nested;
  f.registry.register("two", {
    ...legacy("replacement"),
    provides: {
      search: {
        apiVersion: 1,
        access: () => ({
          get revision() {
            nested = root.tools.search(handle, { query });
            return "1";
          },
          contains: () => true,
        }),
        run: () => ({ hits: [], hasMore: false }),
      },
    },
  });
  f.registry.select({ two: "replacement@1" });
  ok(await f.grant("one"));
  root = f.begin();
  await root.run(async () => {
    [{ handle }] = await discovered(root, "search");
    ok(
      await f.host.grant(
        { ...f.permission("two"), target: identity("two", "replacement") },
        f.registry.snapshot(),
      ),
    );
    assert.equal((await discovered(root, "search")).length, 2);
    denied(await nested);
    assert.equal(f.state.accessed.length, 0);
  });
  root.close();
});

test("bounded JSON replies retain rank order and report multibyte clipping and omissions", async () => {
  const f = fixture();
  ok(await f.grant("one"));
  const root = f.begin();
  await root.run(async () => {
    const [one] = await discovered(root, "search");
    f.state.results.one = () => ({
      hits: Array.from({ length: 6 }, (_, i) => ({
        itemKey: "a",
        excerpt: "😀".repeat(2000),
        attribution: `hit-${i}`,
      })),
      hasMore: false,
    });
    const result = await root.tools.search(one.handle, { query });
    ok(result);
    assert.equal(result.truncated, true);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 8192);
    assert.ok(result.hits.length < 6);
    assert.deepEqual(
      result.hits.map((h) => h.attribution),
      result.hits.map((_, i) => `hit-${i}`),
    );
    assert.ok(result.hits.every((h) => Buffer.byteLength(h.excerpt) <= 2048));
    const proxy = new Proxy(
      { query },
      {
        get() {
          throw Error(secret);
        },
      },
    );
    const proxyResult = await root.tools.search(one.handle, proxy);
    ok(proxyResult);
    const hit = new Proxy(
      { itemKey: "a", excerpt: "text", attribution: "source" },
      {
        get(target, key) {
          if (key === "attribution") return { malformed: true };
          return target[key];
        },
      },
    );
    f.state.results.one = () => ({ hits: [hit], hasMore: false });
    const stable = await root.tools.search(one.handle, { query });
    ok(stable);
    assert.equal(stable.hits[0].attribution, "source");
    for (const invalid of [
      { query: "" },
      { query: "a".repeat(513) },
      { query, limit: 11 },
      { query, extra: true },
    ])
      assert.equal((await root.tools.search(one.handle, invalid)).status, "invalid_request");
    f.state.results.one = () => ({
      hits: [{ itemKey: "a", excerpt: "x".repeat(70000), attribution: "one" }],
      hasMore: false,
    });
    denied(await root.tools.search(one.handle, { query }));
  });
  root.close();
});

test("the real TurnTools host filters role, dependency and workspace before discovery and native dispatch", async () => {
  const seen = [];
  const consumer = legacy("consumer", async (_input, execution) => {
    const entries = await execution.tools.discoverTools("search");
    ok(entries);
    seen.push(entries.tools.map((d) => d.name));
    return { content: "done" };
  });
  const f = fixture({ consumer });
  for (const name of ["one", "restricted", "missing", "workspace"]) ok(await f.grant(name));
  const turn = new TurnTools({
    bindings: f.registry.snapshot(),
    history: { start: { run() {} }, finish: { run() {} } },
    chatId: "chat",
    messageId: "message",
    signal: new AbortController().signal,
    discovery: f.host,
  });
  await turn.withTools(route, async (tools) => {
    const response = await tools.call({ id: "root", name: "consumer", arguments: {} });
    assert.equal(response.content, "done");
  });
  assert.deepEqual(seen, [["one"]]);
  assert.deepEqual(f.state.accessed, []);
});

test("detached callbacks cannot dispatch while the completed consumer's result is spilling", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jai-discovery-spill-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const late = Promise.withResolvers();
  const microtask = Promise.withResolvers();
  const consumer = legacy("consumer", async (_input, execution) => {
    const [one] = (await execution.tools.discoverTools("search")).tools;
    queueMicrotask(() => microtask.resolve(execution.tools.search(one.handle, { query })));
    setImmediate(() => late.resolve(execution.tools.search(one.handle, { query })));
    return { content: "x".repeat(200000) };
  });
  const f = fixture({ consumer });
  ok(await f.grant("one"));
  const turn = new TurnTools({
    bindings: f.registry.snapshot(),
    history: { start: { run() {} }, finish: { run() {} } },
    chatId: "chat",
    messageId: "message",
    signal: new AbortController().signal,
    discovery: f.host,
    spillRoot: dir,
  });
  await turn.withTools(route, async (tools) => {
    const response = await tools.call({ id: "root", name: "consumer", arguments: {} });
    assert.ok(response.spill);
  });
  denied(await late.promise);
  denied(await microtask.promise);
  assert.equal(f.state.accessed.length, 0);
});

test("ChatEngine grants enable fixture consuming tools without changing definitions or storing their private evidence", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jai-discovery-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const definitions = [];
  const prompts = [];
  const results = [];
  for (const mode of ["legacy", "disabled", "enabled"]) {
    let ordinary = true;
    const consumer = legacy("consumer", async (_input, execution) => {
      if (execution.tools) results.push(await searchEnabled(execution.tools, query));
      return { content: "fixture complete" };
    });
    const f = fixture({ consumer, withProvides: mode !== "legacy" });
    if (mode === "enabled") {
      ok(await f.grant("one"));
      ok(await f.grant("two"));
      ok(await f.grant("reader", "read"));
    }
    const engine = new FixtureChatEngine({
      dbPath: join(dir, mode + ".sqlite"),
      routes: [route],
      toolRegistry: f.registry,
      ...(mode !== "legacy" ? { toolDiscovery: f.host } : {}),
      retriever: null,
      turnClock: () => new Date("2026-12-18T00:00:00Z"),
      transport: {
        async run({ tools, messages }) {
          prompts.push(JSON.stringify(messages));
          if (ordinary) {
            definitions.push(JSON.parse(JSON.stringify(tools.definitions)));
            return "ordinary answer";
          }
          await tools.call({ id: "consumer-call", name: "consumer", arguments: {} });
          return "consumer answer";
        },
      },
    });
    try {
      const chat = engine.createChat("fixture");
      await engine.send(chat.id, "ordinary");
      assert.equal(f.state.accessed.length, 0);
      ordinary = false;
      await engine.send(chat.id, "consume");
      ordinary = true;
      await engine.send(chat.id, "ordinary again");
      const history = JSON.stringify(engine.listToolCalls(chat.id));
      assert.doesNotMatch(history, /private-evidence-marker|private-query-marker/);
      assert.equal(engine.listToolCalls(chat.id).length, 1);
    } finally {
      await engine.close();
    }
  }
  assert.equal(definitions.length, 6);
  for (const definition of definitions) assert.deepEqual(definition, definitions[0]);
  assert.doesNotMatch(prompts.join(" "), /private-evidence-marker|private-query-marker/);
  assert.equal(prompts[0], prompts[3]);
  assert.equal(prompts[0], prompts[6]);
  assert.deepEqual(
    results.map((r) => r.searches.length),
    [0, 2],
  );
  assert.equal(results[1].reads.length, 1);
});

test("ChatEngine honors explicit tool overrides and does not revive a handle after changing away and back", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jai-discovery-selection-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  const responses = [];
  let pause = false;
  const consumer = legacy("consumer", async (_input, execution) => {
    const { tools } = execution;
    const found = await tools.discoverTools("search");
    ok(found);
    const [target] = found.tools;
    if (pause) {
      entered.resolve();
      await release.promise;
    }
    responses.push({ id: target.id, result: await tools.search(target.handle, { query }) });
    return { content: "done" };
  });
  const f = fixture({ consumer });
  f.registry.register("one", { ...f.search("replacement", ["a"]), version: "2" });
  ok(await f.grant("one"));
  ok(
    await f.host.grant(
      {
        consumer: identity("consumer"),
        target: identity("one", "replacement", "2"),
        operation: "search",
        scope,
      },
      f.registry.snapshot({ one: "replacement@2" }),
    ),
  );
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "chats.sqlite"),
    routes: [route],
    toolRegistry: f.registry,
    toolDiscovery: f.host,
    retriever: null,
    transport: {
      async run({ tools }) {
        const result = await tools.call({ id: "consumer-call", name: "consumer", arguments: {} });
        assert.equal(result.content, "done");
        return "answer";
      },
    },
  });
  try {
    const chat = engine.createChat("fixture");
    await engine.send(chat.id, "override", "automatic", {
      toolSelection: { one: "replacement@2" },
    });
    assert.equal(responses[0].id, "replacement");
    ok(responses[0].result);
    pause = true;
    const pending = engine.send(chat.id, "use default");
    await entered.promise;
    f.registry.select({ one: "replacement@2" });
    f.registry.select({ one: "one@1" });
    release.resolve();
    await pending;
    assert.equal(responses[1].id, "one");
    denied(responses[1].result);
    pause = false;
    await engine.send(chat.id, "fresh invocation");
    ok(responses[2].result);
  } finally {
    await engine.close();
  }
});

test("the standalone Memory adapter returns only granted evidence through the real broker", async () => {
  const f = fixture({ consumer: federatedMemorySearch, memorySlot: true });
  const baseline = f.registry.snapshot().find((item) => item.definition.name === "memory_search");
  const snapshot = f.registry.snapshot({ memory_search: "federated-memory-search@1" });
  const selected = snapshot.find((item) => item.definition.name === "memory_search");
  assert.equal(baseline.id, "jai-workspace-memory-search");
  assert.equal(selected.id, "federated-memory-search");
  assert.deepEqual(selected.definition, baseline.definition);
  const consumerId = identity(
    "memory_search",
    federatedMemorySearch.id,
    federatedMemorySearch.version,
  );
  const enable = (target) =>
    f.host.grant(
      { consumer: consumerId, target: identity(target), operation: "search", scope },
      snapshot,
    );
  const history = [];
  const run = async (discovery) => {
    const turn = new TurnTools({
      bindings: snapshot,
      history: {
        start: { run() {} },
        finish: {
          run(...args) {
            history.push(args);
          },
        },
      },
      chatId: "chat",
      messageId: "message",
      signal: new AbortController().signal,
      discovery,
      capabilities: { memory: () => ({}) },
    });
    return turn.withTools(route, (tools) =>
      tools.call({ id: "root", name: "memory_search", arguments: { query: "release" } }),
    );
  };
  assert.ok((await run()).isError);
  const noSources = await run(f.host);
  assert.ok(!noSources.isError);
  assert.match(noSources.content, /No search sources are available to Memory here/);
  assert.deepEqual(f.state.accessed, []);
  ok(await enable("one"));
  ok(await enable("two"));
  f.state.results.two = () => {
    throw Error("private raw provider error");
  };
  const result = await run(f.host);
  const evidence = JSON.parse(result.content.split("\n").at(-1));
  assert.equal(evidence.status, "partial");
  assert.deepEqual(evidence.hits, [{ attribution: "one", excerpt: secret }]);
  assert.deepEqual(
    f.state.accessed,
    ["one", "two"].map((name) => ({ name, account: scope.account, folder: scope.workspace })),
  );
  assert.match(JSON.stringify(history), /Federated memory search evidence omitted/);
  assert.doesNotMatch(
    JSON.stringify([history, f.audit, result]),
    /private raw provider error|private-query-marker|readerHandle|itemRef/,
  );
  assert.doesNotMatch(JSON.stringify([history, f.audit]), /private-evidence-marker/);
});

test("the standalone Memory adapter stops waiting for discovery on cancellation", async () => {
  const cancelled = new AbortController();
  const discovery = Promise.withResolvers();
  let dispatches = 0;
  const result = federatedMemorySearch.execute(
    { query: "release" },
    {
      signal: cancelled.signal,
      tools: {
        discoverTools: () => discovery.promise,
        async search() {
          dispatches++;
          return { status: "ok", hits: [], truncated: false };
        },
      },
    },
  );
  cancelled.abort();
  const outcome = await Promise.race([result, new Promise((resolve) => setImmediate(resolve))]);
  assert.equal(JSON.parse(outcome?.content.split("\n").at(-1) ?? "null")?.status, "cancelled");
  discovery.resolve({ status: "ok", tools: [{ handle: "late" }] });
  await Promise.resolve();
  assert.equal(dispatches, 0);
});
