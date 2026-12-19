import test from "node:test";
import assert from "node:assert/strict";
import { createAccounts } from "@jai/accounts/accounts";
import { decodeValue, memoryStore, savedValue } from "./fixtures/accounts.mjs";

// The accounts as the main process holds them (accounts.ts): the first Gmail sign-in moved onto the new store without loss and without
// being changed, the overview, one sign-in at a time, and the window's calls.

const OLD = savedValue({ refreshToken: "old-refresh", email: "Nick@Example.com" });
/** The build before this one's token store, which this build only reads. */
const legacyStore = (value = OLD) => ({
  reads: 0,
  async getKey(id) {
    this.reads++;
    assert.equal(id, "gmail");
    return value;
  },
});
const record = (initial = null) => ({
  value: initial,
  sets: 0,
  get() {
    return this.value;
  },
  // As the engine's settings: the first address stays.
  set(address) {
    this.sets++;
    this.value ??= address;
    return this.value;
  },
});
const view = (provider, address, extra = {}) => ({
  id: `${provider}:${address}`,
  provider,
  address,
  state: "connected",
  blocks: { calendar: true, tasks: true, mail: true },
  missing: [],
  ...extra,
});
function setup({
  store = memoryStore(),
  legacy = legacyStore(),
  legacyRecord = record(),
  google,
  microsoft,
  signedIn,
  changed,
  settings,
} = {}) {
  const calls = [];
  const accounts = createAccounts({
    google: google ?? {
      list: async () => [],
      signIn: async () => ({
        id: "google:a@example.com",
        address: "a@example.com",
        kept: false,
        missing: [],
        lacked: [],
        historyId: "77",
      }),
      disconnect: async (address) => calls.push(["google-disconnect", address]),
      clientStatus: () => null,
    },
    microsoft: microsoft ?? {
      list: async () => [],
      signIn: async () => ({
        id: "microsoft:o.t",
        address: "m@outlook.test",
        kept: false,
        missing: [],
        lacked: [],
      }),
      disconnect: async (id) => calls.push(["microsoft-disconnect", id]),
      clientStatus: () => ({ missing: "Set JAI_MICROSOFT_CLIENT_ID." }),
    },
    store,
    legacyStore: legacy,
    legacyRecord,
    signedIn,
    changed,
    settings,
  });
  return { accounts, store, legacy, legacyRecord, calls };
}

test("the first Gmail sign-in becomes the first Google account, with the grant it had, and its old entry is left as it was", async () => {
  const { accounts, store, legacy, legacyRecord } = setup();
  await accounts.migrate();
  assert.deepEqual(decodeValue(store.values.get("google:nick@example.com")), {
    refreshToken: "old-refresh",
    email: "Nick@Example.com",
    scope: ["gmail.readonly"],
  });
  assert.equal(legacyRecord.get(), "nick@example.com");
  assert.equal(accounts.legacyAddress(), "nick@example.com");
  // The old store has no way to write here at all; and the move happens once.
  assert.deepEqual(Object.keys(legacy).sort(), ["getKey", "reads"]);
  await accounts.migrate();
  assert.equal(legacy.reads, 1);
  assert.equal(legacyRecord.sets, 1);
});

test("a save that fails half-way records nothing, and the next try moves it", async () => {
  const store = memoryStore();
  store.failSetFor = "google:nick@example.com";
  const { accounts, legacyRecord } = setup({ store });
  await assert.rejects(accounts.migrate(), /Unable to save/);
  assert.equal(legacyRecord.get(), null);
  assert.equal(store.values.size, 0);
  store.failSetFor = null;
  await accounts.migrate();
  assert.equal(store.values.size, 1);
  assert.equal(legacyRecord.get(), "nick@example.com");
});

test("a failure after the save, before the record, saves nothing twice and records on the next try", async () => {
  const flaky = record();
  let fail = true;
  const original = flaky.set.bind(flaky);
  flaky.set = (address) => {
    if (fail) throw new Error("settings busy");
    return original(address);
  };
  const { accounts, store } = setup({ legacyRecord: flaky });
  await assert.rejects(accounts.migrate(), /settings busy/);
  const saved = store.values.get("google:nick@example.com");
  fail = false;
  await accounts.migrate();
  assert.equal(store.values.get("google:nick@example.com"), saved);
  assert.equal(flaky.get(), "nick@example.com");
});

test("an account removed after the move doesn't come back, and a wider sign-in made before the move isn't replaced", async () => {
  const store = memoryStore();
  const { accounts, legacyRecord } = setup({ store });
  await accounts.migrate();
  store.values.clear();
  // A new run of the app: the record is there, the old entry still is too.
  const again = setup({ store, legacyRecord });
  await again.accounts.migrate();
  assert.equal(store.values.size, 0);
  // A wider sign-in of the same address, made in this build before it ever moved the old one.
  const wide = savedValue({
    refreshToken: "wide",
    email: "nick@example.com",
    scope: ["gmail.modify", "tasks"],
  });
  const store2 = memoryStore({ "google:nick@example.com": wide });
  await setup({ store: store2 }).accounts.migrate();
  assert.equal(store2.values.get("google:nick@example.com"), wide);
});

