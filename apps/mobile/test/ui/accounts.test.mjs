// Google and Microsoft over a fake bridge, rendered into a DOM (docs/mobile-step-3-plan.md, P5-a): Settings' row and its values, the accounts
// page and what it lists, Add and its Cancel, a sign-in that did not finish, the account sheet, Disconnect with its confirmation, the page
// when a provider is not set up in this build, and the page reading again when the host says an account changed.
import test, { after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { stop } from "esbuild";
import React from "react";
import dom from "../../../desktop/test/fixtures/dom.mjs";
import { fakeClient, load } from "../fixtures/ui-load.mjs";

const ui = await load("App.tsx", "state.ts", "nav.ts", "screens/SettingsTab.tsx", "appearance.ts");
await stop();
const h = React.createElement;
const win = dom.win;
let stopNavigation;
let mounted;
after(() => dom.close());
afterEach(async () => {
  // What a test left in flight (a read after a save, a step back the system is still making) ends before the next test mounts.
  await dom.settle(100);
  stopNavigation?.();
  await mounted?.unmount().catch(() => {});
  mounted = undefined;
  dom.document.body.replaceChildren();
});

/** The system's history as a sheet's close sees it: a step back lands on the entry before. */
function systemHistory() {
  const stack = [];
  win.history.pushState = new Proxy(win.history.pushState, {
    apply(target, self, args) {
      stack.push(win.history.state);
      return Reflect.apply(target, self, args);
    },
  });
  win.history.back = () => {
    const state = stack.pop() ?? { tab: "chats", depth: 0 };
    // The system steps back on its own time, not inside a test's act().
    setTimeout(() => {
      win.history.replaceState(state, "");
      win.dispatchEvent(new win.PopStateEvent("popstate", { state }));
    }, 0);
  };
}

async function open(client, state) {
  win.jaiPhoneBoot = { state: "ready" };
  win.history.replaceState(state, "");
  stopNavigation = ui.startNavigation();
  systemHistory();
  const view = await dom.mount(
    h(ui.PhoneContext.Provider, { value: ui.createPhoneState(client) }, h(ui.App)),
  );
  mounted = view;
  await until(() => !view.container.querySelector('[data-slot="skeleton"]'));
  return view;
}
async function until(check, what = "the state the test waits for") {
  for (let i = 0; i < 80; i++) {
    if (check()) return;
    await dom.settle(25);
  }
  assert.fail(
    `the screen did not reach ${what}: ${dom.document.body.textContent.slice(0, 300)} | ${JSON.stringify(win.history.state)}`,
  );
}
const text = (view) => view.container.textContent;
const doc = () => dom.document.body;
const button = (root, name) =>
  [...root.querySelectorAll("button, [role=radio]")].find(
    (b) =>
      b.textContent.trim() === name ||
      b.getAttribute("aria-label") === name ||
      b.querySelector('[data-slot="item-title"]')?.textContent.trim() === name,
  );
/** The sheet's own button: a sheet is the last thing in the body, and the page behind it has buttons of the same name. */
const sheetButton = (name) =>
  [...doc().querySelectorAll('[data-slot="sheet-content"] button')]
    .filter((b) => b.textContent.trim() === name)
    .at(-1);
const calls = (client, name) => client.calls.filter(([n]) => n === name);

const SETTINGS = { tab: "settings", depth: 1 };
const ACCOUNTS = { tab: "settings", page: "accounts", depth: 2 };
const all = { calendar: true, tasks: true, mail: true };
const account = (provider, address, extra = {}) => ({
  id: `${provider}:${address}`,
  provider,
  address,
  state: "connected",
  blocks: all,
  missing: [],
  ...extra,
});
const work = account("google", "nick@work.example");
const home = account("google", "nick@home.example", { blocks: { ...all, mail: false } });
const outlook = account("microsoft", "nick@outlook.example", { state: "reconnect" });
const overview = (accounts, extra = {}) => ({
  accounts,
  clients: { google: null, microsoft: null },
  defaults: {
    google: accounts.find((a) => a.provider === "google")?.id ?? null,
    microsoft: accounts.find((a) => a.provider === "microsoft")?.id ?? null,
    provider: null,
    successor: {},
  },
  legacy: null,
  ...extra,
});
const three = overview([work, home, outlook]);

test("Settings: the row says Not connected, then how many accounts and how many to connect again; a tap opens the page", async () => {
  const none = await open(fakeClient({ accounts: overview([]) }), SETTINGS);
  await until(() => /Google and Microsoft.*Not connected/.test(text(none)), "the row");
  await mounted.unmount();
  mounted = undefined;
  stopNavigation();
  dom.document.body.replaceChildren();
  const view = await open(fakeClient({ accounts: three }), SETTINGS);
  await until(
    () => /Google and Microsoft.*3 accounts, 1 to connect again/.test(text(view)),
    "the row",
  );
  await dom.click(button(view.container, "Google and Microsoft"));
  await until(() => /nick@work\.example/.test(text(view)), "the accounts page");
  assert.equal(win.history.state.page, "accounts");
});

test("Settings: the row is not drawn until the accounts are read, and not drawn as a claim when they cannot be", async () => {
  const view = await open(fakeClient({ accountsFail: true }), SETTINGS);
  await until(() => /Appearance/.test(text(view)), "the screen");
  assert.doesNotMatch(text(view), /Google and Microsoft/);
});

test("the page lists each account under its provider with what it gives, the default, and one to connect again; Add is there for both", async () => {
  const view = await open(fakeClient({ accounts: three }), ACCOUNTS);
  await until(() => /nick@work\.example/.test(text(view)), "the accounts");
  assert.match(text(view), /nick@work\.example.*Google · Calendar, to-dos, mail · Default/);
  assert.match(text(view), /nick@home\.example.*Google · Calendar, to-dos(?! , mail)/);
  assert.match(text(view), /nick@outlook\.example.*Needs you to connect again/);
  assert.match(text(view), /Add Google account/);
  assert.match(text(view), /Add Outlook account/);
  assert.match(text(view), /Signed in on this phone\. A sign-in is never copied from the Mac\./);
});

test("Add starts that provider's sign-in with Cancel under it; Cancel ends it and is not a failure", async () => {
  let reject;
  const client = fakeClient({
    accounts: overview([]),
    overrides: {
      "accounts.connect": () => new Promise((_, no) => (reject = no)),
      cancelSignIn: async () => reject(new Error("The operation was aborted")),
    },
  });
  const view = await open(client, ACCOUNTS);
  await until(() => button(view.container, "Add Google account"), "the page");
  await dom.click(button(view.container, "Add Google account"));
  await until(() => /Finish in the browser/.test(text(view)), "the sign-in notice");
  assert.match(text(view), /Sign in to Google there\. JAI comes back here when you’re done\./);
  assert.deepEqual(calls(client, "accounts.connect")[0], ["accounts.connect", "google"]);
  // One at a time: a second Add while one waits starts nothing.
  await dom.click(button(view.container, "Add Outlook account"));
  assert.equal(calls(client, "accounts.connect").length, 1);
  await dom.click(button(view.container, "Cancel"));
  await until(() => !/Finish in the browser/.test(text(view)), "the notice gone");
  assert.deepEqual(calls(client, "cancelSignIn")[0], ["cancelSignIn", "google"]);
  assert.doesNotMatch(text(view), /didn’t sign in/);
  // The next sign-in can start.
  await dom.click(button(view.container, "Add Outlook account"));
  await until(() => /Sign in to Outlook there/.test(text(view)), "Outlook's notice");
  assert.deepEqual(calls(client, "accounts.connect")[1], ["accounts.connect", "microsoft"]);
});

test("a sign-in that did not finish says so with the engine's own sentence, and that nothing was saved", async () => {
  const client = fakeClient({
    accounts: overview([]),
    overrides: {
      "accounts.connect": async () => {
        throw new Error("Google didn't give JAI access.");
      },
    },
  });
  const view = await open(client, ACCOUNTS);
  await until(() => button(view.container, "Add Google account"), "the page");
  await dom.click(button(view.container, "Add Google account"));
  await until(() => /Google didn’t sign in/.test(text(view)), "the failure");
  assert.match(text(view), /Google didn't give JAI access\. Nothing was saved\./);
  assert.doesNotMatch(text(view), /Finish in the browser/);
});

test("a sign-in left open by an earlier visit is ended, so the next tap starts a new one", async () => {
  const client = fakeClient({
    accounts: overview([]),
    overrides: {
      "accounts.connect": async () => {
        throw new Error("A sign-in is already open.");
      },
    },
  });
  const view = await open(client, ACCOUNTS);
  await until(() => button(view.container, "Add Google account"), "the page");
  await dom.click(button(view.container, "Add Google account"));
  await until(() => calls(client, "cancelSignIn").length === 1, "the cancel");
  assert.deepEqual(calls(client, "cancelSignIn")[0], ["cancelSignIn", "google"]);
});

test("an account sheet: the default one offers Disconnect only; another Google account can be made the default", async () => {
  const client = fakeClient({ accounts: overview([work, home]) });
  const view = await open(client, ACCOUNTS);
  await until(() => /nick@work\.example/.test(text(view)), "the accounts");
  await dom.click(button(view.container, "nick@work.example"));
  await until(() => sheetButton("Disconnect"), "the sheet");
  assert.equal(sheetButton("Make default for Google"), undefined);
  await dom.click(sheetButton("Disconnect"));
  await until(() => /Disconnect nick@work\.example\?/.test(doc().textContent), "the confirmation");
  await dom.click(sheetButton("Cancel"));
  await until(() => !sheetButton("Cancel"), "the sheet closed");
  await dom.click(button(view.container, "nick@home.example"));
  await until(() => sheetButton("Make default for Google"), "the sheet");
  await dom.click(sheetButton("Make default for Google"));
  await until(() => calls(client, "accounts.setDefault").length === 1, "the call");
  assert.deepEqual(calls(client, "accounts.setDefault")[0], [
    "accounts.setDefault",
    "google:nick@home.example",
  ]);
});

test("an account that needs signing in again offers Connect again, which starts that provider's sign-in", async () => {
  let reject;
  const client = fakeClient({
    accounts: overview([outlook]),
    overrides: { "accounts.connect": () => new Promise((_, no) => (reject = no)) },
  });
  const view = await open(client, ACCOUNTS);
  await until(() => /nick@outlook\.example/.test(text(view)), "the accounts");
  await dom.click(button(view.container, "nick@outlook.example"));
  await until(() => sheetButton("Connect again"), "the sheet");
  assert.equal(
    sheetButton("Make default for Outlook"),
    undefined,
    "a broken account is not a default",
  );
  await dom.click(sheetButton("Connect again"));
  await until(() => calls(client, "accounts.connect").length === 1, "the sign-in");
  assert.deepEqual(calls(client, "accounts.connect")[0], ["accounts.connect", "microsoft"]);
  reject(new Error("The operation was aborted"));
});

for (const [subject, sentence] of [
  [
    work,
    /Google is asked to end JAI’s access\. If that fails, remove JAI in your Google account\./,
  ],
  [outlook, /Microsoft keeps its record of the sign-in: remove JAI in your Microsoft account\./],
]) {
  test(`Disconnect ${subject.provider}: the confirmation says what leaves and what the provider keeps, and the call carries the account`, async () => {
    const client = fakeClient({ accounts: overview([subject]) });
    const view = await open(client, ACCOUNTS);
    await until(() => button(view.container, subject.address), "the accounts");
    await dom.click(button(view.container, subject.address));
    await until(() => sheetButton("Disconnect"), "the sheet");
    await dom.click(sheetButton("Disconnect"));
    await until(
      () => new RegExp(`Disconnect ${subject.address}\\?`).test(doc().textContent),
      "the confirmation",
    );
    assert.match(doc().textContent, /Its calendar, to-dos and mail leave this phone/);
    assert.match(doc().textContent, sentence);
    await dom.click(sheetButton("Disconnect"));
    await until(() => calls(client, "accounts.disconnect").length === 1, "the call");
    assert.deepEqual(calls(client, "accounts.disconnect")[0], ["accounts.disconnect", subject.id]);
  });
}

test("a Disconnect the host refuses keeps its sheet open with the sentence", async () => {
  const client = fakeClient({
    accounts: overview([work]),
    overrides: {
      "accounts.disconnect": async () => {
        throw new Error("Unknown account.");
      },
    },
  });
  const view = await open(client, ACCOUNTS);
  await until(() => button(view.container, work.address), "the accounts");
  await dom.click(button(view.container, work.address));
  await until(() => sheetButton("Disconnect"), "the sheet");
  await dom.click(sheetButton("Disconnect"));
  await until(() => /Disconnect nick@work\.example\?/.test(doc().textContent), "the confirmation");
  await dom.click(sheetButton("Disconnect"));
  await until(() => /Unknown account\./.test(doc().textContent), "the sentence");
  assert.ok(sheetButton("Disconnect"), "the sheet stays");
});

test("a provider with no client in this build says so on its Add row, and is not a button", async () => {
  const client = fakeClient({
    accounts: overview([], {
      clients: { google: null, microsoft: "Outlook sign-in is not set up in this build." },
    }),
  });
  const view = await open(client, ACCOUNTS);
  await until(() => /Add Outlook account/.test(text(view)), "the page");
  assert.match(text(view), /Add Outlook account.*Not set up in this build/);
  assert.doesNotMatch(button(view.container, "Add Google account").textContent, /Not set up/);
  assert.equal(
    button(view.container, "Add Outlook account"),
    undefined,
    "an off row is not a button",
  );
  assert.equal(calls(client, "accounts.connect").length, 0);
});

test("the page reads the accounts again when the host says one changed", async () => {
  const data = { accounts: overview([]) };
  const client = fakeClient(data);
  const view = await open(client, ACCOUNTS);
  await until(() => /Add Google account/.test(text(view)), "the page");
  assert.doesNotMatch(text(view), /nick@work/);
  data.accounts = overview([work]);
  await dom.run(() => client.emit({ kind: "accounts", provider: "google" }));
  await until(() => /nick@work\.example/.test(text(view)), "the new account");
});

test("back from the page goes to Settings", async () => {
  const view = await open(fakeClient({ accounts: three }), ACCOUNTS);
  await until(() => /nick@work\.example/.test(text(view)), "the page");
  await dom.click(button(view.container, "Back to Settings"));
  await until(() => win.history.state?.page === undefined, "Settings");
});

test("a double tap on Connect again starts one sign-in and cancels nothing", async () => {
  let reject;
  const client = fakeClient({
    accounts: overview([outlook]),
    overrides: {
      "accounts.connect": () => new Promise((_, no) => (reject = no)),
      cancelSignIn: async () => {},
    },
  });
  const view = await open(client, ACCOUNTS);
  await until(() => /nick@outlook\.example/.test(text(view)), "the accounts");
  await dom.click(button(view.container, "nick@outlook.example"));
  await until(() => sheetButton("Connect again"), "the sheet");
  const again = sheetButton("Connect again");
  await dom.run(() => {
    again.click();
    again.click();
  });
  await until(() => calls(client, "accounts.connect").length >= 1, "the sign-in");
  await dom.settle(100);
  assert.equal(calls(client, "accounts.connect").length, 1, "a second sign-in was started");
  assert.equal(calls(client, "cancelSignIn").length, 0, "the first was cancelled");
  assert.match(text(view), /Sign in to Outlook there/);
  reject(new Error("The operation was aborted"));
});

test("an account with Mail only is not offered as the default", async () => {
  const mailOnly = account("google", "nick@mail.example", {
    blocks: { calendar: false, tasks: false, mail: true },
  });
  const view = await open(fakeClient({ accounts: overview([work, mailOnly]) }), ACCOUNTS);
  await until(() => /nick@mail\.example/.test(text(view)), "the accounts");
  await dom.click(button(view.container, "nick@mail.example"));
  await until(() => sheetButton("Disconnect"), "the sheet");
  assert.equal(sheetButton("Make default for Google"), undefined);
});
