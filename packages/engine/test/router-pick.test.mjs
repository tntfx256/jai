import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { routers } from "../../plugins/router/src/routers.ts";

// The pick (`route` of the router slot, or Core's single-model picker when the engine has no routers) in a turn: when it runs, what it holds, what
// happens when it throws. The routing replay (providers/test/routing-replay.test.mjs) pins which route each pick gives.

const first = { id: "one", provider: "codex", model: "gpt-6-luna", account: "A", efforts: ["low"] };
const second = {
  id: "two",
  provider: "codex",
  model: "gpt-6-luna",
  account: "B",
  efforts: ["low"],
};
const pickWith = (route) =>
  Object.fromEntries(Object.entries(routers).map(([tag, slot]) => [tag, { ...slot, route }]));

function harness(t, options, run) {
  const dir = mkdtempSync(join(tmpdir(), "jai-router-pick-"));
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "db.sqlite"),
    routes: [first, second],
    retriever: {},
    transport: { run },
    ...options,
  });
  t.after(async () => {
    engine.interruptRuns();
    await engine.whenIdle();
    if (!engine.closed) engine.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { engine, chat: engine.createChat() };
}

for (const [name, options] of [
  ["an engine with no routers", { routers: {} }],
  [
    "a slot whose pick is asynchronous",
    { routers: pickWith(async ({ routes }) => ({ route: routes[0] })) },
  ],
  ["the plugin's own slots", { routers }],
]) {
  test(`${name}: the chosen account is counted while the reply runs, and not after`, async (t) => {
    const counted = [];
    const { engine, chat } = harness(t, options, async (request) => {
      counted.push([...engine.inFlight.entries()]);
      assert.equal(request.route.id, "one");
      return "ok";
    });
    await engine.send(chat.id, "hello");
    await engine.whenIdle();
    assert.equal(counted.length, 1);
    assert.equal(counted[0].length, 1);
    assert.equal(counted[0][0][1], 1);
    assert.equal(engine.inFlight.size, 0);
  });
}

test("a pick that throws ends the turn with its message and counts no account", async (t) => {
  let runs = 0;
  const { engine, chat } = harness(
    t,
    {
      routers: pickWith(() => {
        throw new Error("the pick failed");
      }),
    },
    async () => {
      runs++;
      return "ok";
    },
  );
  await assert.rejects(engine.send(chat.id, "hello"), /the pick failed/);
  await engine.whenIdle();
  assert.equal(runs, 0);
  assert.equal(engine.inFlight.size, 0);
});

test("a pinned turn asks the slot's pick for its account, and an engine with no routers takes the first match", async (t) => {
  const seen = [];
  const pinned = harness(
    t,
    {
      routers: pickWith((input) => {
        seen.push(input.preferred);
        return { route: input.routes[1], reason: "second" };
      }),
    },
    async (request) => request.route.id,
  );
  await pinned.engine.send(pinned.chat.id, "hello", "codex:gpt-6-luna");
  await pinned.engine.whenIdle();
  assert.deepEqual(seen, ["codex:gpt-6-luna"]);
  assert.equal(pinned.engine.getChat(pinned.chat.id).messages.at(-1).route.id, "two");
  const bare = harness(t, { routers: {} }, async () => "ok");
  await bare.engine.send(bare.chat.id, "hello", "codex:gpt-6-luna");
  await bare.engine.whenIdle();
  assert.equal(bare.engine.getChat(bare.chat.id).messages.at(-1).route.id, "one");
});
