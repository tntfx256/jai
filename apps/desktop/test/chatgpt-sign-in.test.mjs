import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { buildPlugin } from "@jai/plugin-store/archive";
import { fixture, fixtureFiles, namespace } from "../../../packages/plugin-store/test/fixtures.mjs";
import { pluginSecretStore } from "../src/plugin-secret-store.ts";
import { admission, reviewedHost } from "./fixtures/reviewed-host.mjs";
import { chatGPTService } from "./fixtures/chatgpt-service.mjs";

// The ChatGPT plugin's new sign-in, in the real host with a real plugin process, against a server on this Mac. It runs as a Skills
// plugin so it needs no model review: `skills.describe` is the call that uses the account, as a chat's model request will.
const root = fileURLToPath(new URL("../../../", import.meta.url));

async function bundle(origin) {
  const { outputFiles, metafile } = await build({
    stdin: {
      contents: `
import { appendFileSync, existsSync, readFileSync, unlinkSync } from "node:fs";
import { definePlugin } from "./packages/plugin-api/src/runtime.ts";
import { chatGPTSignIn, SIGN_IN_HOST_METHODS } from "./plugins/jai/chatgpt/src/sign-in.ts";
import { createChatGPT } from "./packages/providers/src/chatgpt.ts";
const fake = (url, init) => fetch(${JSON.stringify(origin)} + new URL(url).pathname, init);
const signIn = chatGPTSignIn({ fetch: fake });
const yes = () => true;
async function ask(what, context) {
  const accounts = signIn.accounts(context);
  if (what === "models") {
    const routes = await createChatGPT({ fetch: fake, accounts }).routes({ signal: context.signal });
    return routes.map((route) => route.model);
  }
  const account = (await accounts.list()).find((item) => item.inUse);
  if (!account) return "no account";
  return accounts.accessToken(account.id, account, context.signal);
}
export const activate = definePlugin({
  version: 1,
  hostMethods: SIGN_IN_HOST_METHODS,
  methods: {
    ...signIn.methods,
    "skills.describe": {
      args: yes,
      result: yes,
      run: async (_args, context) => {
        // JAI also calls this by itself, when there is nothing to do.
        if (!existsSync("ask.txt")) return {};
        const { what, number } = JSON.parse(readFileSync("ask.txt", "utf8"));
        unlinkSync("ask.txt");
        let answer;
        try {
          answer = { value: await ask(what, context) };
        } catch (error) {
          answer = { error: error.message, code: error.code };
        }
        appendFileSync("answers.jsonl", JSON.stringify({ ...answer, number }) + "\\n");
        return {};
      },
    },
    "skills.select": { args: yes, result: yes, run: () => [] },
  },
});`,
      resolveDir: root,
      loader: "ts",
    },
    platform: "node",
    format: "esm",
    bundle: true,
    write: false,
    metafile: true,
    logLevel: "silent",
  });
  return { code: outputFiles[0].contents, inputs: Object.keys(metafile.inputs) };
}

