import test, { after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { stop as stopEsbuild } from "esbuild";
import React from "react";
import dom from "./fixtures/dom.mjs";
import { load } from "./fixtures/renderer-load.mjs";

// Settings > Accounts as a person uses it (docs/design/planner.md): the real Settings dialog in a DOM over a fake of the main process's
// account calls. Outlook and Google accounts are added, signed back in and removed here; a schedule's editor only picks one (editorView,
// below).
const { SettingsDialog } = await load("SettingsDialog");
// One bundle, so the context the settings read is the one the test gives.
const { AccountsSettings, PlannerActionsContext } = await load("Accounts", "PlannerCards");
const { editorView, triggerFrom, scheduleData } = await load("SchedulesHost");
// The editor is a dialog's content: its title needs the dialog, so both come from one bundle.
const { ScheduleEditor, Dialog } = await load(
  "Schedules",
  "../../../../../packages/ui/src/components/ui/dialog",
);
const { removeText, signInFailed, resetSignInForTests, accountDetail } = await load("Accounts");
await stopEsbuild();
after(() => dom.close());
afterEach(() => {
  resetSignInForTests();
  dom.document.body.replaceChildren();
});
const { click, settle } = dom;
const doc = dom.document;

const defer = () => {
  const gate = {};
  gate.promise = new Promise((resolve, reject) => {
    gate.resolve = resolve;
    gate.reject = reject;
  });
  return gate;
};
const ALL = { calendar: true, tasks: true, mail: true };
const google = (address, extra = {}) => ({
  id: `google:${address}`,
  provider: "google",
  address,
  state: "connected",
  blocks: ALL,
  missing: [],
  ...extra,
});
const outlook = (address, extra = {}) => ({
  id: `microsoft:${address}`,
  provider: "microsoft",
  address,
  state: "connected",
  blocks: { calendar: true, tasks: true, mail: true },
  missing: [],
  ...extra,
});
function fake(accounts = [], schedules = [], { clients = {}, legacy = null } = {}) {
  const f = {
    accounts,
    schedules,
    clients: { google: null, microsoft: null, ...clients },
    legacy,
    calls: [],
    accountListeners: [],
    scheduleListeners: [],
    connect: null,
  };
  f.api = {
    getSettings: async () => ({}),
    routes: async () => [],
    providerStatus: async () => [],
    accounts: {
      list: async () => ({ accounts: f.accounts, clients: f.clients, legacy: f.legacy }),
      connect: async (provider) => {
        f.calls.push(["connect", provider]);
        if (f.connect) return f.connect.promise;
        const made =
          provider === "google" ? google("nick@example.test") : outlook("nick@outlook.test");
        f.accounts = [...f.accounts, made];
        return { id: made.id, address: made.address, kept: false, missing: [], lacked: [] };
      },
      disconnect: async (id) => {
        f.calls.push(["disconnect", id]);
        f.accounts = f.accounts.filter((a) => a.id !== id);
      },
      onChange: (callback) => {
        f.accountListeners.push(callback);
        return () => {};
      },
    },
    schedules: {
      list: async () => ({ schedules: f.schedules, attention: null, notices: {} }),
      onChange: (callback) => {
        f.scheduleListeners.push(callback);
        return () => {};
      },
    },
  };
  return f;
}
const email = (name, account, extra = {}) => ({
  name,
  trigger: { kind: "email", from: "x", ...(account ? { account } : {}) },
  ...extra,
});
const timed = (name) => ({ name, trigger: { kind: "time", cron: "0 9 * * *" } });
const button = (label) => doc.querySelector(`button[aria-label="${label}"]`);
const card = (provider) => doc.querySelector(`[data-account-card="${provider}"]`);
const text = (provider = "google") => card(provider).textContent;
const confirm = () => doc.querySelector('[data-slot="alert-dialog-footer"] button:last-child');
const disabled = (el) => el.disabled || el.getAttribute("aria-disabled") === "true";
const open = async (f) => {
  const view = await dom.mount(
    React.createElement(SettingsDialog, {
      open: true,
      onClose() {},
      api: f.api,
      preview: true,
      initialSection: "accounts",
    }),
  );
  await settle(20);
  return view;
};

test("Accounts is the second section, after Appearance", async () => {
  const view = await open(fake());
  const sections = [...doc.querySelectorAll('nav[aria-label="Settings sections"] button')].map(
    (b) => b.textContent,
  );
  assert.deepEqual(sections.slice(0, 3), ["Appearance", "Accounts", "Automatic"]);
  assert.equal(
    doc.querySelector('nav[aria-label="Settings sections"] [aria-current="page"]').textContent,
    "Accounts",
  );
  await view.unmount();
});

test("an Outlook card and a Google card, each saying what to add when empty", async () => {
  const view = await open(fake());
  assert.deepEqual(
    [...doc.querySelectorAll('[data-account-card] [data-slot="card-title"]')].map(
      (h) => h.textContent,
    ),
    ["Outlook", "Google"],
  );
  assert.match(
    text("microsoft"),
    /No Outlook account\. Add one for its calendar, To Do and mail\./,
  );
  assert.match(text("google"), /No Google account\. Add one for its calendar, tasks and mail\./);
  assert.ok(button("Add Outlook account") && button("Add Google account"));
  await view.unmount();
});

test("+ signs in; while Google waits, both + are off and the card says where to finish", async () => {
  const f = fake([], [email("Job Hunter", "nick@example.test"), timed("Morning brief")]);
  f.connect = defer();
  const view = await open(f);
  await click(button("Add Google account"));
  await settle(10);
  assert.match(text("google"), /Finish signing in to Google in your browser…/);
  assert.doesNotMatch(text("microsoft"), /Finish signing in/);
  assert.ok(disabled(button("Add Google account")) && disabled(button("Add Outlook account")));
  f.accounts = [google("nick@example.test")];
  f.connect.resolve({
    id: "google:nick@example.test",
    address: "nick@example.test",
    kept: false,
    missing: [],
    lacked: [],
  });
  await settle(30);
  assert.match(text("google"), /nick@example\.test/);
  // Only email schedules count.
  assert.match(text("google"), /Connected · Calendar · Tasks · Mail · used by 1 schedule$/);
  assert.equal(disabled(button("Add Google account")), false);
  assert.deepEqual(f.calls, [["connect", "google"]]);
  await view.unmount();
});

test("adding an Outlook account says to finish in Microsoft's page, and lists it with what JAI uses", async () => {
  const f = fake();
  f.connect = defer();
  const view = await open(f);
  await click(button("Add Outlook account"));
  await settle(10);
  assert.match(text("microsoft"), /Finish signing in to Microsoft in your browser…/);
  assert.deepEqual(f.calls, [["connect", "microsoft"]]);
  f.accounts = [outlook("nick@outlook.test")];
  f.connect.resolve({
    id: "microsoft:nick@outlook.test",
    address: "nick@outlook.test",
    kept: false,
    missing: [],
    lacked: [],
  });
  await settle(30);
  assert.match(text("microsoft"), /nick@outlook\.test/);
  assert.match(text("microsoft"), /Connected · Calendar · To Do · Mail$/);
  await view.unmount();
});

test("several accounts of each provider are listed, each with its own state, and none replaces another", async () => {
  const f = fake(
    [
      google("a@example.test"),
      google("b@example.test", {
        blocks: { calendar: false, tasks: false, mail: true },
        missing: ["Calendar", "Tasks"],
      }),
      google("c@example.test", {
        blocks: { calendar: true, tasks: true, mail: false },
        missing: ["Mail"],
      }),
      google("d@example.test", { state: "reconnect" }),
      outlook("m@outlook.test"),
      outlook("w@work.test", {
        blocks: { calendar: true, tasks: true, mail: false },
        missing: ["Mail"],
      }),
    ],
    [
      email("Job Hunter", "a@example.test"),
      email("Hetzner", "a@example.test", { enabled: false }),
      email("Alerts", "b@example.test"),
      email("Receipts", "c@example.test"),
      email("Old", "d@example.test"),
      email("Legacy reader"),
    ],
    { legacy: "a@example.test" },
  );
  const view = await open(f);
  const row = (address) =>
    [...doc.querySelectorAll(".provider-account")].find((r) => r.textContent.includes(address))
      .textContent;
  // Three email schedules read a@: two named it, one has no account (the legacy one). One of them is off.
  assert.match(row("a@example.test"), /Connected · Calendar · Tasks · Mail · used by 3 schedules$/);
  assert.match(
    row("b@example.test"),
    /Connected · Mail only · sign in again to add Calendar and Tasks$/,
  );
  assert.match(row("c@example.test"), /Connected · Calendar · Tasks · no Mail: 1 schedule waits$/);
  assert.match(
    row("d@example.test"),
    /Signed out · Google stopped JAI’s access\. 1 schedule waits\.$/,
  );
  assert.match(row("m@outlook.test"), /Connected · Calendar · To Do · Mail$/);
  assert.match(row("w@work.test"), /Connected · Calendar · To Do · no Mail$/);
  assert.ok(button("Sign in again b@example.test") && button("Sign in again c@example.test"));
  assert.ok(button("Sign back in d@example.test"));
  assert.equal(button("Sign in again a@example.test"), null);
  assert.equal(doc.querySelectorAll('[data-account-card="google"] .provider-account').length, 4);
  await click(button("Sign back in d@example.test"));
  await settle(10);
  assert.deepEqual(f.calls, [["connect", "google"]]);
  await view.unmount();
});

test("a refused sign-in adds nothing, and says so on its own card", async () => {
  const f = fake();
  f.api.accounts.connect = async () => {
    throw new Error(
      "Error invoking remote method 'jai:accounts-connect': Error: Microsoft didn’t give JAI access.",
    );
  };
  const view = await open(f);
  await click(button("Add Outlook account"));
  await settle(30);
  assert.equal(
    card("microsoft").querySelector('[role="alert"]').textContent,
    "Microsoft didn’t give JAI access. Nothing was added.",
  );
  assert.equal(card("google").querySelector('[role="alert"]'), null);
  assert.match(text("microsoft"), /No Outlook account\./);
  // An organization's refusal is said as it came.
  f.api.accounts.connect = async () => {
    throw new Error(
      "Error invoking remote method 'jai:accounts-connect': Error: Your organization didn’t let JAI in: an admin must approve it first.",
    );
  };
  await click(button("Add Outlook account"));
  await settle(30);
  assert.equal(
    card("microsoft").querySelector('[role="alert"]').textContent,
    "Nothing was added. Your organization didn’t let JAI in: an admin must approve it first.",
  );
  await view.unmount();
});

test("a sign-in that kept the old, wider one says nothing changed and what it lacked", async () => {
  const f = fake([google("nick@example.test")]);
  f.connect = defer();
  const view = await open(f);
  await click(button("Add Google account"));
  await settle(10);
  f.connect.resolve({
    id: "google:nick@example.test",
    address: "nick@example.test",
    kept: true,
    missing: [],
    lacked: ["Mail"],
  });
  await settle(30);
  assert.match(text("google"), /Nothing changed for nick@example\.test: this sign-in lacked Mail/);
  await view.unmount();
});

test("Remove asks first, names the schedules that stop, and removes that account only", async () => {
  const f = fake(
    [google("a@example.test"), google("b@example.test")],
    [
      email("Job Hunter", "a@example.test"),
      email("Hetzner invoices", "a@example.test"),
      email("Other", "b@example.test"),
    ],
  );
  const view = await open(f);
  await click(button("Remove a@example.test"));
  await settle(20);
  assert.deepEqual(f.calls, []);
  assert.equal(
    [...doc.querySelectorAll('[data-slot="alert-dialog-title"]')].at(-1).textContent,
    "Remove a@example.test?",
  );
  assert.equal(
    doc.querySelector('[data-slot="alert-dialog-description"]').textContent,
    "JAI signs it out. Job Hunter and Hetzner invoices stop until you add it again.",
  );
  await click(confirm());
  await settle(30);
  assert.deepEqual(f.calls, [["disconnect", "google:a@example.test"]]);
  assert.doesNotMatch(text("google"), /a@example\.test/);
  assert.match(text("google"), /b@example\.test/);
  await view.unmount();
});

test("a build without a client says how to fix it, and only that provider's + is off", async () => {
  const reason = "Set JAI_MICROSOFT_CLIENT_ID.";
  const view = await open(fake([], [], { clients: { microsoft: reason } }));
  assert.match(text("microsoft"), /Set JAI_MICROSOFT_CLIENT_ID\./);
  assert.ok(disabled(button("Add Outlook account")));
  assert.equal(disabled(button("Add Google account")), false);
  await view.unmount();
});

test("an account added elsewhere shows here without reopening", async () => {
  const f = fake();
  const view = await open(f);
  f.accounts = [google("nick@example.test")];
  for (const listener of f.accountListeners) listener({ provider: "google" });
  await settle(30);
  assert.match(text("google"), /nick@example\.test/);
  await view.unmount();
});

test("the Remove sentence", () => {
  assert.equal(removeText([]), "JAI signs it out and stops using this account.");
  assert.equal(removeText(["A"]), "JAI signs it out. A stops until you add it again.");
  assert.equal(
    removeText(["A", "B", "C", "D"]),
    "JAI signs it out. A, B and 2 more stop until you add it again.",
  );
  assert.equal(signInFailed(new Error("port busy")), "Nothing was added. port busy");
  assert.equal(
    signInFailed(new Error("access_denied"), "Microsoft"),
    "Microsoft didn’t give JAI access. Nothing was added.",
  );
});

test("the row's words follow the grant", () => {
  const detail = (account, uses = 0, waiting = 0) => accountDetail(account, uses, waiting);
  assert.deepEqual(detail(google("a@x.test")), {
    state: "Connected",
    detail: "Calendar · Tasks · Mail",
    signIn: undefined,
  });
  assert.equal(
    detail(google("a@x.test"), 1).detail,
    "Calendar · Tasks · Mail · used by 1 schedule",
  );
  assert.equal(
    detail(
      google("a@x.test", {
        blocks: { calendar: false, tasks: false, mail: true },
        missing: ["Calendar", "Tasks"],
      }),
    ).signIn,
    "Sign in again",
  );
  assert.equal(
    detail(google("a@x.test", { state: "reconnect" }), 0, 3).detail,
    "Google stopped JAI’s access. 3 schedules wait.",
  );
  assert.equal(
    detail(outlook("a@x.test", { state: "reconnect" })).detail,
    "Microsoft stopped JAI’s access.",
  );
});

test("Remove says Removing… while the provider answers, then the keyboard is on +", async () => {
  const f = fake([google("nick@example.test")]);
  const gate = defer();
  f.api.accounts.disconnect = async (id) => {
    f.calls.push(["disconnect", id]);
    await gate.promise;
    f.accounts = [];
  };
  const view = await open(f);
  await click(button("Remove nick@example.test"));
  await settle(20);
  await click(confirm());
  await settle(20);
  assert.match(text("google"), /Removing…/);
  assert.doesNotMatch(text("google"), /Finish signing in/);
  gate.resolve();
  await settle(60);
  assert.match(text("google"), /No Google account\./);
  assert.equal(doc.activeElement?.getAttribute("aria-label"), "Add Google account");
  await view.unmount();
});

test("a failed removal says so, and the account stays", async () => {
  const f = fake([google("nick@example.test")]);
  f.api.accounts.disconnect = async () => {
    throw new Error(
      "Error invoking remote method 'jai:accounts-disconnect': Error: Unable to save the key.",
    );
  };
  const view = await open(f);
  await click(button("Remove nick@example.test"));
  await settle(20);
  await click(confirm());
  await settle(40);
  assert.equal(
    card("google").querySelector('[role="alert"]').textContent,
    "Couldn’t remove it. Unable to save the key.",
  );
  assert.match(text("google"), /nick@example\.test/);
  await view.unmount();
});

test("a sign-in still waiting when Settings closes is still waiting when it opens again, and + stays off", async () => {
  const f = fake();
  f.connect = defer();
  let view = await open(f);
  await click(button("Add Google account"));
  await settle(10);
  await view.unmount();
  view = await open(f);
  assert.match(text("google"), /Finish signing in to Google in your browser…/);
  const add = button("Add Google account");
  assert.equal(add.getAttribute("aria-disabled"), "true");
  await click(add);
  await settle(10);
  assert.equal(f.calls.filter((c) => c[0] === "connect").length, 1);
  f.connect.reject(new Error("access_denied"));
  await settle(60);
  assert.equal(
    card("google").querySelector('[role="alert"]').textContent,
    "Google didn’t give JAI access. Nothing was added.",
  );
  await view.unmount();
});

test("only schedules that are on wait for a signed-out account, or stop when it goes", async () => {
  const f = fake(
    [google("nick@example.test", { state: "reconnect" })],
    [
      email("Job Hunter", "nick@example.test"),
      email("Old alerts", "nick@example.test", { enabled: false }),
    ],
  );
  const view = await open(f);
  assert.match(text("google"), /1 schedule waits\./);
  await click(button("Remove nick@example.test"));
  await settle(20);
  assert.equal(
    doc.querySelector('[data-slot="alert-dialog-description"]').textContent,
    "JAI signs it out. Job Hunter stops until you add it again.",
  );
  await view.unmount();
});

// ---- The schedule's editor only picks.

const base = {
  name: "Job Hunter",
  task: "Read the alert.",
  kind: "email",
  from: "jobalerts-noreply@linkedin.com",
  model: "automatic",
  effort: "",
  folder: "~/Projects/jobs",
  wake: false,
};
const acct = (address, extra = {}) => ({ address, signedOut: false, noMail: false, ...extra });

test("the editor offers each Google account with Mail, first connected as the default, and says when none", () => {
  const none = editorView(base, { accounts: { accounts: [] } });
  assert.equal(none.account, null);
  assert.equal(none.missing, "Add a Google or Outlook account first.");
  assert.equal(
    editorView(base, { accounts: { accounts: [], noClient: "No client." } }).missing,
    "No client.",
  );
  assert.equal(editorView(base, {}).missing, "Add a Google or Outlook account first.");
  const many = editorView(base, {
    accounts: {
      accounts: [
        acct("out@x.test", { signedOut: true }),
        acct("a@x.test"),
        acct("b@x.test"),
        acct("nomail@x.test", { noMail: true }),
      ],
    },
  });
  assert.equal(many.account, "a@x.test");
  assert.deepEqual(many.accountOptions, ["out@x.test", "a@x.test", "b@x.test"]);
  assert.equal(many.accountSignedOut, false);
  assert.equal(many.missing, undefined);
  // One that was picked stays, and one signed out says so.
  const picked = editorView(
    { ...base, account: "out@x.test" },
    { accounts: many && { accounts: [acct("out@x.test", { signedOut: true }), acct("a@x.test")] } },
  );
  assert.equal(picked.account, "out@x.test");
  assert.equal(picked.accountSignedOut, true);
  // A schedule's account that was removed is still its account, and still signed out.
  const gone = editorView(
    { ...base, account: "removed@x.test" },
    { accounts: { accounts: [acct("a@x.test")] } },
  );
  assert.equal(gone.account, "removed@x.test");
  assert.deepEqual(gone.accountOptions, ["a@x.test", "removed@x.test"]);
  assert.equal(gone.accountSignedOut, true);
});

test("a new email schedule names the mailbox it reads, and so does one that was picked", () => {
  const shown = editorView(base, { accounts: { accounts: [acct("a@x.test"), acct("b@x.test")] } });
  assert.deepEqual(triggerFrom({ ...base, account: shown.account }), {
    kind: "email",
    from: "jobalerts-noreply@linkedin.com",
    account: "a@x.test",
  });
  assert.equal(triggerFrom({ ...base, account: "b@x.test" }).account, "b@x.test");
  assert.equal(
    "account" in triggerFrom({ ...base, kind: "time", repeat: "Every day", time: "09:00" }),
    false,
  );
});

test("a schedule says when the account it reads is gone, signed out or has no Mail", () => {
  const routes = [];
  const s = (account) => ({
    id: "i",
    name: "n",
    task: "t",
    trigger: { kind: "email", account },
    words: "Any email",
    route: "automatic",
    effort: null,
    folder: null,
    wake: false,
    enabled: true,
    madeBy: null,
    changedBy: null,
    next: null,
    last: null,
  });
  const accounts = [
    acct("a@x.test"),
    acct("out@x.test", { signedOut: true }),
    acct("nomail@x.test", { noMail: true }),
  ];
  const problem = (account) => scheduleData(s(account), { routes, accounts }).problem;
  assert.equal(problem("a@x.test"), undefined);
  assert.equal(problem("OUT@x.test"), "Gmail needs you to connect again");
  assert.equal(problem("nomail@x.test"), "Gmail access was left out. Sign in again");
  assert.equal(problem("gone@x.test"), "Gmail isn’t connected");
  assert.equal(scheduleData(s("gone@x.test"), { routes }).problem, undefined);
  assert.equal(scheduleData(s("a@x.test"), { routes, accounts }).trigger.account, "a@x.test");
});

test("an Outlook mailbox is marked in the menu and saved with its provider, apart from a Gmail one of the same address", () => {
  const accounts = [acct("both@x.test"), acct("both@x.test", { provider: "microsoft" })];
  const shown = editorView(base, { accounts: { accounts } });
  assert.deepEqual(shown.accountOptions, ["both@x.test", "microsoft:both@x.test"]);
  assert.equal(shown.account, "both@x.test");
  assert.equal("provider" in triggerFrom({ ...base, account: shown.account }), false);
  const picked = triggerFrom({ ...base, account: "microsoft:both@x.test" });
  assert.deepEqual([picked.account, picked.provider], ["both@x.test", "microsoft"]);
  const schedule = (provider) => ({
    id: "i",
    name: "n",
    task: "t",
    trigger: { kind: "email", account: "both@x.test", provider },
    words: "Any email",
    route: "automatic",
    effort: null,
    folder: null,
    wake: false,
    enabled: true,
    madeBy: null,
    changedBy: null,
    next: null,
    last: null,
  });
  const out = [
    acct("both@x.test"),
    acct("both@x.test", { provider: "microsoft", signedOut: true }),
  ];
  const data = (provider) => scheduleData(schedule(provider), { routes: [], accounts: out });
  assert.equal(data("microsoft").problem, "Outlook needs you to connect again");
  assert.equal(data(undefined).problem, undefined);
});

test("the editor's menu lists every account and picking one changes the schedule's account", async () => {
  const patches = [];
  const value = editorView(base, { accounts: { accounts: [acct("a@x.test"), acct("b@x.test")] } });
  const view = await dom.mount(
    React.createElement(
      Dialog,
      { open: true, modal: false },
      React.createElement(ScheduleEditor, {
        value,
        onChange: (patch) => patches.push(patch),
        models: [],
        efforts: [],
      }),
    ),
  );
  const trigger = doc.querySelector('button[aria-label^="Email account: "]');
  assert.equal(trigger.textContent, "a@x.test");
  await click(trigger);
  await settle(10);
  const items = [...doc.querySelectorAll('[role="menuitemradio"]')];
  assert.deepEqual(
    items.map((item) => item.textContent),
    ["a@x.test", "b@x.test"],
  );
  await click(items[1]);
  await settle(10);
  // The account is the source's own: one source, now reading b.
  assert.equal(patches.at(-1).sources.length, 1);
  assert.equal(patches.at(-1).sources[0].account, "b@x.test");
  await view.unmount();
});

/** The fake's defaults as the main process would give them: picks move them. */
function withDefaults(f, defaults) {
  f.defaults = { successor: {}, ...defaults };
  const list = f.api.accounts.list;
  f.api.accounts.list = async () => ({ ...(await list()), defaults: f.defaults });
  f.api.accounts.setDefault = async (id) => {
    f.calls.push(["default", id]);
    f.defaults = { ...f.defaults, [id.split(":")[0]]: id };
  };
  f.api.accounts.setDefaultProvider = async (provider) => {
    f.calls.push(["default-provider", provider]);
    f.defaults = { ...f.defaults, provider };
  };
  return f;
}
const menuItems = () => [...doc.querySelectorAll('[role="menuitemradio"]')];
const pickerOf = (label) => doc.querySelector(`button[aria-label^="${label}: "]`);
const choose = async (label, name) => {
  await click(pickerOf(label));
  await settle(10);
  await click(menuItems().find((item) => item.textContent.includes(name)));
  await settle(20);
};
const two = () => [google("a@example.test"), google("b@example.test"), outlook("o@outlook.test")];
const google_ = (address) => `google:${address}`;

test("a default is offered with two accounts of a provider, picked there, and mail-only can't be", async () => {
  const mailOnly = google("m@example.test", {
    blocks: { calendar: false, tasks: false, mail: true },
    missing: ["Calendar", "Tasks"],
  });
  const f = withDefaults(fake([...two(), mailOnly]), {
    google: google_("a@example.test"),
    microsoft: "microsoft:o@outlook.test",
    provider: "google",
  });
  const view = await open(f);
  assert.equal(pickerOf("Default Outlook account"), null, "one account: nothing to pick");
  assert.equal(
    pickerOf("Default Google account").getAttribute("aria-label"),
    "Default Google account: a@example.test",
  );
  await click(pickerOf("Default Google account"));
  await settle(10);
  const only = menuItems().find((item) => item.textContent.includes("m@example.test"));
  assert.match(only.textContent, /m@example\.test · mail only/);
  assert.equal(only.getAttribute("aria-disabled"), "true");
  await click(menuItems().find((item) => item.textContent.includes("b@example.test")));
  await settle(20);
  assert.deepEqual(f.calls.at(-1), ["default", "google:b@example.test"]);
  assert.match(pickerOf("Default Google account").textContent, /b@example\.test/);
  await view.unmount();
});

test("with both connected, the top card picks which provider's default takes what names neither", async () => {
  const f = withDefaults(fake(two()), {
    google: google_("b@example.test"),
    microsoft: "microsoft:o@outlook.test",
    provider: "microsoft",
  });
  const view = await open(f);
  assert.match(doc.body.textContent, /New events, todos and drafts/);
  assert.equal(pickerOf("Account for new items").textContent, "Outlook · o@outlook.test");
  await choose("Account for new items", "Google · b@example.test");
  assert.deepEqual(f.calls.at(-1), ["default-provider", "google"]);
  assert.equal(pickerOf("Account for new items").textContent, "Google · b@example.test");
  await view.unmount();
  const one = await open(withDefaults(fake([google("a@example.test")]), {}));
  assert.doesNotMatch(doc.body.textContent, /New events, todos and drafts/);
  await one.unmount();
});

test("a signed-out default says new items wait, in words; removing a default says who takes over", async () => {
  const f = withDefaults(
    fake([google("a@example.test", { state: "reconnect" }), google("b@example.test")]),
    { google: google_("a@example.test"), successor: { google: "b@example.test" } },
  );
  const view = await open(f);
  assert.match(text(), /Signed out\. New Google items wait until you sign back in\./);
  assert.equal(card("google").querySelector(".bg-emerald-500"), null, "no second colour in a row");
  await click(button("Remove a@example.test"));
  await settle(10);
  assert.match(
    doc.body.textContent,
    /New Google events, todos and drafts then go to b@example\.test\./,
  );
  await view.unmount();
});

test("a colour is picked under its account and kept in the calendars menu's setting", async () => {
  const f = fake([google("a@example.test")]);
  const saved = [];
  const view = await dom.mount(
    React.createElement(
      PlannerActionsContext.Provider,
      {
        value: {
          prefs: { hidden: ["x"], calendarTones: {}, accountTones: { "a@example.test": "green" } },
          setPrefs: (next) => saved.push(next),
        },
      },
      React.createElement(AccountsSettings, { api: f.api }),
    ),
  );
  await settle(20);
  const colour = button("Colour for a@example.test");
  assert.equal(colour.querySelector(".pl-account-dot").dataset.tone, "green");
  assert.equal(doc.querySelector(".pl-colors"), null);
  await click(colour);
  await click(doc.querySelector('.pl-colors [aria-label="Purple"]'));
  assert.deepEqual(saved, [
    { hidden: ["x"], calendarTones: {}, accountTones: { "a@example.test": "purple" } },
  ]);
  assert.equal(doc.querySelector(".pl-colors"), null, "picking closes it");
  await view.unmount();
});

test("a new email schedule reads the default, signed out too; a saved one with no account shows what it reads", () => {
  const list = [acct("a@x.test"), acct("b@x.test", { signedOut: true }), acct("c@x.test")];
  const accounts = { accounts: list, preferred: "b@x.test", legacy: "c@x.test" };
  const fresh = editorView(base, { accounts });
  assert.deepEqual([fresh.account, fresh.accountSignedOut], ["b@x.test", true]);
  assert.equal(editorView(base, { accounts, saved: true }).account, "c@x.test");
  assert.equal(editorView({ ...base, account: "a@x.test" }, { accounts }).account, "a@x.test");
  // A default with no Mail can't be read for email: the first that can.
  const mailless = { accounts: [acct("a@x.test"), acct("n@x.test", { noMail: true })] };
  assert.equal(
    editorView(base, { accounts: { ...mailless, preferred: "n@x.test" } }).account,
    "a@x.test",
  );
});
