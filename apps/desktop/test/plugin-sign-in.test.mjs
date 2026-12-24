import assert from "node:assert/strict";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { buildPlugin } from "@jai/plugin-store/archive";
import { fixture, fixtureFiles, namespace } from "../../../packages/plugin-store/test/fixtures.mjs";
import { admission, reviewedHost } from "./fixtures/reviewed-host.mjs";
import { signInService } from "./fixtures/sign-in-service.mjs";

// Another author's Skills plugin signs in to a service on this Mac, in the real host with a real process. Nothing here is a real
// account, and no browser opens: the test does what the browser would.
const code = await readFile(new URL("./fixtures/sign-in-plugin.mjs", import.meta.url));
async function plugin(name, signIn = { title: "Example account", needed: true }) {
  const manifest = fixture();
  manifest.name = name;
  Object.assign(manifest.extensions[namespace], {
    id: `example/${name}`,
    apiVersion: "^1.1.0",
    label: "Team skills",
    kinds: ["skills"],
    choices: [{ kind: "skills", tag: name === "one" ? "workspace@2" : "workspace@1" }],
    operations: [],
    settings: ["server", "site", "mode", "misuse"].map((id) => ({
      id,
      type: "string",
      packSettable: false,
    })),
    ...(signIn ? { signIn } : {}),
  });
  const files = fixtureFiles(manifest);
  files.set(`${namespace}/entry.mjs`, code);
  return buildPlugin(files, admission);
}

async function setup(t, mode, options = {}) {
  const service = await signInService(t);
  const asked = [];
  const opened = [];
  let agree = true;
  let browser = service.browser;
  const jai = await reviewedHost(t, {
    signIn: {
      confirm: async ({ label, pluginId, site }) => {
        asked.push({ label, pluginId, site });
        return typeof agree === "function" ? agree() : agree;
      },
      openExternal: (url) => {
        opened.push(url);
        // The browser answers in its own time, after JAI has opened it.
        void browser(url)?.catch?.(() => {});
      },
      ...options,
    },
  });
  await jai.open();
  await jai.install(await plugin("one"));
  const lineage = () => jai.lineage("example/one");
  const host = () => jai.host();
  const setting = (id, value) => host().setPluginSetting(lineage(), id, value);
  await setting("server", service.server);
  await setting("site", service.site);
  await setting("mode", mode);
  const account = (request) => host().pluginAccount(lineage(), request);
  const folder = () => join(jai.profile, "plugins-data", lineage());
  return {
    ...jai,
    service,
    asked,
    opened,
    setting,
    account,
    list: () => account({ kind: "list" }),
    signIn: (id = null) => account({ kind: "signIn", id }),
    agree: (value) => (agree = value),
    browse: (value) => (browser = value),
    needs: async () =>
      (await host().marketplace.listInstalledForReview()).lineages.find(
        (item) => item.id === "example/one",
      ).needs,
    /** Has JAI call the plugin as a chat would, and the plugin do one thing of its own. */
    async ask(what) {
      await writeFile(join(folder(), "ask.txt"), what);
      const lease = host().runtime.supervisor.acquire("example/one");
      try {
        await lease.call(
          "skills.describe",
          { tag: "workspace@2" },
          { chatId: "chat", ownerChatId: "chat", turnId: "turn", permissions: new Set() },
        );
      } finally {
        lease.release();
      }
      return readFile(join(folder(), "answer.txt"), "utf8");
    },
  };
}
const ada = { id: "id-ada", label: "ada@fixture.example" };
const bob = { id: "id-bob", label: "bob@fixture.example" };
/** The listener is gone, so a late answer has nowhere to go. */
const closed = (back) => assert.rejects(fetch(back));

