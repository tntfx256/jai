import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FixtureChatEngine } from "../../engine/test/fixtures/engine.mjs";
import { createChatGPT } from "../src/chatgpt.ts";
import { createChatGPTAccounts } from "../src/chatgpt-accounts.ts";
import { createTransport } from "../src/index.ts";

// A turn whose ChatGPT catalogue cannot be read (Nick, 15 December 2026), with the real account store, adapter, transport and engine, and a
// made-up service that is not reachable. No test reads the real accounts or reaches OpenAI.
const keyed = {
  id: "orcarouter:default:k:z-ai/glm-5.3-flash-free",
  provider: "orcarouter",
  identity: "k",
  model: "z-ai/glm-5.3-flash-free",
  account: "OrcaRouter",
  displayName: "GLM Free",
  billing: "key",
};

async function setup(t, { keys = false } = {}) {
  const home = await mkdtemp(join(tmpdir(), "jai-discovery-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeFile(
    join(home, "openai-oauth.json"),
    JSON.stringify({
      revision: 1,
      active: "a",
      preferred: "a",
      accounts: [
        {
          id: "a",
          subject: "subject-a",
          label: "a@example.test",
          revision: 0,
          accessToken: "token-a",
          refreshToken: "refresh-a",
          expiresAt: Date.now() + 3_600_000,
          scopes: ["chatgpt.tokens.use.direct"],
        },
      ],
    }),
  );
  const chatgpt = createChatGPT({
    retry: { attempts: 0 },
    accounts: createChatGPTAccounts({ home }),
    fetch: async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
    },
  });
  const transport = createTransport({
    chatgpt,
    ...(keys
      ? { keyedRouters: { routes: async () => [keyed], run: async ({ route }) => route.id } }
      : {}),
  });
  const engine = new FixtureChatEngine({
    dbPath: join(home, "test.sqlite"),
    transport,
    retriever: {},
  });
  t.after(() => engine.close());
  return { engine, chat: engine.createChat() };
}

test("a pinned ChatGPT model that cannot be listed says ChatGPT could not be reached", async (t) => {
  const { engine, chat } = await setup(t);
  await assert.rejects(
    engine.send(chat.id, "hello", "codex:gpt-test"),
    (error) => error.message === "Selected model is unavailable. ChatGPT could not be reached.",
  );
});

test("Automatic with no key says the same, and with a key uses its free model and says why", async (t) => {
  const none = await setup(t);
  await assert.rejects(
    none.engine.send(none.chat.id, "hello"),
    (error) =>
      error.message === "No signed-in subscription is available. ChatGPT could not be reached.",
  );
  const withKey = await setup(t, { keys: true });
  const answered = await withKey.engine.send(withKey.chat.id, "hello");
  const last = answered.messages.at(-1);
  assert.equal(last.content, keyed.id);
  assert.match(
    last.routeReason,
    /^No subscription route was available \(ChatGPT could not be reached\.\), so Automatic used a free model on your OrcaRouter key; /,
  );
});
