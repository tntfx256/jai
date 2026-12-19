// A scripted launch (src/app/scripted.ts): the debug build's screens over a provider that answers from a list, a database and keychain
// of its own and a network that reaches nothing. The tests run the real host over those parts, as the Worker does.
import { test } from "node:test";
import assert from "node:assert/strict";
import { SEED, SCRIPTED_DEFAULT, scriptedParts, seedScripted } from "../../src/app/scripted.ts";
import { createPhoneHost } from "../../src/host/host.ts";
import { setNative } from "../../src/node/native.ts";

const device = () => ({
  dbPath: "/the-apps-own.sqlite",
  fetch: async () => new Response("real", { status: 200 }),
  secrets: { get: async () => "real-secret", set: async () => {}, delete: async () => {} },
  openExternal: () => {},
  closeExternal: () => {},
  googleClient: () => ({ clientId: "client", clientSecret: "client-secret" }),
  microsoftClient: () => ({ clientId: "client" }),
  systemFacts: () => ({ os: "iOS 27.2", locale: "en-US" }),
  coalesceMs: 1,
});

test("a scripted launch has a database and a keychain of its own and no network", async () => {
  const parts = scriptedParts(device());
  assert.notEqual(parts.dbPath, "/the-apps-own.sqlite");
  assert.equal(await parts.secrets.get("anything"), null, "the real keychain is not read");
  assert.equal((await parts.fetch("https://example.com")).status, 503);
});

test("it seeds its chats once, and each is answered by what was asked", async () => {
  const host = await createPhoneHost(scriptedParts(device()));
  const idle = () => host.engine.whenIdle();
  await seedScripted(host.bridge, idle);
  const titles = (await host.bridge.listChatSummaries()).map((c) => c.title).sort();
  assert.deepEqual(titles, SEED.map((s) => s.title).sort());
  await seedScripted(host.bridge, idle);
  assert.equal(
    (await host.bridge.listChatSummaries()).length,
    SEED.length,
    "a second seed adds nothing",
  );
  const previews = new Map((await host.bridge.chatPreviews()).map((p) => [p.id, p.preview]));
  const summaries = await host.bridge.listChatSummaries();
  const byTitle = (title) => previews.get(summaries.find((c) => c.title === title).id);
  assert.match(byTitle("Weekend in Istanbul"), /^Saturday is Sultanahmet/);
  assert.match(byTitle("Reading notes"), /chapters you marked/);
  // Something not in the script gets the default reply.
  const fresh = await host.bridge.createChat("Other");
  await host.bridge.send(fresh.id, "Something nobody scripted.", "scripted:model");
  await idle();
  const chat = await host.bridge.getChat(fresh.id);
  assert.equal(chat.messages.at(-1).content, SCRIPTED_DEFAULT);
  assert.ok((await host.bridge.routes()).length > 0, "a scripted launch has a model");
  await host.close();
});

test("a scripted launch answers the routers by the key's own text, and a sign-in starts and can be cancelled", async () => {
  setNative({
    on: () => {},
    call: async (method) => (method === "listen" ? { server: "s1", port: 4242 } : {}),
  });
  const host = await createPhoneHost(scriptedParts(device()));
  const { bridge } = host;
  await bridge.saveProviderKey("openrouter", "sk-good-key");
  assert.equal(
    (await bridge.providerStatus()).find((s) => s.id === "openrouter")?.status,
    "connected",
  );
  await assert.rejects(bridge.saveProviderKey("orcarouter", "sk-refused-key"));
  await assert.rejects(
    bridge.saveProviderKey("orcarouter", "sk-offline-key"),
    /could not be reached/,
  );
  await bridge.removeProviderKey("openrouter");
  const signIn = bridge.signInProvider("codex");
  const ended = assert.rejects(signIn, /cancelled/);
  await new Promise((resolve) => setTimeout(resolve, 50));
  await bridge.cancelSignIn("codex");
  await ended;
  await host.close();
});

test("a scripted launch says how many pictures reached the provider, what they are and their size", async () => {
  const host = await createPhoneHost(scriptedParts(device()));
  const { bridge } = host;
  const PNG = Uint8Array.from(
    atob(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    ),
    (c) => c.charCodeAt(0),
  );
  const chat = await bridge.createChat();
  const a = await bridge.addAttachmentBytes(chat.id, { filename: "a.png", bytes: PNG });
  const [scripted] = await bridge.routes();
  await bridge.send(chat.id, "", scripted.id, { attachmentIds: [a.id] });
  await host.engine.whenIdle();
  const reply = (await bridge.getChat(chat.id)).messages.at(-1);
  assert.match(reply.content, /^I received 1 picture: image\/png, [1-9]\d* bytes\.$/);
  await host.close();
});
