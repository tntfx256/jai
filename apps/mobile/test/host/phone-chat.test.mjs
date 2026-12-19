// What the phone's chat view relies on of the host (docs/mobile-step-3-plan.md, P4b): the tools a phone offers are all named in words and
// none is a Mac's; a Planner change cannot be proposed with no account, so no Apply card can arrive; the scripted launch's behaviours
// the device runs use (a slow reply that stops when stopped, a refusal, a question, Markdown).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SCRIPTED_DEFAULT,
  SCRIPTED_MARKDOWN,
  SCRIPTED_QUESTION,
  scriptedParts,
  SEED,
} from "../../src/app/scripted.ts";
import { PHONE_TOOLS } from "../../src/ui/tool-words.ts";
import { createPhoneHost } from "../../src/host/host.ts";
import { makeHost, route, scripted, until } from "./helpers.mjs";

test("every tool the phone offers has a name in words, and none is a skill or a schedule tool", async () => {
  const provider = scripted(async () => "ok");
  const { host, bridge } = await makeHost({ extraProviders: [provider.entry] });
  const chat = await bridge.createChat();
  await bridge.send(chat.id, "hello", route.id);
  await host.engine.whenIdle();
  const names = provider.seen[0].tools.definitions.map((d) => d.name);
  assert.ok(names.length > 10, "the tool list was read");
  for (const name of names) {
    assert.doesNotMatch(name, /^(skill|schedule)_/, `${name} is a Mac's tool`);
    assert.ok(Object.hasOwn(PHONE_TOOLS, name), `${name} has no name in words (tool-words.ts)`);
  }
  await host.close();
});

test("with no account connected a Planner change is refused and no Apply card or question opens", async () => {
  const provider = scripted(async (_request, n) => {
    if (n > 0) return "That did not work.";
    await _request.tools
      .call({
        id: "c1",
        name: "calendar_create",
        arguments: { title: "Dentist", date: "2026-12-12", start: "10:00" },
      })
      .catch(() => {});
    return "Tried.";
  });
  const { host, bridge } = await makeHost({ extraProviders: [provider.entry] });
  const chat = await bridge.createChat();
  await bridge.send(chat.id, "put the dentist in my calendar", route.id);
  await host.engine.whenIdle();
  const after = await bridge.getChat(chat.id);
  assert.equal(after.decision ?? null, null, "a card opened with no account");
  assert.equal(host.engine.db.prepare("SELECT count(*) AS n FROM decisions").get().n, 0);
  await host.close();
});

function scriptedHost() {
  const device = {
    dbPath: `/phone-chat-${Math.random().toString(36).slice(2)}.sqlite`,
    fetch: async () => new Response("no", { status: 503 }),
    secrets: { get: async () => null, set: async () => {}, delete: async () => {} },
    openExternal: () => {},
    closeExternal: () => {},
    googleClient: () => ({ clientId: "c", clientSecret: "s" }),
    microsoftClient: () => ({ clientId: "c" }),
    systemFacts: () => ({ os: "iOS 27.2", locale: "en-US" }),
    coalesceMs: 1,
  };
  return createPhoneHost(scriptedParts(device));
}

test("the scripted provider: a slow reply streams and ends when stopped, a refusal is not retried, a question opens its card and the answer is booked, Markdown is a list, code and a link", async () => {
  const host = await scriptedHost();
  const { bridge } = host;
  const id = (await bridge.createChat("Behaviours")).id;

  // Slow: stop it while it streams.
  const slow = bridge.send(id, "be slow please", "scripted:model").catch((error) => error);
  let streaming;
  await until(async () => {
    streaming = (await bridge.getChat(id)).messages.findLast(
      (m) => m.role === "assistant" && m.status === "streaming" && m.content,
    );
    return streaming;
  });
  assert.equal(await bridge.stopReply(id, streaming.id), true);
  assert.match(String((await slow).message), /Stopped/);
  await host.engine.whenIdle();
  const stopped = (await bridge.getChat(id)).messages.findLast((m) => m.role === "assistant");
  assert.equal(stopped.status, "interrupted");
  assert.match(stopped.content, /^Part 1 of a slow scripted reply\./);

  // A refusal: the reply is an error with the provider's sentence, and nothing is tried again.
  await bridge.send(id, "please fail", "scripted:model").catch(() => {});
  await host.engine.whenIdle();
  const failed = (await bridge.getChat(id)).messages.findLast((m) => m.role === "assistant");
  assert.equal(failed.status, "error");
  assert.match(failed.error, /refused on purpose/);

  // A question, then its answer.
  await bridge.send(id, "ask me a question", "scripted:model");
  await host.engine.whenIdle();
  const asked = await bridge.getChat(id);
  assert.equal(asked.decision?.question, SCRIPTED_QUESTION.question);
  assert.deepEqual(asked.decision.options, SCRIPTED_QUESTION.options);
  await bridge.answerDecision(asked.decision.id, 1);
  await host.engine.whenIdle();
  await until(async () =>
    (await bridge.getChat(id)).messages.some((m) => m.content === "Booked for Sunday afternoon."),
  );

  // Markdown, and anything else is the default.
  await bridge.send(id, "give me markdown", "scripted:model");
  await host.engine.whenIdle();
  const last = async () =>
    (await bridge.getChat(id)).messages.findLast((m) => m.role === "assistant");
  assert.equal((await last()).content, SCRIPTED_MARKDOWN);
  assert.match(SCRIPTED_MARKDOWN, /^- /m);
  assert.match(SCRIPTED_MARKDOWN, /```/);
  assert.match(SCRIPTED_MARKDOWN, /\]\(https:\/\//);
  await bridge.send(id, "just hello", "scripted:model");
  await host.engine.whenIdle();
  assert.equal((await last()).content, SCRIPTED_DEFAULT);
  assert.ok(SEED.length >= 3);
  await host.close();
});
