// The Planner's write tools on the phone host, through its own accounts and the injected fetch against the pretend Google and Microsoft
// (apps/desktop/test/fixtures/planner-provider.mjs): in any phone chat a write is held at the Apply card and written only after Apply, refused
// after Don't Apply, never invites or sends, and the Planner's own chat (where writes are direct) is never made
// (docs/mobile-step-3-plan.md, P3b, tests 7, 10 and the Planner-chat assertion).
import { test } from "node:test";
import assert from "node:assert/strict";
import { bridgeMethodNames } from "../../src/host/bridge.ts";
import { gEvent } from "../../../desktop/test/fixtures/planner-provider.mjs";
import {
  G,
  makeHost,
  memorySecrets,
  pretendWorld,
  route,
  scripted,
  seedGoogle,
} from "./helpers.mjs";

const NOW = () => Date.parse("2026-12-11T10:00:00Z");
const guest = (email, extra = {}) => ({ email, responseStatus: "needsAction", ...extra });
const invite = (id) =>
  gEvent(id, {
    organizer: { email: "boss@x.test" },
    attendees: [guest(G, { self: true }), guest("boss@x.test", { organizer: true })],
  });

/** One host, one account, and a provider that makes the calls it is given in its first turn. */
async function session({ world, secrets = memorySecrets(), calls = () => [], dbPath }) {
  seedGoogle(secrets);
  const results = [];
  const provider = scripted(async (request, n) => {
    if (n > 0) return "done";
    for (const call of calls())
      results.push(await request.tools.call({ id: `c${results.length}`, ...call }));
    return "Asked.";
  });
  const made = await makeHost({
    secrets,
    fetch: world.fetch,
    now: NOW,
    zone: () => "Europe/Istanbul",
    extraProviders: [provider.entry],
    ...(dbPath ? { dbPath } : {}),
  });
  return { ...made, results, provider };
}
const readBoth = [
  { name: "calendar_read", arguments: { from: "2026-12-11", to: "2026-12-12" } },
  { name: "todo_read", arguments: { done: true } },
];
const nonGets = (world) => world.writes();

const cases = (keys) => [
  ["calendar_create", { title: "Dentist", date: "2026-12-12", start: "10:00" }, "POST"],
  ["calendar_change", { event: keys.Standup, title: "Standup (moved)" }, "PATCH"],
  ["calendar_delete", { event: keys.Standup }, "DELETE"],
  ["calendar_answer", { event: keys.Meeting, answer: "accept" }, "PATCH"],
  ["todo_create", { title: "Buy milk", due: "2026-12-12" }, "POST"],
  ["todo_change", { todo: keys.Milk, title: "Buy oat milk" }, "PATCH"],
  ["todo_delete", { todo: keys.Milk }, "DELETE"],
];
const seeded = () => ({
  google: {
    events: [gEvent("Standup"), invite("Meeting")],
    tasks: [{ id: "T1", title: "Milk", status: "needsAction" }],
  },
});