for (const mode of ["registers", "plain"])
  test(`a plugin signs in, renews, uses two accounts and signs out, with a service that is ${mode === "plain" ? "ordinary" : "like ChatGPT's"}`, async (t) => {
    const jai = await setup(t, mode);
    assert.equal(await jai.needs(), "sign-in");
    assert.deepEqual(await jai.list(), []);
    assert.deepEqual(await jai.signIn(), { signedIn: true });
    assert.deepEqual(await jai.list(), [{ ...ada, inUse: true }]);
    assert.equal(await jai.needs(), null);
    // One question for one sign-in, with the site and the plugin's name, though the first service wants consent twice.
    assert.deepEqual(jai.asked, [
      { label: "Team skills", pluginId: "example/one", site: "login.fixture.example" },
    ]);
    assert.equal(jai.opened.length, mode === "registers" ? 2 : 1);
    const [first] = jai.service.seen.authorize;
    assert.match(
      first.searchParams.get("redirect_uri"),
      mode === "registers"
        ? /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/
        : /^http:\/\/localhost:\d+$/,
    );
    assert.match(jai.service.seen.pages[0], /You can close this page and go back to JAI/);
    await closed(jai.service.seen.back);

    assert.equal(await jai.ask("renew"), "renewed ada@fixture.example");
    assert.equal(await jai.ask("renew"), "renewed ada@fixture.example");
    jai.service.person = "bob";
    await jai.signIn();
    assert.deepEqual(await jai.list(), [
      { ...ada, inUse: false },
      { ...bob, inUse: true },
    ]);
    await jai.account({ kind: "use", id: ada.id });
    // It stays signed in after a restart, and no key is on disk in the clear.
    await jai.open();
    assert.equal(await jai.ask("renew"), "renewed ada@fixture.example");
    const secrets = join(jai.profile, "plugin-secrets");
    for (const name of await readdir(secrets))
      assert.doesNotMatch(await readFile(join(secrets, name), "utf8"), /renewal-/);

    // A refused renewal is the plugin's to tell. The account stays until the person signs in again or out.
    jai.service.refuse = true;
    assert.match(await jai.ask("renew"), /^refused ada@fixture\.example/);
    jai.service.refuse = false;
    jai.service.person = "ada";
    assert.deepEqual(await jai.signIn(ada.id), { signedIn: true });
    assert.equal(await jai.ask("renew"), "renewed ada@fixture.example");
    // The answer for another account is not taken for this one.
    jai.service.person = "bob";
    await assert.rejects(jai.signIn(ada.id));

    const before = (await jai.keyFiles()).length;
    assert.deepEqual(await jai.account({ kind: "signOut", id: ada.id }), { told: true });
    assert.equal(jai.service.revoked.length, 1);
    assert.deepEqual(await jai.list(), [{ ...bob, inUse: false }]);
    const after = (await jai.keyFiles()).length;
    assert.ok(after < before && after > 0);
    // The plugin's own mistake can't keep the keys.
    await jai.setting("misuse", "sign-out");
    assert.deepEqual(await jai.account({ kind: "signOut", id: bob.id }), { told: false });
    assert.deepEqual(await jai.keyFiles(), []);
    assert.equal(await jai.needs(), "sign-in");
  });

test("a sign-in that is refused, cancelled, answered wrongly or too late ends, and its listener is gone", async (t) => {
  const jai = await setup(t, "plain", { timeoutMs: 700 });
  const redirectOf = (url) => new URL(new URL(url).searchParams.get("redirect_uri"));
  const nothing = async () => {
    assert.deepEqual(await jai.list(), []);
    assert.deepEqual(await jai.keyFiles(), []);
  };
  // The person says no to the site: no browser opens.
  jai.agree(false);
  assert.deepEqual(await jai.signIn(), { signedIn: false });
  assert.deepEqual(jai.opened, []);
  // Cancel while the question is open, and while the browser is.
  jai.agree(async () => {
    await jai.account({ kind: "cancel" });
    return true;
  });
  assert.deepEqual(await jai.signIn(), { signedIn: false });
  assert.deepEqual(jai.opened, []);
  jai.agree(true);
  jai.browse(() => {
    void jai.account({ kind: "cancel" });
  });
  assert.deepEqual(await jai.signIn(), { signedIn: false });
  await closed(redirectOf(jai.opened.at(-1)));
  // No answer in time.
  jai.browse(() => {});
  await assert.rejects(jai.signIn(), { code: "TIMED_OUT" });
  await closed(redirectOf(jai.opened.at(-1)));
  // Someone else's answer.
  jai.browse(jai.service.browser);
  jai.service.answer = (query) => {
    query.set("state", "wrong");
    query.set("code", "stolen");
  };
  await assert.rejects(jai.signIn());
  assert.match(jai.service.seen.pages.at(-1), /did not match/);
  await closed(jai.service.seen.back);
  // The person declines on the service's page.
  jai.service.answer = (query) => query.set("error", "access_denied");
  await assert.rejects(jai.signIn());
  assert.match(jai.service.seen.pages.at(-1), /was not finished/);
  // An address that is not https is never opened, nor asked about.
  jai.service.answer = null;
  const count = jai.opened.length;
  const questions = jai.asked.length;
  await jai.setting("misuse", "http");
  await assert.rejects(jai.signIn());
  assert.equal(jai.opened.length, count);
  assert.equal(jai.asked.length, questions);
  await nothing();
  // After all that a good one still works, and only one at a time.
  await jai.setting("misuse", null);
  const signingIn = jai.signIn();
  await assert.rejects(jai.signIn(), { code: "BUSY" });
  assert.deepEqual(await signingIn, { signedIn: true });
});

test("no plugin can start a sign-in by itself, and one without accounts has no buttons", async (t) => {
  const jai = await setup(t, "plain");
  assert.equal(await jai.ask("signIn.begin"), "PERMISSION_DENIED");
  assert.equal(await jai.ask("signIn.finish"), "PERMISSION_DENIED");
  // Not even while the person signs in with the button: only that call may.
  let during;
  jai.agree(async () => {
    during = await jai.ask("signIn.begin");
    return true;
  });
  assert.deepEqual(await jai.signIn(), { signedIn: true });
  assert.equal(during, "PERMISSION_DENIED");
  await jai.install(await plugin("two", null));
  await assert.rejects(
    jai.host().pluginAccount(jai.lineage("example/two"), { kind: "signIn", id: null }),
    /unavailable/,
  );
  assert.equal(jai.asked.length, 1);
});