async function setup(t) {
  const service = await chatGPTService(t);
  const manifest = fixture();
  manifest.name = "chatgpt";
  Object.assign(manifest.extensions[namespace], {
    id: "example/chatgpt",
    apiVersion: "^1.1.0",
    label: "Plan sign in",
    kinds: ["skills"],
    choices: [{ kind: "skills", tag: "workspace@2" }],
    operations: [],
    settings: [],
    signIn: { title: "ChatGPT account", needed: true },
  });
  const files = fixtureFiles(manifest);
  const { code, inputs } = await bundle(service.origin);
  files.set(`${namespace}/entry.mjs`, code);
  const jai = await reviewedHost(t, {
    signIn: {
      confirm: async () => true,
      openExternal: (url) => void service.browser(url).catch(() => {}),
    },
  });
  await jai.open();
  await jai.install(await buildPlugin(files, admission));
  const lineage = () => jai.lineage("example/chatgpt");
  const folder = () => join(jai.profile, "plugins-data", lineage());
  const account = (request) => jai.host().pluginAccount(lineage(), request);
  const answers = async () => {
    const file = join(folder(), "answers.jsonl");
    if (!existsSync(file)) return [];
    return (await readFile(file, "utf8")).trim().split("\n").map(JSON.parse);
  };
  let asked = 0;
  /** One chat's call into the plugin. Resolves to what the plugin answered. */
  async function ask(what, { chat = "one", signal } = {}) {
    const number = ++asked;
    await writeFile(join(folder(), "ask.txt"), JSON.stringify({ what, number }));
    const lease = jai.host().runtime.supervisor.acquire("example/chatgpt");
    try {
      await lease.call(
        "skills.describe",
        { tag: "workspace@2" },
        { chatId: chat, ownerChatId: chat, turnId: `turn-${chat}`, permissions: new Set() },
        signal ? { signal } : {},
      );
    } finally {
      lease.release();
    }
    const { number: _number, ...answer } = (await answers()).find((a) => a.number === number);
    return answer;
  }
  return {
    ...jai,
    service,
    inputs,
    ask,
    /** A call that was made has reached the plugin's own code. */
    async running() {
      while (existsSync(join(folder(), "ask.txt")))
        await new Promise((resolve) => setImmediate(resolve));
    },
    token: async (options) => (await ask("token", options)).value,
    list: () => account({ kind: "list" }),
    signIn: (id = null) => account({ kind: "signIn", id }),
    use: (id) => account({ kind: "use", id }),
    signOut: (id) => account({ kind: "signOut", id }),
  };
}
/** Signed in with a pass that needs a renewal before the next request. */
async function expiring(t) {
  const jai = await setup(t);
  jai.service.lifetime = 30;
  jai.service.earliest = -10;
  await jai.signIn();
  jai.service.lifetime = 3600;
  return jai;
}
const labels = async (jai) => (await jai.list()).map(({ label, inUse }) => [label, inUse]);

test("ChatGPT signs in, renews, replaces a rejected pass, uses two accounts and signs out", async (t) => {
  const jai = await setup(t);
  assert.deepEqual(await jai.list(), []);
  // OpenAI allows a forced renewal of this pass at once.
  jai.service.earliest = -10;
  assert.deepEqual(await jai.signIn(), { signedIn: true });
  assert.deepEqual(await labels(jai), [["ada@fixture.example · 1", true]]);
  // A new client's ID came back in the answer, the first pass lacked the plan and the second consent gave it.
  const [first, second] = jai.service.authorize;
  assert.equal(first.origin + first.pathname, "https://auth.openai.com/api/accounts/authorize");
  assert.equal(first.searchParams.get("client_id"), "dynamic_agent_client");
  assert.equal(first.searchParams.get("agent_name_hint"), "JAI");
  assert.match(first.searchParams.get("ext_agent_host_id"), /^urn:uuid:[a-f0-9-]{36}$/);
  assert.equal(
    first.searchParams.get("scope"),
    "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
  );
  assert.match(
    first.searchParams.get("redirect_uri"),
    /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/,
  );
  assert.equal(first.searchParams.get("prompt"), null);
  assert.equal(second.searchParams.get("prompt"), "consent");
  assert.match(second.searchParams.get("client_id"), /^client-/);
  assert.ok(second.searchParams.get("id_token_hint"));
  assert.notEqual(first.searchParams.get("nonce"), second.searchParams.get("nonce"));
  const ada = (await jai.list())[0].id;

  const pass = await jai.token();
  assert.equal(pass, jai.service.last.access_token);
  assert.equal(jai.service.renewed, 0);
  // The service turns the pass away: it is renewed once and the list is read with the new one.
  jai.service.rejected.add(pass);
  assert.deepEqual(await jai.ask("models"), { value: ["gpt-fixture"] });
  assert.equal(jai.service.renewed, 1);
  assert.deepEqual(jai.service.listed, [pass, jai.service.last.access_token]);

  jai.service.person = "bob";
  await jai.signIn();
  // The account in use changes only when the person says so.
  assert.deepEqual(await labels(jai), [
    ["ada@fixture.example · 1", true],
    ["bob@fixture.example · 2", false],
  ]);
  const bob = (await jai.list())[1].id;
  await jai.use(bob);
  const bobs = await jai.token();
  // Both stay after a restart, each with its own pass, and no key is on disk in the clear.
  await jai.open();
  assert.equal(await jai.token(), bobs);
  for (const name of await jai.keyFiles()) {
    const text = await readFile(join(jai.profile, "plugin-secrets", name), "utf8");
    assert.doesNotMatch(text, /renewal-|pass-/);
  }
  await jai.use(ada);
  assert.equal(await jai.token(), jai.service.listed.at(-1));

  assert.deepEqual(await jai.signOut(ada), { told: true });
  assert.deepEqual(await labels(jai), [["bob@fixture.example · 2", true]]);
  assert.equal(await jai.token(), bobs);
  assert.deepEqual(await jai.signOut(bob), { told: true });
  assert.deepEqual(await jai.list(), []);
  assert.deepEqual(await jai.ask("token"), { value: "no account" });
});