for (const [tool, , method] of cases({})) {
  test(`${tool}: held at the Apply card, written once after Apply, and sent nowhere`, async () => {
    const world = pretendWorld(seeded());
    const keys = await world.read();
    const args = cases(keys).find(([name]) => name === tool)[1];
    const { host, bridge, results } = await session({
      world,
      calls: () => [...readBoth, { name: tool, arguments: args }],
    });
    const chat = await bridge.createChat();
    await bridge.send(chat.id, "do it", route.id);
    const held = results.at(-1);
    assert.equal(held.isError, false, held.content);
    assert.match(held.content, /A card in your message asks/);
    assert.deepEqual(nonGets(world), [], "nothing was written before Apply");
    const asked = await bridge.getChat(chat.id);
    assert.deepEqual(asked.decision.options, ["Apply", "Don’t Apply"]);
    await bridge.answerDecision(asked.decision.id, 0);
    await host.engine.whenIdle();
    const writes = nonGets(world);
    assert.equal(writes.length, 1, JSON.stringify(writes.map((w) => [w.method, w.path])));
    assert.equal(writes[0].method, method);
    // Nobody is told: no request asks the provider to notify guests, and none names who to invite.
    for (const write of nonGets(world)) {
      assert.doesNotMatch(write.query, /sendUpdates=(all|externalOnly)/);
      assert.doesNotMatch(write.path, /send|invite|forward|reply/i);
      if (tool !== "calendar_answer") assert.equal(write.body?.attendees, undefined);
    }
    await host.close();
  });

  test(`${tool}: Don't Apply writes nothing`, async () => {
    const world = pretendWorld(seeded());
    const keys = await world.read();
    const args = cases(keys).find(([name]) => name === tool)[1];
    const { host, bridge } = await session({
      world,
      calls: () => [...readBoth, { name: tool, arguments: args }],
    });
    const chat = await bridge.createChat();
    await bridge.send(chat.id, "do it", route.id);
    const asked = await bridge.getChat(chat.id);
    await bridge.answerDecision(asked.decision.id, 1);
    await host.engine.whenIdle();
    assert.deepEqual(nonGets(world), []);
    // A second answer to the same card is refused: the write cannot come later.
    await assert.rejects(bridge.answerDecision(asked.decision.id, 0), /already answered/);
    assert.deepEqual(nonGets(world), []);
    await host.close();
  });
}

test("an event with other people on it is refused at the card, for a change and for a delete, and nothing leaves", async () => {
  const world = pretendWorld({
    google: {
      events: [gEvent("Offsite", { attendees: [guest(G, { self: true }), guest("a@x.test")] })],
    },
  });
  const keys = await world.read();
  const { host, bridge, results } = await session({
    world,
    calls: () => [
      ...readBoth,
      { name: "calendar_change", arguments: { event: keys.Offsite, title: "Moved" } },
      { name: "calendar_delete", arguments: { event: keys.Offsite } },
    ],
  });
  const chat = await bridge.createChat();
  await bridge.send(chat.id, "move it", route.id);
  assert.equal(results.at(-2).isError, true);
  assert.match(results.at(-2).content, /Other people/);
  assert.equal(results.at(-1).isError, true);
  assert.equal((await bridge.getChat(chat.id)).decision, null);
  assert.deepEqual(nonGets(world), []);
  await host.close();
});

for (const guestAdded of [false, true]) {
  test(`after a restart the card's Apply asks the provider again: ${guestAdded ? "a guest added meanwhile stops the write" : "with nobody added it writes once"}`, async () => {
    const secrets = memorySecrets();
    const world = pretendWorld({ google: { events: [gEvent("Standup")] } });
    const keys = await world.read();
    const dbPath = `/guard-${guestAdded}.sqlite`;
    const first = await session({
      world,
      secrets,
      dbPath,
      calls: () => [
        ...readBoth,
        { name: "calendar_change", arguments: { event: keys.Standup, title: "Moved" } },
      ],
    });
    const chat = await first.bridge.createChat();
    await first.bridge.send(chat.id, "move it", route.id);
    const asked = await first.bridge.getChat(chat.id);
    assert.ok(asked.decision);
    await first.host.close();

    // The phone restarted: its calendar cache is in memory only, so it is empty. The user reads the calendar in another chat, and
    // meanwhile someone is invited (or not); then Apply.
    if (guestAdded)
      world.state.events.get("Standup").attendees = [
        guest(G, { self: true }),
        guest("late@x.test"),
      ];
    const second = await makeHost({
      secrets,
      dbPath,
      fetch: world.fetch,
      now: NOW,
      zone: () => "Europe/Istanbul",
      extraProviders: [scripted(async () => "ok").entry],
    });
    await second.bridge.planner.card("calendar_read", { from: "2026-12-11", to: "2026-12-12" });
    await second.bridge.answerDecision(asked.decision.id, 0).catch(() => {});
    await second.host.engine.whenIdle();
    if (guestAdded) assert.deepEqual(nonGets(world), [], "Apply wrote to an event with a guest");
    else assert.equal(nonGets(world).length, 1);
    await second.host.close();
  });
}

