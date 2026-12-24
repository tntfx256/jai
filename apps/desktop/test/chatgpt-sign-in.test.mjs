import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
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

async function bundle(origin, options) {
  const { outputFiles, metafile } = await build({
    stdin: {
      contents: `
import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { definePlugin } from "./packages/plugin-api/src/runtime.ts";
import { chatGPTSignIn, SIGN_IN_HOST_METHODS } from "./plugins/jai/chatgpt/src/sign-in.ts";
import { createChatGPT } from "./packages/providers/src/chatgpt.ts";
const fake = async (url, init) => {
  const { pathname } = new URL(url);
  const response = await fetch(${JSON.stringify(origin)} + pathname, init);
  if (pathname === "/jwks") {
    const json = response.json.bind(response);
    response.json = async () => {
      const keys = await json();
      // What follows the keys runs before the plugin reads another message.
      writeFileSync("keys-read", "");
      return keys;
    };
  }
  return response;
};
// An hour passes when the test says so.
const now = () => Date.now() + (existsSync("later") ? 3_600_000 : 0);
const signIn = chatGPTSignIn({ fetch: fake, now, ...${JSON.stringify(options)} });
const yes = () => true;
/** The call's own host, with marks that tell the test how far the plugin has come. */
function watched(context, state) {
  return {
    ...context,
    host: {
      call: async (name, value) => {
        const reading = name === "secrets.get";
        const reply = context.host.call(name, value);
        if (reading && value.key === "accounts") writeFileSync("index-asked", "");
        if (reading && state.renewing && value.key === "sign-in") writeFileSync("loading", "");
        const result = await reply;
        // The last part of a sign-in was read for a pass: nothing but this process's own steps is left before the renewal.
        if (reading && state.renewing && value.key.endsWith("/1"))
          appendFileSync("reached", "x\\n");
        return result;
      },
    },
  };
}
async function ask(what, context) {
  const state = { renewing: false };
  const accounts = signIn.accounts(watched(context, state));
  if (what === "models") {
    const routes = await createChatGPT({ fetch: fake, accounts }).routes({ signal: context.signal });
    return routes.map((route) => route.model);
  }
  const account = (await accounts.list()).find((item) => item.inUse);
  if (!account) return "no account";
  if (what === "other-subject")
    return accounts.accessToken(account.id, { ...account, subject: "id-other" }, context.signal);
  if (what === "old-revision")
    return accounts.accessToken(
      account.id,
      { ...account, revision: account.revision - 1 },
      context.signal,
    );
  if (what === "token-later") {
    writeFileSync("listed", "");
    while (!existsSync("go")) await new Promise((resolve) => setImmediate(resolve));
  }
  state.renewing = true;
  const pass = await accounts.accessToken(account.id, account, context.signal);
  if (what !== "turned-away") return pass;
  return accounts.accessToken(account.id, account, context.signal, { rejected: pass });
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

async function setup(t, options = {}) {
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
  const { code, inputs } = await bundle(service.origin, options);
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
  /** Waits for a mark the plugin writes. */
  async function mark(name, lines = 0) {
    const file = join(folder(), name);
    while (
      !existsSync(file) ||
      (lines && (await readFile(file, "utf8")).split("\n").length <= lines)
    )
      await new Promise((resolve) => setImmediate(resolve));
  }
  /** Every saved key, read with the key store's own turned-around text. */
  const saved = async () => {
    const directory = join(jai.profile, "plugin-secrets");
    const names = await readdir(directory);
    return Promise.all(
      names.map(async (name) => ({
        file: join(directory, name),
        text: turn(await readFile(join(directory, name), "utf8")),
      })),
    );
  };
  return {
    ...jai,
    service,
    inputs,
    ask,
    mark,
    saved,
    unmark: (name) => rm(join(folder(), name), { force: true }),
    release: (name) => writeFile(join(folder(), name), ""),
    needs: async () =>
      (await jai.host().marketplace.listInstalledForReview()).lineages.find(
        (item) => item.id === "example/chatgpt",
      ).needs,
    /**
     * Starts JAI again with a key store that can hold one operation. `hold(n)` holds the n-th write from now on, or the n-th read
     * with `"get"`: `arrived` settles when it is there, and `release` lets it go on.
     */
    async slowStore() {
      const store = pluginSecretStore(jai.profile, {
        isAsyncEncryptionAvailable: async () => true,
        encryptStringAsync: async (text) => Buffer.from(turn(text)),
        decryptStringAsync: async (bytes) => ({ result: turn(bytes.toString()) }),
      });
      let held;
      const wait = async (kind) => {
        if (held?.kind !== kind || --held.count !== 0) return;
        const { arrived, gate } = held;
        arrived.resolve();
        await gate.promise;
      };
      await jai.open({
        secrets: {
          async get(key, check) {
            await wait("get");
            return store.get(key, check);
          },
          async set(key, value, check) {
            await wait("write");
            return store.set(key, value, check);
          },
          async delete(key, check) {
            await wait("write");
            return store.delete(key, check);
          },
        },
      });
      return (count, kind = "write") => {
        const arrived = Promise.withResolvers();
        const gate = Promise.withResolvers();
        held = { count, kind, arrived, gate };
        return { arrived: arrived.promise, release: () => gate.resolve() };
      };
    },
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
const turn = (text) => [...text].reverse().join("");
/** Signed in with a pass that needs a renewal before the next request. */
async function expiring(t, passLength = 20_000) {
  const jai = await setup(t);
  jai.service.passLength = passLength;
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
  // Both chats have read the account and reached the one renewal that runs.
  await jai.mark("reached", 2);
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
  const hold = await jai.slowStore();
  /** A forced renewal whose chat is stopped after the first part of the new sign-in is written. */
  const stopBetweenParts = async (rejected) => {
    const held = hold(2);
    jai.service.rejected.add(rejected);
    const stop = new AbortController();
    const stopped = assert.rejects(jai.ask("models", { signal: stop.signal }));
    await held.arrived;
    stop.abort();
    await stopped;
    held.release();
  };

  // JAI quits before the next call, so what was in memory is gone. The old sign-in is read whole.
  await stopBetweenParts(old);
  await jai.slowStore();
  assert.equal(await jai.token(), old);
  assert.equal((await jai.list()).length, 1);

  // This time the plugin goes on living: the next call saves what it kept, and no second renewal runs.
  const holdAgain = await jai.slowStore();
  await jai.signIn((await jai.list())[0].id);
  const again = jai.service.last.access_token;
  const renewals = jai.service.renewed;
  const held = holdAgain(2);
  jai.service.rejected.add(again);
  const stop = new AbortController();
  const stopped = assert.rejects(jai.ask("models", { signal: stop.signal }));
  await held.arrived;
  stop.abort();
  await stopped;
  held.release();
  const pass = await jai.token();
  assert.notEqual(pass, again);
  assert.equal(pass, jai.service.last.access_token);
  assert.equal(jai.service.renewed, renewals + 1);
  await jai.open();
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

test("a renewal that outlives a sign-out is not written by the sign-in of another account", async (t) => {
  // One part, so the chat has read all of it before JAI deletes it.
  const jai = await expiring(t, 10);
  const [{ id }] = await jai.list();
  const hold = await jai.slowStore();
  const renewal = jai.service.hold();
  const stop = new AbortController();
  const chat = assert.rejects(jai.ask("token-later", { signal: stop.signal }));
  await jai.mark("listed");
  // The plugin has forgotten the account and reads its list; JAI has not yet deleted the keys.
  const held = hold(1, "get");
  const signedOut = jai.signOut(id);
  await held.arrived;
  await jai.release("go");
  await jai.mark("loading");
  held.release();
  await signedOut;
  await renewal.asked;
  stop.abort();
  await chat;
  await jai.unmark("keys-read");
  renewal.release();
  await jai.mark("keys-read");
  jai.service.person = "bob";
  jai.service.lifetime = 3600;
  await jai.signIn();
  assert.deepEqual(await labels(jai), [["bob@fixture.example · 1", true]]);
  for (const { text } of await jai.saved()) assert.doesNotMatch(text, /ada@fixture|id-ada/);
});

/** Only the computer's ID and the list of accounts, which names none. */
async function assertNoAccountKey(jai) {
  for (const { text } of await jai.saved()) {
    assert.match(text, /^(urn:uuid:|\{"(revision|unfinished)")/);
    assert.doesNotMatch(text, /client-/);
  }
}

test("a first sign-in stopped before any write leaves no account and, after the next call, no key", async (t) => {
  const jai = await setup(t);
  const hold = await jai.slowStore();
  // The computer's ID is written once, before the browser.
  const consent = jai.service.holdConsent();
  const first = jai.signIn();
  await consent.asked;
  jai.host().cancelSignIn();
  await first;
  consent.release();
  let stops = 0;
  for (let write = 1; ; write++) {
    const held = hold(write);
    const signingIn = jai.signIn();
    const at = await Promise.race([held.arrived.then(() => "held"), signingIn.then(() => "done")]);
    if (at === "done") break;
    jai.host().cancelSignIn();
    assert.deepEqual(await signingIn, { signedIn: false });
    held.release();
    stops++;
    assert.deepEqual(await jai.list(), [], `write ${write}`);
    assert.equal(await jai.needs(), "sign-in", `write ${write}`);
    await assertNoAccountKey(jai);
  }
  // The name, two parts, the pointer and the list.
  assert.equal(stops, 5);
  assert.equal((await jai.list()).length, 1);
});

test("signing in again, stopped before any write, keeps the account and its pass", async (t) => {
  const jai = await setup(t);
  await jai.signIn();
  const hold = await jai.slowStore();
  const [before] = await jai.list();
  let stops = 0;
  for (let write = 1; ; write++) {
    const held = hold(write);
    const signingIn = jai.signIn(before.id);
    const at = await Promise.race([held.arrived.then(() => "held"), signingIn.then(() => "done")]);
    if (at === "done") break;
    jai.host().cancelSignIn();
    assert.deepEqual(await signingIn, { signedIn: false });
    held.release();
    stops++;
    assert.deepEqual(await jai.list(), [before], `write ${write}`);
    assert.equal(typeof (await jai.token()), "string", `write ${write}`);
    assert.equal(await jai.needs(), null, `write ${write}`);
  }
  // Two parts and the pointer at least.
  assert.ok(stops >= 3, `${stops} stops`);
  assert.deepEqual(await jai.list(), [before]);
});

test("a clean-up stopped before any write is finished by a later call", async (t) => {
  const jai = await setup(t);
  const hold = await jai.slowStore();
  // Stopped before the last write: the whole sign-in is saved, and the account is only named.
  const last = hold(6);
  const signingIn = jai.signIn();
  await last.arrived;
  jai.host().cancelSignIn();
  await signingIn;
  last.release();
  let stops = 0;
  for (let write = 1; ; write++) {
    const held = hold(write);
    const stop = new AbortController();
    const call = jai.ask("token", { signal: stop.signal });
    const at = await Promise.race([held.arrived.then(() => "held"), call.then(() => "done")]);
    if (at === "done") break;
    stop.abort();
    await assert.rejects(call);
    held.release();
    stops++;
  }
  // Two parts, the pointer and the list.
  assert.equal(stops, 4);
  assert.deepEqual(await jai.list(), []);
  assert.equal(await jai.needs(), "sign-in");
  await assertNoAccountKey(jai);
});

test("a call during a sign-in does not clean up what it is writing", async (t) => {
  const jai = await setup(t);
  const hold = await jai.slowStore();
  // The computer's ID, the name and the first part are written; the second part waits.
  const held = hold(4);
  const signingIn = jai.signIn();
  await held.arrived;
  await jai.unmark("index-asked");
  const chat = jai.ask("token");
  await jai.mark("index-asked");
  held.release();
  assert.deepEqual(await signingIn, { signedIn: true });
  await chat;
  assert.equal((await jai.list()).length, 1);
  assert.equal(await jai.token(), jai.service.last.access_token);
});

test("redirects are refused at every address", async (t) => {
  const jai = await setup(t);
  for (const path of ["/.well-known/openid-configuration", "/oauth/token", "/jwks"]) {
    jai.service.redirect = path;
    await assert.rejects(jai.signIn(), path);
  }
  jai.service.redirect = null;
  assert.deepEqual(await jai.signIn(), { signedIn: true });
});

test("metadata of another issuer, or with an endpoint elsewhere, is refused", async (t) => {
  const jai = await setup(t);
  for (const wrong of [
    (found) => (found.issuer = "https://elsewhere.example"),
    (found) => (found.authorization_endpoint = "https://elsewhere.example/api/accounts/authorize"),
    (found) => (found.token_endpoint = "https://elsewhere.example/oauth/token"),
    (found) => (found.jwks_uri = "https://elsewhere.example/jwks"),
    (found) => (found.token_endpoint = "https://a:b@auth.openai.com/oauth/token"),
  ]) {
    jai.service.metadata = wrong;
    await assert.rejects(jai.signIn(), String(wrong));
  }
  jai.service.metadata = null;
  assert.deepEqual(await jai.signIn(), { signedIn: true });
});

test("a service that does not answer is given up on", { timeout: 40_000 }, async (t) => {
  const jai = await setup(t, { deadlineMs: 500 });
  for (const path of ["/.well-known/openid-configuration", "/oauth/token", "/jwks"]) {
    jai.service.hang = path;
    await assert.rejects(jai.signIn(), path);
  }
  jai.service.hang = null;
  assert.deepEqual(await jai.signIn(), { signedIn: true });
});

test("a sign-in that can't be read is no account, and its text reaches no error", async (t) => {
  const jai = await setup(t);
  await jai.signIn();
  const tail = (await jai.saved()).find(({ text }) => !/^(\{|urn:)/.test(text));
  // The second part is no longer the rest of the first.
  await writeFile(tail.file, turn('secret-text"'));
  assert.equal((await jai.ask("token")).error, "JAI could not read the saved ChatGPT sign-in.");
  await rm(tail.file);
  assert.deepEqual(await jai.ask("token"), { value: "no account" });
});

test("a pass that runs out while its renewal fails is not given", async (t) => {
  const jai = await setup(t);
  // OpenAI allows a forced renewal at once.
  jai.service.earliest = -10;
  await jai.signIn();
  const held = jai.service.hold();
  jai.service.refuse = true;
  const call = jai.ask("turned-away");
  await held.asked;
  await jai.release("later");
  held.release();
  assert.equal((await call).code, "ACCOUNT_REAUTH_REQUIRED");
});

test("a pass is given only for the account and revision that were asked", async (t) => {
  const jai = await setup(t);
  await jai.signIn();
  for (const what of ["other-subject", "old-revision"])
    assert.equal((await jai.ask(what)).code, "ACCOUNT_REAUTH_REQUIRED", what);
});

test("a sign-out during a sign-in stops the sign-in", async (t) => {
  const jai = await setup(t);
  await jai.signIn();
  const [{ id }] = await jai.list();
  const consent = jai.service.holdConsent();
  jai.service.person = "bob";
  const signingIn = assert.rejects(jai.signIn());
  await consent.asked;
  await jai.signOut(id);
  consent.release();
  await signingIn;
  assert.deepEqual(await jai.list(), []);
});

test("the new sign-in does not use JAI's ChatGPT account code", async (t) => {
  const jai = await setup(t);
  assert.ok(jai.inputs.some((input) => input.endsWith("chatgpt/src/sign-in.ts")));
  assert.ok(!jai.inputs.some((input) => /chatgpt-accounts|account-auth/.test(input)));
  const source = await readFile(join(root, "plugins/jai/chatgpt/src/sign-in.ts"), "utf8");
  assert.doesNotMatch(source, /from\s+["'][^"']*(?:account-auth|chatgpt-accounts)/);
});