test("two chats renewing together share one renewal", async (t) => {
  const jai = await expiring(t);
  const held = jai.service.hold();
  const one = jai.token({ chat: "one" });
  await held.asked;
  const two = jai.token({ chat: "two" });
  await jai.running();
  held.release();
  const passes = await Promise.all([one, two]);
  assert.equal(jai.service.renewed, 1);
  assert.deepEqual(passes, Array(2).fill(jai.service.last.access_token));
});

test("a chat stopped in the middle of a renewal loses nothing", async (t) => {
  const jai = await expiring(t);
  const held = jai.service.hold();
  const stop = new AbortController();
  const stopped = assert.rejects(jai.token({ signal: stop.signal }));
  await held.asked;
  stop.abort();
  await stopped;
  held.release();
  // OpenAI changed the pass all the same: the next call has it, asks for no other, and saves it.
  const pass = await jai.token();
  assert.equal(pass, jai.service.last.access_token);
  assert.equal(jai.service.renewed, 1);
  await jai.open();
  assert.equal(await jai.token(), pass);
  assert.equal(jai.service.renewed, 1);
});

test("a stop between two parts leaves the old sign-in whole, and the new one is saved later", async (t) => {
  const jai = await setup(t);
  jai.service.earliest = -10;
  await jai.signIn();
  const old = jai.service.last.access_token;
  // The host's own key store, which can hold the second key written after `arm`.
  let count = Infinity;
  let held;
  const turn = (text) => [...text].reverse().join("");
  const store = pluginSecretStore(jai.profile, {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (text) => Buffer.from(turn(text)),
    decryptStringAsync: async (bytes) => ({ result: turn(bytes.toString()) }),
  });
  const secrets = {
    ...store,
    async set(key, value, check) {
      if (++count === 2) {
        held.arrived.resolve();
        await held.gate.promise;
      }
      return store.set(key, value, check);
    },
  };
  await jai.open({ secrets });
  /** A forced renewal whose chat is stopped after the first part of the new sign-in is written. */
  const stopBetweenParts = async () => {
    held = { arrived: Promise.withResolvers(), gate: Promise.withResolvers() };
    count = 0;
    jai.service.rejected.add(old);
    const stop = new AbortController();
    const stopped = assert.rejects(jai.ask("models", { signal: stop.signal }));
    await held.arrived.promise;
    stop.abort();
    await stopped;
    held.gate.resolve();
    count = Infinity;
  };

  // JAI quits before the next call, so what was in memory is gone. The old sign-in is read whole.
  await stopBetweenParts();
  await jai.open({ secrets });
  assert.equal(await jai.token(), old);
  assert.equal((await jai.list()).length, 1);

  // This time the plugin goes on living: the next call saves what it kept, and no second renewal runs.
  await jai.signIn((await jai.list())[0].id);
  const again = jai.service.last.access_token;
  jai.service.rejected.add(again);
  const renewals = jai.service.renewed;
  held = { arrived: Promise.withResolvers(), gate: Promise.withResolvers() };
  count = 0;
  const stop = new AbortController();
  const stopped = assert.rejects(jai.ask("models", { signal: stop.signal }));
  await held.arrived.promise;
  stop.abort();
  await stopped;
  held.gate.resolve();
  count = Infinity;
  const pass = await jai.token();
  assert.notEqual(pass, again);
  assert.equal(pass, jai.service.last.access_token);
  assert.equal(jai.service.renewed, renewals + 1);
  await jai.open({ secrets });
  assert.equal(await jai.token(), pass);
});

