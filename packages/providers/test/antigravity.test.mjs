import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { FixtureChatEngine } from "../../engine/test/fixtures/engine.mjs";
import { createAntigravity } from "../src/antigravity.ts";
import { createTransport } from "../src/index.ts";
import { routers } from "@jai/router-plugin/routers";
import { selectRoute } from "@jai/router-plugin/select";
import { createSubscriptionAuth } from "../src/subscription-auth.ts";

const fixture = fileURLToPath(new URL("./fixtures/agy-acp.mjs", import.meta.url));
const quote = (value) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
const message = (content) => ({ role: "user", content });

async function setup(t, { connected = true, ...options } = {}) {
  const folder = await mkdtemp(join(tmpdir(), "jai-acp-test-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const command = join(folder, "agy");
  await writeFile(
    command,
    `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fixture)} ${quote(folder)} "$@"\n`,
    { mode: 0o700 },
  );
  if (connected) await writeFile(join(folder, "connected"), "");
  const provider = createAntigravity({
    workspaceRoot: join(folder, "workspaces"),
    resolveCommand: async () => command,
    accountsHome: join(folder, "accounts"),
    readKeychainStamp: () =>
      readFile(join(folder, "keychain-stamp"), "utf8").catch(() => undefined),
    ...options,
  });
  const log = async (method) =>
    (await readFile(join(folder, "rpc.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map(JSON.parse)
      .filter((entry) => !method || entry.method === method);
  return { folder, provider, log };
}

test("distinguishes a missing CLI from personal sign-in and discovers only ACP models", async (t) => {
  const missing = createAntigravity({
    workspaceRoot: "unused",
    resolveCommand: async () => undefined,
  });
  assert.deepEqual(await missing.routes(), []);
  await assert.rejects(missing.listAccounts(), (error) => /Install/.test(error.detail));

  const { provider, log } = await setup(t, { connected: false });
  const transport = createTransport({ antigravity: provider });
  assert.deepEqual(await transport.routes({ preferred: "automatic", includeKeys: false }), []);
  await assert.rejects(log(), { code: "ENOENT" }, "Automatic never starts the subprocess");
  assert.equal((await provider.listAccounts())[0].connected, false);
  assert.deepEqual(await provider.routes(), []);
  await provider.signIn("terminal", new AbortController().signal);
  assert.equal((await provider.listAccounts())[0].connected, true);
  assert.deepEqual(await transport.routes({ preferred: "automatic", includeKeys: false }), []);
  const routes = await transport.routes();
  assert.deepEqual(
    routes.map((route) => route.displayName),
    ["Gemini Default", "Gemini Test"],
  );
  assert.equal(routes[0].supportsImages, true);
  assert.equal(routes[0].supportsPdf, true);
  assert.throws(
    () => selectRoute({ routes, preferred: "antigravity:gemini-default" }),
    /Selected model is unavailable/,
  );
  assert.equal((await log("authenticate")).length, 1);
});

test("ACP sends attachments, selects the advertised model and starts fresh for a missing session", async (t) => {
  const { provider, log } = await setup(t);
  const [, route] = await provider.routes();
  let visible = "";
  const result = await provider.run({
    route,
    agentSession: { chatId: "chat", cwd: null, sessionId: "missing", interactive: true },
    messages: [
      message("previous"),
      {
        ...message("next"),
        parts: [
          { type: "image", mimeType: "image/png", filename: "sample.png", data: "AA==" },
          { type: "pdf", mimeType: "application/pdf", filename: "sample.pdf", data: "AA==" },
          { type: "text_file", mimeType: "text/plain", filename: "sample.txt", text: "text" },
        ],
      },
    ],
    onDelta: (delta) => {
      visible += delta;
    },
  });
  assert.equal(visible, "ACP answer");
  assert.equal(result.content, visible);
  assert.ok(result.agentSessionId);
  assert.equal((await log("session/resume"))[0].params.sessionId, "missing");
  assert.equal((await log("session/set_config_option"))[0].params.value, "gemini/test");
  const [
    {
      params: { prompt },
    },
  ] = await log("session/prompt");
  assert.match(prompt[0].text, /"content":"previous"/);
  assert.deepEqual(
    prompt.slice(1).map((block) => block.type),
    ["text", "image", "resource", "text"],
  );
});

test("JAI chats resume after reopen, rehydrate after switching, and never retry a crashed prompt", async (t) => {
  const { provider, log, folder } = await setup(t);
  const [route] = await provider.routes();
  const other = { id: "test:other", provider: "test", model: "other" };
  const transport = createTransport({
    antigravity: provider,
    providers: [{ ids: ["test"], routes: async () => [other], run: async () => "other answer" }],
  });
  const open = () =>
    new FixtureChatEngine({
      dbPath: join(folder, "chat.sqlite"),
      retriever: null,
      transport,
      routers,
    });
  let engine = open();
  t.after(() => engine.close());
  assert.deepEqual(
    (await engine.allRoutes()).map((r) => r.id),
    [other.id],
    "delegated agents are offered only JAI models",
  );
  const chat = engine.createChat("ACP");
  await engine.send(chat.id, "first", route.id);
  await engine.whenIdle();
  await engine.close();
  engine = open();
  await engine.send(chat.id, "second", route.id);
  assert.deepEqual((await log("session/prompt"))[1].params.prompt, [
    { type: "text", text: "second" },
  ]);
  assert.equal((await log("session/resume")).length, 1);
  await engine.send(chat.id, "elsewhere", other.id);
  await engine.send(chat.id, "back", route.id);
  const history = (await log("session/prompt"))[2].params.prompt[0].text;
  assert.match(history, /"content":"elsewhere"/);
  assert.match(history, /"content":"other answer"/);
  assert.equal((await log("session/resume")).length, 1);
  await assert.rejects(engine.send(chat.id, "crash", route.id), /closed the connection/i);
  assert.equal((await log("session/prompt")).length, 4);
  await engine.send(chat.id, "after crash", route.id);
  assert.equal(
    (await log("session/resume")).length,
    2,
    "resume was attempted only before the crash",
  );
  assert.equal(engine.getChat(chat.id).messages.at(-1).content, "ACP answer");
});

test("forwards permission once and cancels a pending approval when the user stops", async (t) => {
  const controller = new AbortController();
  let show;
  let settle;
  const shown = new Promise((resolve) => {
    show = resolve;
  });
  const { provider, log } = await setup(t, {
    askPermission: async (request) => {
      assert.match(request.detail, /printf hello/);
      if (!settle) {
        settle = () => {};
        return true;
      }
      show();
      return new Promise((resolve) => {
        settle = resolve;
      });
    },
  });
  const [route] = await provider.routes();
  const input = { route, agentSession: { chatId: "one", cwd: null, interactive: true } };
  assert.equal(
    (await provider.run({ ...input, messages: [message("permission")] })).content,
    "allow",
  );
  await assert.rejects(
    provider.run({
      ...input,
      agentSession: { ...input.agentSession, interactive: false },
      messages: [message("permission")],
    }),
    /explicit user chat turn/,
  );
  const pending = provider.run({
    ...input,
    signal: controller.signal,
    messages: [message("cancel")],
  });
  await shown;
  controller.abort();
  settle(true);
  await assert.rejects(pending, { name: "AbortError" });
  const responses = (await log()).filter((entry) => entry.id === "permission");
  assert.deepEqual(
    responses.map((entry) => entry.result.outcome),
    [{ outcome: "selected", optionId: "allow" }, { outcome: "cancelled" }],
  );
  assert.equal((await log("session/cancel")).length, 1);
});

test("Google's access-disabled notice becomes a provider error and removes the route", async (t) => {
  const { provider, log, folder } = await setup(t);
  const transport = createTransport({ antigravity: provider });
  const [route] = await transport.routes();
  const engine = new FixtureChatEngine({
    dbPath: join(folder, "chat.sqlite"),
    retriever: null,
    transport,
  });
  t.after(() => engine.close());
  const { id } = engine.createChat("ACP");
  await assert.rejects(
    engine.send(id, "suspended", route.id),
    /^Error: Google has disabled Antigravity access for Google AI Pro\. Appeal at https:\/\/antigravity\.google\.com\/appeal\. Accounts tried: Google AI Pro \(access refused\)\.$/,
  );
  const [reply] = engine.getChat(id).messages.slice(-1);
  assert.equal(reply.status, "error");
  // Google's own notice is not shown as the reply: the error says it once.
  assert.equal(reply.content, "");
  assert.equal(
    engine.db.prepare("SELECT agent_session FROM chats WHERE id=?").get(id).agent_session,
    null,
  );
  assert.deepEqual(await transport.routes(), []);
  const [account] = await provider.listAccounts();
  assert.equal(account.connected, false);
  assert.match(account.detail, /appeal/);
  assert.equal((await log("session/prompt")).length, 1);
});

test("ACP permission details include an agent's earlier diff and reject an undisclosed command", async (t) => {
  const details = [];
  const { provider } = await setup(t, {
    askPermission: async ({ detail }) => {
      details.push(detail);
      return true;
    },
  });
  const [route] = await provider.routes();
  const input = { route, agentSession: { chatId: "one", cwd: null, interactive: true } };
  assert.equal(
    (await provider.run({ ...input, messages: [message("incomplete")] })).content,
    "reject",
  );
  assert.equal(
    (await provider.run({ ...input, messages: [message("missing edit target")] })).content,
    "reject",
  );
  assert.deepEqual(details, []);
  assert.equal((await provider.run({ ...input, messages: [message("edit")] })).content, "allow");
  assert.match(details[0], /example\.txt[\s\S]*Before:[\s\S]*old[\s\S]*After:[\s\S]*new/);
});

test("a saved agent pin or a background wake cannot start Antigravity", async (t) => {
  const { provider, log, folder } = await setup(t);
  const transport = createTransport({ antigravity: provider });
  const [route] = await transport.routes();
  const engine = new FixtureChatEngine({
    dbPath: join(folder, "chat.sqlite"),
    retriever: null,
    transport,
  });
  t.after(() => engine.close());
  const parent = engine.createChat("Parent");
  const child = engine.createChat("Child");
  engine.db
    .prepare(
      "UPDATE chats SET role='agent',parent_chat_id=?,preferred_route=?,brief='Read the brief',work_state='working' WHERE id=?",
    )
    .run(parent.id, route.id, child.id);
  engine.insertEvent(child.id, {
    kind: "agent_kickoff",
    sender: "engine",
    payload: { content: "Start." },
  });
  await assert.rejects(engine.wake(child.id), /Antigravity is available in ordinary chats/);
  await engine.whenIdle();
  const background = engine.createChat("Background");
  engine.setPreferredRoute(background.id, route.id);
  engine.insertEvent(background.id, {
    kind: "checkpoint",
    sender: "engine",
    payload: { content: "Continue the previous turn.", n: 1 },
  });
  await assert.rejects(engine.wake(background.id), /Antigravity requires a user message/);
  assert.equal((await log("session/prompt")).length, 0);
});

test("agy gets the tools' PATH and none of JAI's keys", async (t) => {
  const kept = {
    PATH: process.env.PATH,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
  };
  t.after(() => {
    for (const [name, value] of Object.entries(kept))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });
  Object.assign(process.env, {
    PATH: "/usr/bin:/bin",
    OPENAI_API_KEY: "fixture",
    ANTHROPIC_API_KEY: "fixture",
  });
  const { folder, provider } = await setup(t);
  await provider.routes();
  const env = JSON.parse(await readFile(join(folder, "env.json"), "utf8"));
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.ok(env.PATH.split(":").includes("/opt/homebrew/bin"));
  assert.equal(env.HOME, process.env.HOME);
});

const never = () => new AbortController().signal;

test("Google accounts: the Terminal's sign-in plus one folder each, named by plan", async (t) => {
  const { provider, folder, log } = await setup(t);
  let [terminal] = await provider.listAccounts();
  assert.deepEqual(
    { ...terminal },
    {
      id: "terminal",
      label: "Google AI Pro",
      keepsCliSignIn: true,
      connected: true,
      canSignOut: true,
      detail: "Antigravity CLI in Terminal",
    },
  );
  await provider.signIn(undefined, never());
  const listed = await provider.listAccounts();
  assert.deepEqual(
    listed.map((account) => [account.label, account.connected, account.keepsCliSignIn ?? false]),
    [
      ["Google AI Pro", true, true],
      ["Google AI Pro 2", true, false],
    ],
  );
  const added = listed[1];
  const folderOf = join(folder, "accounts", added.id);
  // Its sign-in stayed in its folder: the Terminal's Keychain sign-in was not written again.
  assert.ok((await readFile(join(folderOf, "connected"), "utf8")) === "");
  const routes = await provider.routes();
  assert.deepEqual([...new Set(routes.map((route) => route.profileId))], ["terminal", added.id]);
  const own = routes.find((route) => route.profileId === added.id);
  assert.equal(own.id, `antigravity:${added.id}:${own.model}`);
  assert.equal(own.account, "Google AI Pro 2");
  assert.equal(own.identity, `agy:${added.id}`);
  // A turn on the added account runs agy with that folder and the file token store.
  const result = await provider.run({
    route: own,
    agentSession: { chatId: "chat", cwd: null, interactive: true },
    messages: [message("hello")],
  });
  assert.equal(result.agentSessionId.startsWith(added.id + ":"), true);
  const [prompt] = await log("session/prompt");
  assert.equal(prompt.gemini, folderOf);
  const env = JSON.parse(await readFile(join(folder, "env.json"), "utf8"));
  assert.equal(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "1");
  // A session saved by the added account is not resumed on the Terminal's: it starts again.
  const terminalRoute = routes.find((route) => route.profileId === "terminal");
  const again = await provider.run({
    route: terminalRoute,
    agentSession: {
      chatId: "chat",
      cwd: null,
      sessionId: result.agentSessionId,
      interactive: true,
    },
    messages: [message("earlier"), message("hello")],
  });
  assert.equal(again.agentSessionId.startsWith("terminal:"), true);
  assert.equal((await log("session/resume")).length, 0);
  assert.equal((await log("session/prompt"))[1].gemini, null);

  // Removing the added account deletes its folder; the Terminal's sign-in is only hidden.
  await provider.removeAccount(added.id);
  await assert.rejects(readFile(join(folderOf, "connected")), { code: "ENOENT" });
  await provider.removeAccount("terminal");
  assert.deepEqual(await provider.listAccounts(), []);
  assert.ok(await readFile(join(folder, "connected"), "utf8").then(() => true));
  [terminal] = await provider.routes();
  assert.equal(terminal, undefined);
  await assert.rejects(
    provider.run({
      route: own,
      agentSession: { chatId: "chat", cwd: null, interactive: true },
      messages: [message("hello")],
    }),
    /This Google account was removed/,
  );
});

test("adding a Google account leaves nothing behind when it fails or does not stay apart", async (t) => {
  const { provider, folder } = await setup(t);
  const accountsDir = join(folder, "accounts");
  const folders = async () =>
    (await readdir(accountsDir).catch(() => [])).filter((name) => !name.startsWith("."));

  await writeFile(join(folder, "login-fails"), "");
  await assert.rejects(provider.signIn(undefined, never()), /did not finish/);
  assert.deepEqual(await folders(), []);
  await rm(join(folder, "login-fails"));

  // A token store shared by every folder: the empty-folder check finds it signed in.
  await writeFile(join(folder, "shared-store"), "");
  await assert.rejects(provider.signIn(undefined, never()), /could not keep this sign-in apart/);
  assert.deepEqual(await folders(), []);
  await rm(join(folder, "shared-store"));
  await rm(join(folder, "shared"), { recursive: true, force: true });

  // The sign-in wrote the Terminal's Keychain item.
  await writeFile(join(folder, "keychain-stamp"), "before");
  await writeFile(join(folder, "login-touches-keychain"), "");
  await assert.rejects(provider.signIn(undefined, never()), /Terminal sign-in changed/);
  assert.deepEqual(await folders(), []);
  await rm(join(folder, "login-touches-keychain"));

  const stopped = new AbortController();
  stopped.abort(new Error("Sign-in was cancelled."));
  await assert.rejects(provider.signIn(undefined, stopped.signal), /cancelled/);
  assert.deepEqual(await folders(), []);
  assert.equal((await provider.listAccounts()).length, 1);
});

test("signing a Google account back in never signs over a working sign-in", async (t) => {
  const { provider, log } = await setup(t);
  await provider.signIn("terminal", never());
  assert.equal((await log("authenticate").catch(() => [])).length, 0);
  await assert.rejects(provider.signIn("nope", never()), /no longer in JAI/);
});

test("Settings lists Google's accounts with the others and adds one through the shared sign-in", async (t) => {
  const { provider } = await setup(t);
  const transport = createTransport({ antigravity: provider });
  const auth = createSubscriptionAuth({ google: provider });
  await transport.signIn(auth, "antigravity");
  const rows = (await transport.subscriptionStatuses()).filter((row) => row.id === "antigravity");
  assert.deepEqual(
    rows.map(({ profileId, account, status, keepsCliSignIn, detail }) => ({
      terminal: profileId === "terminal",
      account,
      status,
      keepsCliSignIn,
      detail,
    })),
    [
      {
        terminal: true,
        account: "Google AI Pro",
        status: "connected",
        keepsCliSignIn: true,
        detail: "Antigravity CLI in Terminal",
      },
      {
        terminal: false,
        account: "Google AI Pro 2",
        status: "connected",
        keepsCliSignIn: undefined,
        detail: undefined,
      },
    ],
  );
});

test("an agy that ignores the switch is caught before it can sign the Terminal over", async (t) => {
  const { provider, folder, log } = await setup(t);
  await writeFile(join(folder, "ignores-switch"), "");
  await writeFile(join(folder, "keychain-stamp"), "before");
  await writeFile(join(folder, "login-touches-keychain"), "");
  await assert.rejects(provider.signIn(undefined, never()), /could not keep this sign-in apart/);
  assert.equal((await log("authenticate")).length, 0, "nothing was signed in");
  assert.equal(await readFile(join(folder, "keychain-stamp"), "utf8"), "before");
  assert.deepEqual(
    (await readdir(join(folder, "accounts")).catch(() => [])).filter(
      (name) => !name.startsWith("."),
    ),
    [],
  );
});

test("a chat pinned to a Google model stays on one account, turn after turn", async (t) => {
  const { provider } = await setup(t);
  await provider.signIn(undefined, never());
  const routes = await provider.routes();
  const model = routes[0].model;
  const lastUsed = new Map();
  let clock = 0;
  const picked = [];
  for (let turn = 0; turn < 4; turn++) {
    const { route } = selectRoute({
      routes,
      preferred: `antigravity:${model}`,
      quotaFor: (item) => ({ lastUsedAt: lastUsed.get(item.id) ?? 0 }),
    });
    lastUsed.set(route.id, ++clock);
    picked.push(route.profileId);
  }
  assert.deepEqual(picked, ["terminal", "terminal", "terminal", "terminal"]);
});

test("a reply that only begins like Google's suspension notice is shown in full", async (t) => {
  const { provider } = await setup(t);
  const [route] = await provider.routes();
  let visible = "";
  const result = await provider.run({
    route,
    agentSession: { chatId: "chat", cwd: null, interactive: true },
    messages: [message("almost notice")],
    onDelta: (delta) => {
      visible += delta;
    },
  });
  assert.equal(result.content, "\n⚠ This service has been disabled for maintenance until noon.");
  assert.equal(visible, result.content);
});

test("a reply that begins with the notice's words but goes on differently streams at once, so a failure keeps it", async (t) => {
  const { provider } = await setup(t);
  const [route] = await provider.routes();
  const deltas = [];
  await provider.run({
    route,
    agentSession: { chatId: "chat", cwd: null, interactive: true },
    messages: [message("disabled since")],
    onDelta: (delta) => deltas.push(delta),
  });
  assert.deepEqual(deltas, [
    "This service has been disabled since 2020, ",
    "so use the new API instead.",
  ]);
});

async function twoGoogleAccounts(t, { now } = {}) {
  const fixture = await setup(t);
  await fixture.provider.signIn(undefined, never());
  const [added] = (await fixture.provider.listAccounts()).filter((a) => a.id !== "terminal");
  const transport = createTransport({ antigravity: fixture.provider, ...(now ? { now } : {}) });
  const engine = new FixtureChatEngine({
    dbPath: join(fixture.folder, "chat.sqlite"),
    retriever: null,
    transport,
    routers,
  });
  t.after(() => engine.close());
  const [route] = await transport.routes();
  const picked = `antigravity:${route.model}`;
  return { ...fixture, added, engine, picked };
}

test("a picked Google model tries the user's other Google account in the same turn at a usage limit", async (t) => {
  const { folder, engine, picked, added, log } = await twoGoogleAccounts(t);
  await writeFile(join(folder, "limit"), "");
  const { id } = engine.createChat("Limit");
  await engine.send(id, "hello", picked);
  assert.equal(engine.getChat(id).messages.at(-1).content, "ACP answer");
  assert.deepEqual(
    (await log("session/prompt")).map((entry) => entry.gemini),
    [null, join(folder, "accounts", added.id)],
  );
  // The next turn does not try the limited account again.
  await engine.send(id, "again", picked);
  assert.equal((await log("session/prompt")).at(-1).gemini, join(folder, "accounts", added.id));
});

test("a suspended Google account hands the same turn to the user's other Google account", async (t) => {
  const { folder, engine, picked, added, log } = await twoGoogleAccounts(t);
  await writeFile(join(folder, "suspended-account"), "");
  const { id } = engine.createChat("Suspended");
  await engine.send(id, "hello", picked);
  const reply = engine.getChat(id).messages.at(-1);
  assert.equal(reply.content, "ACP answer");
  assert.deepEqual(
    (await log("session/prompt")).map((entry) => entry.gemini),
    [null, join(folder, "accounts", added.id)],
  );
});

test("when every Google account is used up the turn stops, and never on another model", async (t) => {
  const { folder, engine, picked, added } = await twoGoogleAccounts(t);
  await writeFile(join(folder, "limit"), "");
  await writeFile(join(folder, "accounts", added.id, "limit"), "");
  const { id } = engine.createChat("Both");
  await assert.rejects(engine.send(id, "hello", picked), /usage limit/i);
  assert.equal(engine.getChat(id).messages.at(-1).status, "error");
});

test("once agy has done something, a failure ends the turn instead of trying another account", async (t) => {
  const { folder, engine, picked, log } = await twoGoogleAccounts(t);
  await writeFile(join(folder, "limit"), "");
  const { id } = engine.createChat("Worked");
  await assert.rejects(engine.send(id, "tool then limit", picked), /usage limit/i);
  assert.deepEqual(
    (await log("session/prompt")).map((entry) => entry.gemini),
    [null],
  );
});

test("after a limited account's cooldown, the other Google account still resumes the chat's agy session", async (t) => {
  let clock = Date.now();
  const { folder, engine, picked, added, log } = await twoGoogleAccounts(t, { now: () => clock });
  const other = join(folder, "accounts", added.id);
  await writeFile(join(folder, "limit"), "");
  const { id } = engine.createChat("Cooldown");
  await engine.send(id, "first", picked);
  clock += 6 * 60_000;
  await engine.send(id, "second", picked);
  const prompts = (await log("session/prompt")).map((entry) => entry.gemini);
  // Turn one: the Terminal's account is limited, the added one answers. Turn two: the Terminal's is tried again after its cooldown.
  assert.deepEqual(prompts, [null, other, null, other]);
  const resumed = (await log("session/resume")).filter((entry) => entry.gemini === other);
  assert.equal(resumed.length, 1, "the added account resumed its own session on the second turn");
  assert.equal(engine.getChat(id).messages.at(-1).content, "ACP answer");
});

// The logging slot (docs/logging-slot-plan.md, step 3): each JSON-RPC message in both directions, with the agent's text chunks joined.
test("the turn's trace holds the ACP messages both ways, the agent's chunks joined into the text shown", async (t) => {
  const { provider } = await setup(t);
  const [, route] = await provider.routes();
  const events = [];
  let visible = "";
  await provider.run({
    route,
    agentSession: { chatId: "chat", cwd: null, interactive: true },
    messages: [message("hello")],
    onDelta: (delta) => {
      visible += delta;
    },
    trace: (e) => events.push(e),
  });
  const out = events.filter((e) => e.dir === "out").map((e) => e.message.method);
  assert.ok(
    out.includes("initialize") && out.includes("session/new") && out.includes("session/prompt"),
  );
  assert.ok(events.some((e) => e.dir === "in" && e.kind === "jsonrpc" && e.message.result));
  // One joined event per session's run of chunks: the run's own is the text shown (the fixture also sends another session's).
  assert.ok(events.some((e) => e.kind === "agent_message" && e.text === visible));
  assert.ok(
    !events.some((e) => e.message?.params?.update?.sessionUpdate === "agent_message_chunk"),
  );
});
