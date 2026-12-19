import assert from "node:assert/strict";
import { test } from "node:test";
import { ToolRegistry } from "../src/tools/registry.ts";

const contract = (name, allowedProvides) => ({
  name,
  description: "Fixture",
  inputSchema: { type: "object", properties: {} },
  parse: (input) => input,
  ...(allowedProvides === undefined ? {} : { allowedProvides }),
});
const impl = (provides) => ({
  id: "fixture",
  version: "1",
  execute: () => ({ content: "ok" }),
  ...(provides === undefined ? {} : { provides }),
});
const access = () => ({ revision: "1", contains: () => true });
const search = () => ({ apiVersion: 1, access, run: () => ({ hits: [], hasMore: false }) });
const read = () => ({
  apiVersion: 1,
  access,
  run: (itemKey) => ({ itemKey, text: "text", attribution: "source", truncated: false }),
});

test("legacy, search, read and combined capabilities preserve model definitions", () => {
  for (const provides of [
    undefined,
    { search: search() },
    { read: read() },
    { search: search(), read: read() },
  ]) {
    const binding = new ToolRegistry([contract("fixture", ["search", "read"])])
      .register("fixture", impl(provides))
      .snapshot()[0];
    assert.deepEqual(binding.definition, {
      name: "fixture",
      description: "Fixture",
      inputSchema: { type: "object", properties: {} },
    });
    assert.deepEqual(
      Object.keys(binding.provides ?? {}).sort(),
      Object.keys(provides ?? {}).sort(),
    );
  }
  assert.throws(
    () => new ToolRegistry([contract("fixture")]).register("fixture", impl({ search: search() })),
    /capabilit/i,
  );
});

test("invalid capability declarations and slot policies are rejected", () => {
  for (const allowed of [["search", "search"], ["write"], "search"])
    assert.throws(() => new ToolRegistry([contract("fixture", allowed)]), /capabilit/i);
  for (const provides of [
    { search: { apiVersion: 1, access } },
    { search: { access, run() {} } },
    { search: { ...search(), apiVersion: 2 } },
    Object.create({ search: search() }),
    { search: Object.assign(Object.create({ run() {} }), { apiVersion: 1, access }) },
    { write: search() },
    { search: { ...search(), [Symbol("extra")]: true } },
  ])
    assert.throws(
      () => new ToolRegistry([contract("fixture", ["search"])]).register("fixture", impl(provides)),
      /capabilit/i,
    );
  const allowed = ["search"];
  const registry = new ToolRegistry([contract("fixture", allowed)]);
  allowed.push("read");
  assert.throws(() => registry.register("fixture", impl({ read: read() })), /capabilit/i);
});

test("bindings capture immutable capability handlers", () => {
  const handler = search();
  const original = handler.run;
  const declaration = { search: handler };
  const binding = new ToolRegistry([contract("fixture", ["search"])])
    .register("fixture", impl(declaration))
    .snapshot()[0];
  handler.run = () => {
    throw Error("changed");
  };
  declaration.search = search();
  assert.equal(binding.provides.search.run, original);
  assert.ok(Object.isFrozen(binding.provides));
  assert.ok(Object.isFrozen(binding.provides.search));
  assert.throws(() => {
    binding.provides.search.run = handler.run;
  }, TypeError);
  let reads = 0;
  const dynamic = {
    ...search(),
    get run() {
      return ++reads === 1 ? original : null;
    },
  };
  const captured = new ToolRegistry([contract("fixture", ["search"])])
    .register("fixture", impl({ search: dynamic }))
    .snapshot()[0];
  assert.equal(reads, 1);
  assert.equal(captured.provides.search.run, original);
});

test("failed family registration publishes no member or lifecycle and permits retry", async () => {
  const registry = new ToolRegistry([
    contract("web_search", ["search"]),
    contract("web_fetch", ["read"]),
  ]);
  let stopped = 0;
  let chatsStopped = 0;
  let invalid = true;
  const provider = {
    family: "web",
    id: "fixture",
    version: "1",
    label: "Fixture",
    line: "Fixture",
    create: () => ({
      web_search: {
        ...impl({ search: search() }),
        shutdown: () => {
          stopped++;
        },
        stopChats: () => {
          chatsStopped++;
        },
      },
      web_fetch: impl({ read: invalid ? { apiVersion: 2, access, run() {} } : read() }),
    }),
  };
  const host = { workspaceRoot: "/tmp", secret: () => "" };
  assert.throws(() => registry.registerPlugin(provider, host), /capabilit/i);
  assert.equal(registry.snapshot().length, 0);
  assert.deepEqual(registry.families().find((family) => family.family === "web").providers, []);
  await registry.stopChats(["chat"]);
  assert.equal(chatsStopped, 0);
  invalid = false;
  registry.registerPlugin(provider, host);
  assert.equal(registry.snapshot().length, 2);
  await registry.shutdown();
  assert.equal(stopped, 1);
});