test("with no old Gmail sign-in nothing is moved or recorded; one that can't be read is tried again", async () => {
  const none = setup({ legacy: legacyStore(null) });
  await none.accounts.migrate();
  assert.equal(none.legacyRecord.get(), null);
  let reads = 0;
  const broken = setup({
    legacy: {
      async getKey() {
        if (reads++ === 0) throw new Error("Unable to unlock the saved key.");
        return OLD;
      },
    },
  });
  await assert.rejects(broken.accounts.migrate(), /unlock/);
  await broken.accounts.migrate();
  assert.equal(broken.legacyRecord.get(), "nick@example.com");
});

test("the overview lists both providers' accounts in order, says which provider has no client, and carries the legacy address", async () => {
  const { accounts } = setup({
    google: {
      list: async () => [view("google", "b@example.com"), view("google", "a@example.com")],
      clientStatus: () => null,
    },
    microsoft: {
      list: async () => [view("microsoft", "m@outlook.test")],
      clientStatus: () => ({ missing: "Set JAI_MICROSOFT_CLIENT_ID." }),
    },
  });
  const overview = await accounts.overview();
  assert.deepEqual(
    overview.accounts.map((a) => a.address),
    ["a@example.com", "b@example.com", "m@outlook.test"],
  );
  assert.deepEqual(
    overview.accounts.map((a) => a.provider),
    ["google", "google", "microsoft"],
  );
  assert.deepEqual(overview.clients, { google: null, microsoft: "Set JAI_MICROSOFT_CLIENT_ID." });
  assert.equal(overview.legacy, "nick@example.com");
});

test("connecting tells the schedules where the mailbox is now, once per sign-in, and hides the history id from the window", async () => {
  const signedIn = [];
  const changed = [];
  const { accounts } = setup({
    signedIn: (r) => signedIn.push(r),
    changed: (c) => changed.push(c),
  });
  const shown = await accounts.connect("google");
  assert.deepEqual(shown, {
    id: "google:a@example.com",
    address: "a@example.com",
    kept: false,
    missing: [],
    lacked: [],
  });
  assert.equal(signedIn.length, 1);
  assert.deepEqual(
    [signedIn[0].provider, signedIn[0].address, signedIn[0].historyId],
    ["google", "a@example.com", "77"],
  );
  assert.deepEqual(changed, [{ provider: "google", id: "google:a@example.com" }]);
  await accounts.connect("microsoft");
  assert.equal(signedIn[1].provider, "microsoft");
  await assert.rejects(accounts.connect("yahoo"), /Unknown provider/);
});

test("only one sign-in is open at a time, and a failed one frees the next", async () => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  let fail = false;
  const { accounts } = setup({
    google: {
      list: async () => [],
      clientStatus: () => null,
      signIn: async () => {
        await gate;
        if (fail) throw new Error("Google didn't give JAI access.");
        return {
          id: "google:a@example.com",
          address: "a@example.com",
          kept: false,
          missing: [],
          lacked: [],
        };
      },
    },
  });
  const first = accounts.connect("google");
  await new Promise((r) => setTimeout(r, 0));
  await assert.rejects(accounts.connect("microsoft"), /already open/);
  await assert.rejects(accounts.connect("google"), /already open/);
  fail = true;
  release();
  await assert.rejects(first, /didn't give JAI access/);
  fail = false;
  assert.equal((await accounts.connect("google")).address, "a@example.com");
});

test("removing an account goes to its provider, one account only, and an id that names none is refused", async () => {
  const changed = [];
  const { accounts, calls } = setup({ changed: (c) => changed.push(c) });
  await accounts.disconnect("google:nick@example.com");
  await accounts.disconnect("microsoft:o.t");
  assert.deepEqual(calls, [
    ["google-disconnect", "nick@example.com"],
    ["microsoft-disconnect", "microsoft:o.t"],
  ]);
  assert.equal(changed.length, 2);
  for (const bad of ["gmail", "", null, 7, "apple:x", "google:"])
    await assert.rejects(accounts.disconnect(bad), /Unknown account/, String(bad));
});

