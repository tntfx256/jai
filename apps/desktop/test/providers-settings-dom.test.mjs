import test, { after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { stop as stopEsbuild } from "esbuild";
import React from "react";
import dom from "./fixtures/dom.mjs";
import { load } from "./fixtures/renderer-load.mjs";

// Settings > Providers as a person uses it: the real Settings dialog in a DOM over a fake of the main process's accounts. Every account, on
// every subscription, has one Remove (a trash can) and one confirmation; only its sentence says what happens to the sign-in.
const { SettingsDialog } = await load("SettingsDialog");
await stopEsbuild();
after(() => dom.close());
afterEach(() => dom.document.body.replaceChildren());
const { click, settle } = dom;
const doc = dom.document;

const account = (profileId, status, extra = {}) => ({
  id: "codex",
  profileId,
  email: `${profileId}@example.test`,
  status,
  ...extra,
});
function fake(...rows) {
  const f = { rows, removed: [] };
  f.api = {
    providerStatus: async () => [...f.rows],
    signOutProviderAccount: async (id, profileId) => {
      f.removed.push([id, profileId]);
      f.rows = f.rows.filter((row) => row.profileId !== profileId);
    },
    getSettings: async () => ({}),
    routes: async () => [],
  };
  return f;
}
const button = (label) => doc.querySelector(`button[aria-label="${label}"]`);
const confirm = () => doc.querySelector('[data-slot="alert-dialog-footer"] button:last-child');
const names = () => [...doc.querySelectorAll(".provider-account-name")].map((n) => n.textContent);
const open = async (f) => {
  const view = await dom.mount(
    React.createElement(SettingsDialog, {
      open: true,
      onClose() {},
      api: f.api,
      preview: true,
      initialSection: "providers",
    }),
  );
  await settle(20);
  return view;
};

for (const [status, sentence] of [
  ["connected", "JAI signs it out and stops using it."],
  ["signed-out", "JAI stops using it."],
])
  test(`Remove asks first, then takes the ${status} account off the list`, async () => {
    const f = fake(account("one", status), account("two", "connected"));
    const view = await open(f);
    await click(button("Remove one@example.test"));
    await settle(20);
    assert.deepEqual(f.removed, []);
    assert.equal(
      [...doc.querySelectorAll('[data-slot="alert-dialog-title"]')].at(-1).textContent,
      "Remove one@example.test?",
    );
    assert.equal(doc.querySelector('[data-slot="alert-dialog-description"]').textContent, sentence);
    assert.equal(confirm().textContent, "Remove");
    await click(confirm());
    await settle(50);
    assert.deepEqual(f.removed, [["codex", "one"]]);
    assert.deepEqual(names(), ["two@example.test"]);
    assert.equal(doc.activeElement.getAttribute("aria-label"), "Continue with ChatGPT");
    await view.unmount();
  });

test("a signed-out account offers signing back in and removing", async () => {
  const view = await open(fake(account("one", "signed-out")));
  assert.ok(button("Sign back in one@example.test"));
  assert.ok(button("Remove one@example.test"));
  assert.equal(Boolean(button("Sign out one@example.test")), false);
  await view.unmount();
});

test("Claude accounts are listed like OpenAI's; the Terminal's is only removed from JAI", async () => {
  const claude = (profileId, extra = {}) => ({
    id: "claude",
    profileId,
    email: `${profileId}@example.test`,
    status: "connected",
    ...extra,
  });
  const f = fake(
    claude("terminal", { keepsCliSignIn: true, detail: "Claude Code in Terminal" }),
    claude("added"),
  );
  f.signedIn = [];
  f.api.signInProvider = async (id, profileId) => f.signedIn.push([id, profileId]);
  const view = await open(f);
  const card = doc.querySelector('[data-provider="claude"]');
  assert.deepEqual(
    [...card.querySelectorAll(".provider-account-name")].map((n) => n.textContent),
    ["terminal@example.test", "added@example.test"],
  );
  assert.ok(button("Remove added@example.test"));
  assert.equal(Boolean(button("Sign out added@example.test")), false);
  await click(button("Remove terminal@example.test"));
  await settle(20);
  assert.match(
    doc.querySelector('[data-slot="alert-dialog-description"]').textContent,
    /^JAI stops using it\. Claude Code in Terminal stays signed in\.$/,
  );
  assert.equal(confirm().textContent, "Remove");
  await click(confirm());
  await settle(50);
  assert.deepEqual(f.removed, [["claude", "terminal"]]);
  await click(button("Add Anthropic account"));
  await settle(50);
  assert.deepEqual(f.signedIn, [["claude", undefined]]);
  await view.unmount();
});

test("without Claude Code, the Anthropic card says to install it and cannot add an account", async () => {
  const view = await open(
    fake({
      id: "claude",
      status: "unavailable",
      signInAvailable: false,
      detail: "Install or update Claude Code to use your subscription in JAI.",
    }),
  );
  assert.match(
    doc.querySelector('[data-provider="claude"]').textContent,
    /Install or update Claude Code/,
  );
  assert.equal(button("Add Anthropic account").disabled, true);
  await view.unmount();
});

test("a Terminal signed in without a subscription does not stop adding a Claude account", async () => {
  const view = await open(
    fake({
      id: "claude",
      profileId: "terminal",
      email: "terminal@example.test",
      status: "signed-out",
      keepsCliSignIn: true,
      signInAvailable: false,
      detail: "Signed in without a Claude subscription",
    }),
  );
  assert.equal(button("Add Anthropic account").disabled, false);
  assert.equal(Boolean(button("Sign back in terminal@example.test")), false);
  assert.ok(button("Remove terminal@example.test"));
  await view.unmount();
});

test("Google accounts get the same card: + to add, rows named by plan, the Terminal's only removed", async () => {
  const google = (profileId, extra = {}) => ({
    id: "antigravity",
    profileId,
    account: "Google AI Pro",
    status: "connected",
    ...extra,
  });
  const f = fake(
    google("terminal", { keepsCliSignIn: true, detail: "Antigravity CLI in Terminal" }),
    google("added", { account: "Google AI Pro 2" }),
  );
  f.signedIn = [];
  f.api.signInProvider = async (id, profileId) => f.signedIn.push([id, profileId]);
  const view = await open(f);
  const card = doc.querySelector('[data-provider="antigravity"]');
  assert.deepEqual(
    [...card.querySelectorAll(".provider-account-name")].map((n) => n.textContent),
    ["Google AI Pro", "Google AI Pro 2"],
  );
  assert.match(card.textContent, /Connected · Antigravity CLI in Terminal/);
  assert.equal(Boolean(button("Sign in to Antigravity")), false);
  await click(button("Remove Google AI Pro"));
  await settle(20);
  assert.equal(
    doc.querySelector('[data-slot="alert-dialog-description"]').textContent,
    "JAI stops using it. Antigravity CLI in Terminal stays signed in.",
  );
  await click(confirm());
  await settle(50);
  assert.deepEqual(f.removed, [["antigravity", "terminal"]]);
  await click(button("Add Google account"));
  await settle(50);
  assert.deepEqual(f.signedIn, [["antigravity", undefined]]);
  await view.unmount();
});

test("without Antigravity CLI, the Google card says to install it and cannot add an account", async () => {
  const view = await open(
    fake({
      id: "antigravity",
      status: "unavailable",
      signInAvailable: false,
      detail: "Install or update Google Antigravity CLI to use it in JAI.",
    }),
  );
  assert.match(doc.querySelector('[data-provider="antigravity"]').textContent, /Install or update/);
  assert.equal(button("Add Google account").disabled, true);
  await view.unmount();
});