test("a sign-out during a renewal keeps no key, and a refused renewal takes the account out of use", async (t) => {
  const jai = await expiring(t);
  const [{ id }] = await jai.list();
  const held = jai.service.hold();
  const renewal = jai.ask("token");
  await held.asked;
  await jai.signOut(id);
  held.release();
  assert.equal((await renewal).code, "ACCOUNT_REAUTH_REQUIRED");
  assert.deepEqual(await jai.list(), []);
  // Only the computer's ID and the list of accounts are left.
  assert.equal((await jai.keyFiles()).length, 2);

  jai.service.lifetime = 30;
  await jai.signIn();
  jai.service.refuse = true;
  assert.equal((await jai.ask("token")).code, "ACCOUNT_REAUTH_REQUIRED");
  assert.deepEqual(await labels(jai), [["ada@fixture.example · 1", false]]);
  await jai.open();
  assert.deepEqual(await jai.ask("token"), { value: "no account" });
  jai.service.refuse = false;
  jai.service.lifetime = 3600;
  const [account] = await jai.list();
  await jai.signIn(account.id);
  assert.deepEqual(await labels(jai), [["ada@fixture.example · 1", true]]);
});

test("a renewal that answers for another account, or is not signed by OpenAI, is not saved", async (t) => {
  const jai = await expiring(t);
  jai.service.identity = (claims) => (claims.sub = "id-bob");
  assert.match((await jai.ask("token")).error, /different account/);
  jai.service.identity = null;
  // The service used up the old renewal, so the account is signed out by the next one, and signs in again.
  assert.equal((await jai.ask("token")).code, "ACCOUNT_REAUTH_REQUIRED");
  jai.service.lifetime = 30;
  await jai.signIn((await jai.list())[0].id);
  jai.service.forge = true;
  assert.match((await jai.ask("token")).error, /identity validation failed/);
});

test("a sign-in that is not OpenAI's, or gives no plan, saves no account", async (t) => {
  const jai = await setup(t);
  jai.service.forge = true;
  await assert.rejects(jai.signIn());
  jai.service.forge = false;
  for (const wrong of [
    (claims) => (claims.iss = "https://elsewhere.example"),
    (claims) => (claims.aud = "another-client"),
    (claims) => (claims.nonce = "another-nonce"),
    (claims) => (claims.exp = 1),
  ]) {
    jai.service.identity = wrong;
    await assert.rejects(jai.signIn());
  }
  jai.service.identity = null;
  jai.service.noPlan = true;
  await assert.rejects(jai.signIn());
  assert.deepEqual(await jai.list(), []);
  jai.service.noPlan = false;
  await jai.signIn();
  const [{ id }] = await jai.list();
  // Signing in again to one account takes no other.
  jai.service.person = "bob";
  const pass = await jai.token();
  await assert.rejects(jai.signIn(id));
  assert.equal(await jai.token(), pass);
  assert.deepEqual(await labels(jai), [["ada@fixture.example · 1", true]]);
});

test("the new sign-in does not use JAI's ChatGPT account code", async (t) => {
  const jai = await setup(t);
  assert.ok(jai.inputs.some((input) => input.endsWith("chatgpt/src/sign-in.ts")));
  assert.ok(!jai.inputs.some((input) => /chatgpt-accounts|account-auth/.test(input)));
  const source = await readFile(join(root, "plugins/jai/chatgpt/src/sign-in.ts"), "utf8");
  assert.doesNotMatch(source, /from\s+["'][^"']*(?:account-auth|chatgpt-accounts)/);
});
