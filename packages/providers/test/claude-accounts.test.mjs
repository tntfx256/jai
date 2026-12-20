import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, copyFile, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FixtureChatEngine } from "../../engine/test/fixtures/engine.mjs";
import { legacyModelSelection } from "@jai/plugin-api/models";
import { createClaude } from "../src/claude.ts";
import { createTransport } from "../src/index.ts";
import { routers } from "@jai/router-plugin/routers";
import { createSubscriptionAuth } from "../src/subscription-auth.ts";

// Claude accounts as Settings and the transport see them: the Terminal's Claude Code sign-in, and one Claude Code folder per
// account JAI added, each with its own sign-in.
const terminal = {
  loggedIn: true,
  authMethod: "claude.ai",
  apiProvider: "firstParty",
  subscriptionType: "max",
  email: "terminal@example.test",
};
const second = { ...terminal, email: "second@example.test", subscriptionType: "pro" };
const user = { role: "user", content: "Hello" };

async function setup(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), "jai-claude-accounts-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const script = join(dir, "claude.mjs");
  await copyFile(new URL("fixtures/claude-cli.mjs", import.meta.url), script);
  await chmod(script, 0o700);
  await writeFile(join(dir, "config.json"), JSON.stringify({ auth: terminal, ...options }));
  await writeFile(join(dir, "log.jsonl"), "");
  const accountsHome = join(dir, "accounts");
  const claude = createClaude({ resolveCommand: async () => script, accountsHome });
  const log = async () =>
    (await readFile(join(dir, "log.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(JSON.parse);
  const folders = async () =>
    (await readdir(accountsHome).catch(() => [])).filter((name) => !name.startsWith("."));
  const auth = createSubscriptionAuth({ claude });
  return { dir, claude, log, folders, accountsHome, auth, transport: createTransport({ claude }) };
}

const signal = () => AbortSignal.timeout(10_000);

test("an added account has its own Claude Code folder, its own routes and its own calls", async (t) => {
  const options = { loginAs: second, holdLogin: true };
  const { dir, claude, log, folders, transport, auth } = await setup(t, options);
  // While its sign-in is open, the new folder is not an account yet. The sign-in is held open and listed once: listing on a
  // timer started a status check every few milliseconds, and under load those ran past the app's own time limit.
  const signingIn = auth.signIn("claude");
  try {
    const end = Date.now() + 10_000;
    while (!(await log()).some((entry) => entry.action === "login")) {
      assert.ok(Date.now() < end, "the sign-in did not open");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal((await folders()).length, 1);
    assert.equal((await claude.listAccounts()).length, 1);
  } finally {
    await writeFile(join(dir, "release"), "");
    await signingIn;
  }
  const [folder] = await folders();
  assert.match(folder, /^[0-9a-f-]{36}$/);
  const statuses = (await transport.subscriptionStatuses()).filter(({ id }) => id === "claude");
  assert.deepEqual(
    statuses.map(({ id, profileId, email, status, keepsCliSignIn, detail }) => ({
      id,
      profileId,
      email,
      status,
      keepsCliSignIn,
      detail,
    })),
    [
      {
        id: "claude",
        profileId: "terminal",
        email: "terminal@example.test",
        status: "connected",
        keepsCliSignIn: true,
        detail: "Claude Code in Terminal",
      },
      {
        id: "claude",
        profileId: folder,
        email: "second@example.test",
        status: "connected",
        keepsCliSignIn: undefined,
        detail: undefined,
      },
    ],
  );
  const routes = await transport.routes({ preferred: "claude:claude-sonnet-5-5" });
  const sonnet = routes.filter((route) => route.model === "claude-sonnet-5-5");
  assert.deepEqual(
    sonnet.map(({ id, profileId, account, identity }) => ({ id, profileId, account, identity })),
    [
      {
        id: "claude:terminal:claude-sonnet-5-5",
        profileId: "terminal",
        account: "terminal@example.test",
        identity: "claude-code:terminal",
      },
      {
        id: `claude:${folder}:claude-sonnet-5-5`,
        profileId: folder,
        account: "second@example.test",
        identity: `claude-code:${folder}`,
      },
    ],
  );
  assert.equal(await claude.run({ route: sonnet[1], chatPick: true, messages: [user] }), "Answer");
  assert.equal(await claude.run({ route: sonnet[0], chatPick: true, messages: [user] }), "Answer");
  const prints = (await log()).filter(({ type }) => type === "print");
  assert.deepEqual(
    prints.map(({ configDir }) => configDir?.split("/").at(-1) ?? null),
    [folder, null],
  );
  // The sign-in check before a call reads the same account.
  const checks = (await log()).filter(({ type, action }) => type === "auth" && action === "status");
  assert.ok(checks.some(({ configDir }) => configDir?.endsWith(folder)));
});

test("an add that does not finish, is not a subscription or is already listed leaves nothing behind", async (t) => {
  for (const [options, message] of [
    [{ loginFails: true }, /did not finish/],
    [
      { loginAs: { loggedIn: true, authMethod: "api_key", apiProvider: "firstParty" } },
      /Claude subscription/,
    ],
    [{ loginAs: terminal }, /terminal@example\.test is already in JAI/],
  ]) {
    const { claude, folders, log } = await setup(t, options);
    await assert.rejects(claude.signIn(undefined, signal()), message);
    assert.deepEqual(await folders(), []);
    const logouts = (await log()).filter(({ action }) => action === "logout");
    // Only the new folder is ever signed out, never the Terminal.
    assert.ok(logouts.every(({ configDir }) => configDir));
    assert.equal(logouts.length, options.loginFails ? 0 : 1);
  }
});

test("removing an added account signs its folder out; removing the Terminal account only hides it", async (t) => {
  const { claude, folders, log, accountsHome, transport } = await setup(t, { loginAs: second });
  await claude.signIn(undefined, signal());
  const [folder] = await folders();
  await claude.removeAccount(folder);
  assert.deepEqual(await folders(), []);
  const logouts = (await log()).filter(({ action }) => action === "logout");
  assert.deepEqual(
    logouts.map(({ configDir }) => configDir),
    [join(accountsHome, folder)],
  );
  await claude.removeAccount("terminal");
  assert.deepEqual(await claude.listAccounts(), []);
  assert.deepEqual(await transport.routes({ preferred: "claude:claude-sonnet-5-5" }), []);
  assert.equal((await log()).filter(({ action }) => action === "logout").length, 1);
  assert.deepEqual(
    (await transport.subscriptionStatuses()).filter(({ id }) => id === "claude"),
    [{ id: "claude", status: "signed-out", account: "Claude" }],
  );
  // An id that is not a listed account removes nothing.
  await claude.removeAccount("../../elsewhere");
  await assert.rejects(
    claude.run({
      route: {
        id: `claude:${folder}:claude-sonnet-5-5`,
        provider: "claude",
        model: "claude-sonnet-5-5",
        profileId: folder,
      },
      chatPick: true,
      messages: [user],
    }),
    { code: "ACCOUNT_REAUTH_REQUIRED", message: /was removed/ },
  );
});

test("only a missing sign-in is redone: a working, unreadable or non-subscription Terminal sign-in is left alone", async (t) => {
  const { claude, log } = await setup(t);
  await claude.signIn("terminal", signal());
  assert.equal((await log()).filter(({ action }) => action === "login").length, 0);
  const broken = await setup(t, { statusBroken: true });
  const [row] = await broken.claude.listAccounts();
  assert.deepEqual(
    { signInAvailable: row.signInAvailable, detail: row.detail, connected: row.connected },
    { signInAvailable: false, detail: "Could not check this sign-in", connected: false },
  );
  await assert.rejects(broken.claude.signIn("terminal", signal()), /Could not check/);
  assert.equal((await broken.log()).filter(({ action }) => action === "login").length, 0);
  // An added account that was signed out elsewhere signs back in with its email, in its own folder.
  const added = await setup(t, { loginAs: second });
  await added.claude.signIn(undefined, signal());
  const [folder] = await added.folders();
  await rm(join(added.accountsHome, folder, "fixture-auth.json"));
  await added.claude.signIn(folder, signal());
  const relogin = (await added.log()).filter(({ action }) => action === "login").at(-1);
  assert.equal(relogin.configDir, join(added.accountsHome, folder));
  const other = await setup(t, {
    auth: { loggedIn: true, authMethod: "console", apiProvider: "firstParty" },
  });
  await assert.rejects(other.claude.signIn("terminal", signal()), /without a Claude subscription/);
  const status = (await other.transport.subscriptionStatuses()).find(({ id }) => id === "claude");
  assert.equal(status.signInAvailable, false);
  assert.equal((await other.log()).filter(({ action }) => action === "login").length, 0);
});

test("without Claude Code installed, Settings says to install it and offers no sign-in", async () => {
  const transport = createTransport({
    claude: createClaude({ resolveCommand: async () => undefined }),
  });
  assert.deepEqual(
    (await transport.subscriptionStatuses()).filter(({ id }) => id === "claude"),
    [
      {
        id: "claude",
        status: "unavailable",
        signInAvailable: false,
        detail: "Install or update Claude Code to use your subscription in JAI.",
      },
    ],
  );
});

test("a chat on a Claude model moves to its other Claude account on a usage limit before any text, and not after", async (t) => {
  const reset = Math.floor(Date.now() / 1000) + 600;
  const { claude, folders, log, dir, transport } = await setup(t, {
    loginAs: second,
    quotaFirst: { status: "rejected", resetsAt: reset },
  });
  await claude.signIn(undefined, signal());
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "store.sqlite"),
    transport,
    routers,
    retriever: null,
  });
  t.after(() => engine.close());
  const chat = engine.createChat("Two accounts");
  engine.setPreferredRoute(chat.id, "claude:claude-sonnet-5-5");
  const result = await engine.send(chat.id, "Hello", "claude:claude-sonnet-5-5");
  assert.equal(result.messages.at(-1).content, "Answer");
  const prints = (await log()).filter(({ type }) => type === "print");
  assert.equal(prints.length, 2);
  assert.notEqual(prints[0].configDir, prints[1].configDir);
  const [folder] = await folders();
  assert.ok(prints.some(({ configDir }) => configDir?.endsWith(folder)));
  // Automatic and agents still never reach Claude.
  assert.deepEqual(await engine.allRoutes(), []);
  await assert.rejects(engine.send(chat.id, "Automatic only", "automatic"));
  assert.equal((await log()).filter(({ type }) => type === "print").length, 2);

  // Once text was shown, the same limit ends the turn on its account.
  const late = await setup(t, { loginAs: second, failure: "usage limit reached" });
  await late.claude.signIn(undefined, signal());
  const lateEngine = new FixtureChatEngine({
    dbPath: join(late.dir, "store.sqlite"),
    transport: late.transport,
    routers,
    retriever: null,
  });
  t.after(() => lateEngine.close());
  const lateChat = lateEngine.createChat("Late");
  await assert.rejects(lateEngine.send(lateChat.id, "Hello", "claude:claude-sonnet-5-5"));
  assert.equal((await late.log()).filter(({ type }) => type === "print").length, 1);
});

test("a Claude route saved before accounts still names its model", () => {
  assert.equal(legacyModelSelection("claude:cli:claude-opus-5-5"), "claude:claude-opus-5-5");
});