test("after a restart, before the calendar is read again, Apply writes nothing: the card fails closed", async () => {
  const secrets = memorySecrets();
  const world = pretendWorld({ google: { events: [gEvent("Standup")] } });
  const keys = await world.read();
  const first = await session({
    world,
    secrets,
    dbPath: "/closed.sqlite",
    calls: () => [
      ...readBoth,
      { name: "calendar_change", arguments: { event: keys.Standup, title: "Moved" } },
    ],
  });
  const chat = await first.bridge.createChat();
  await first.bridge.send(chat.id, "move it", route.id);
  const asked = await first.bridge.getChat(chat.id);
  await first.host.close();
  const second = await makeHost({
    secrets,
    dbPath: "/closed.sqlite",
    fetch: world.fetch,
    now: NOW,
    zone: () => "Europe/Istanbul",
    extraProviders: [scripted(async () => "ok").entry],
  });
  await second.bridge.answerDecision(asked.decision.id, 0).catch(() => {});
  await second.host.engine.whenIdle();
  assert.deepEqual(nonGets(world), []);
  await second.host.close();
});

test("no phone chat makes the Planner's own chat, where writes are direct: none exists, whatever the bridge is asked", async () => {
  const world = pretendWorld(seeded());
  const keys = await world.read();
  const { host, bridge } = await session({
    world,
    calls: () => [
      ...readBoth,
      { name: "calendar_create", arguments: { title: "Dentist", date: "2026-12-12" } },
    ],
  });
  let asked = 0;
  const original = host.engine.plannerChatId.bind(host.engine);
  host.engine.plannerChatId = () => (asked++, original());
  assert.ok(!bridgeMethodNames(bridge).some((name) => /^planner\.(open|write)$/.test(name)));
  const chat = await bridge.createChat();
  await bridge.send(chat.id, "go", route.id);
  // Every method that takes nothing, or only a chat: asked, and refused or answered.
  for (const name of bridgeMethodNames(bridge)) {
    // Erase closes the host and deletes everything: the sweep would end its own test (p4c-host.test.mjs runs it).
    if (name === "eraseAll") continue;
    const [head, tail] = name.split(".");
    const method = tail ? bridge[head][tail] : bridge[head];
    await Promise.resolve()
      .then(() => method(chat.id))
      .catch(() => {});
    await Promise.resolve()
      .then(() => method())
      .catch(() => {});
  }
  await bridge.planner.card("calendar_read", { from: "2026-12-11", to: "2026-12-12" });
  await bridge.planner.item(keys.Standup);
  await bridge.planner.choices();
  assert.equal(asked, 0, "something asked for the Planner's chat");
  assert.equal(
    host.engine.db.prepare("SELECT count(*) AS n FROM chats WHERE planner=1").get().n,
    0,
  );
  assert.deepEqual(nonGets(world), [], "a read or a refused call wrote");
  await host.close();
});

test("the mail write tools are offered, are held or refused, and send nothing", async () => {
  const world = pretendWorld(seeded());
  const { host, bridge, results, provider } = await session({
    world,
    calls: () => [
      { name: "email_trash", arguments: { email: "no-such-mail" } },
      { name: "email_move", arguments: { email: "no-such-mail", folder: "archive" } },
      { name: "email_mark", arguments: { email: "no-such-mail", read: true } },
      { name: "email_draft", arguments: { to: "x@y.test", subject: "s", body: "b" } },
    ],
  });
  const chat = await bridge.createChat();
  await bridge.send(chat.id, "mail", route.id);
  // These are the tools of the Mac's chat too; the pretend has no mailbox, so this watches that nothing reached for a send.
  const names = provider.seen[0].tools.definitions.map((d) => d.name);
  for (const name of ["email_draft", "email_mark", "email_move", "email_trash"])
    assert.ok(names.includes(name), name);
  assert.equal(results.length, 4);
  assert.deepEqual(nonGets(world), []);
  assert.deepEqual(
    world.sent.filter(
      (r) => /gmail|outlook|\/me\/(sendMail|messages)/i.test(r.url) && r.method !== "GET",
    ),
    [],
  );
  await host.close();
});