test("connect hands its abort signal to the provider's sign-in, and an aborted sign-in frees the next", async () => {
  const seen = {};
  const ok = {
    id: "google:a@example.com",
    address: "a@example.com",
    kept: false,
    missing: [],
    lacked: [],
  };
  const waits = (name) => async (signal) => {
    seen[name] = signal;
    await new Promise((_, reject) =>
      signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError"))),
    );
  };
  let stop = true;
  const { accounts } = setup({
    google: {
      list: async () => [],
      clientStatus: () => null,
      signIn: async (signal) => (stop ? waits("google")(signal) : ok),
    },
    microsoft: { list: async () => [], clientStatus: () => null, signIn: waits("microsoft") },
  });
  for (const provider of ["google", "microsoft"]) {
    const controller = new AbortController();
    const run = accounts.connect(provider, controller.signal);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(seen[provider], controller.signal, provider);
    controller.abort();
    await assert.rejects(run, { name: "AbortError" });
  }
  stop = false;
  assert.equal((await accounts.connect("google")).address, "a@example.com");
  // Called without one, as the Mac's channel does, the provider gets none.
  let got = "unset";
  const bare = setup({
    google: {
      list: async () => [],
      clientStatus: () => null,
      signIn: async (signal) => ((got = signal), ok),
    },
  });
  const handlers = new Map();
  bare.accounts.register((channel, fn) => handlers.set(channel, fn));
  await handlers.get("jai:accounts-connect")({}, "google");
  assert.equal(got, undefined);
});

test("the window's calls are the accounts' own channels, none of them under schedules", async () => {
  const { accounts } = setup();
  const handlers = new Map();
  accounts.register((channel, fn) => handlers.set(channel, fn));
  assert.deepEqual([...handlers.keys()].sort(), [
    "jai:accounts-connect",
    "jai:accounts-default",
    "jai:accounts-default-provider",
    "jai:accounts-disconnect",
    "jai:accounts-list",
  ]);
  assert.equal((await handlers.get("jai:accounts-list")({})).accounts.length, 0);
  assert.equal((await handlers.get("jai:accounts-connect")({}, "google")).address, "a@example.com");
});

/** Accounts over two fake providers whose lists follow sign-ins and removals, with JAI's settings kept in `kept`. */
function connected() {
  const view = (provider, address, blocks = {}) => ({
    id: `${provider}:${address}`,
    provider,
    address,
    state: "connected",
    blocks: { calendar: true, tasks: true, mail: true, ...blocks },
    missing: [],
  });
  const lists = {
    google: [
      view("google", "b@g.test"),
      view("google", "old@g.test", { calendar: false, tasks: false }),
    ],
    microsoft: [view("microsoft", "o@o.test")],
  };
  const fake = (provider) => ({
    list: async () => [...lists[provider]],
    signIn: async () => {
      lists[provider].unshift(view(provider, "a@g.test"));
      return {
        id: `${provider}:a@g.test`,
        address: "a@g.test",
        kept: false,
        missing: [],
        lacked: [],
      };
    },
    disconnect: async (id) => {
      lists[provider] = lists[provider].filter((v) => v.id !== id && v.address !== id);
    },
    clientStatus: () => null,
  });
  const kept = { defaults: null, planner: null, writes: 0 };
  const { accounts } = setup({
    google: fake("google"),
    microsoft: fake("microsoft"),
    settings: {
      defaults: () => kept.defaults,
      setDefaults: (next) => ((kept.defaults = next), kept.writes++),
      planner: () => kept.planner,
      setPlanner: (next) => ((kept.planner = next), kept.writes++),
    },
  });
  return { accounts, kept };
}

test("listing gives each account a colour and each provider a default, and writes only what changed", async () => {
  const { accounts, kept } = connected();
  const { defaults } = await accounts.overview();
  assert.deepEqual(defaults, {
    google: "google:b@g.test",
    microsoft: "microsoft:o@o.test",
    provider: "google",
    // Removing Google's default hands it to the other Google account; Outlook's has no other.
    successor: { google: "old@g.test" },
  });
  assert.deepEqual(kept.planner.accountTones, {
    "b@g.test": "accent",
    "old@g.test": "green",
    "o@o.test": "purple",
  });
  const writes = kept.writes;
  await accounts.overview();
  await accounts.settle();
  assert.equal(kept.writes, writes);
});

test("a default is picked per provider and between them; a new sign-in keeps the picks; removing hands over", async () => {
  const { accounts } = connected();
  await accounts.overview();
  await accounts.connect("google");
  let { defaults } = await accounts.overview();
  assert.equal(defaults.google, "google:b@g.test", "the first added stays");
  const handlers = new Map();
  accounts.register((channel, fn) => handlers.set(channel, fn));
  await handlers.get("jai:accounts-default")({}, "google:a@g.test");
  await handlers.get("jai:accounts-default-provider")({}, "microsoft");
  ({ defaults } = await accounts.overview());
  assert.deepEqual([defaults.google, defaults.provider], ["google:a@g.test", "microsoft"]);
  await assert.rejects(
    handlers.get("jai:accounts-default")({}, "google:old@g.test"),
    /Mail only can’t be the default/,
  );
  await assert.rejects(
    handlers.get("jai:accounts-default")({}, "google:no@x.test"),
    /isn’t connected/,
  );
  await accounts.disconnect("google:a@g.test");
  ({ defaults } = await accounts.overview());
  assert.equal(defaults.google, "google:b@g.test");
});
