import test, { after } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { stop } from "esbuild";
import dom from "./fixtures/dom.mjs";
import { load } from "./fixtures/renderer-load.mjs";
const { PluginAccounts } = await load("PluginAccounts");
await stop();
after(() => dom.close());
const doc = dom.document;

async function mounted(t, accounts, answers = {}) {
  const calls = [];
  let changed = 0;
  const account = async ({ lineage, kind, id }) => {
    assert.equal(lineage, "one");
    if (kind !== "list") calls.push(id === undefined ? [kind] : [kind, id]);
    if (kind === "list") return structuredClone(accounts);
    return answers[kind]?.(id);
  };
  const manifest = { signIn: { title: "Example account", help: "For your team.", needed: true } };
  const view = await dom.mount(
    React.createElement(PluginAccounts, {
      plugin: { id: "example/one", lineage: "one", manifest },
      account,
      onChanged: async () => void changed++,
    }),
  );
  t.after(() => view.unmount());
  await dom.settle();
  return { calls, view, changed: () => changed };
}
const text = () => doc.body.textContent;
const button = (name) => [...doc.querySelectorAll("button")].find((b) => b.textContent === name);
const press = async (name) => {
  await dom.click(button(name));
  await dom.settle();
};

test("the person signs in, sees that the browser is next, and can cancel", async (t) => {
  const accounts = [];
  let finish;
  const { calls, changed } = await mounted(t, accounts, {
    signIn: () => new Promise((resolve) => (finish = resolve)),
    cancel: () => finish({ signedIn: false }),
  });
  assert.match(
    text(),
    /Example account.*Needed.*Written by the plugin example\/one, not by JAI.*For your team\./,
  );
  await press("Sign In…");
  assert.match(text(), /Finish in the browser\./);
  assert.equal(button("Sign In…").disabled, true);
  await press("Cancel");
  assert.match(text(), /Not signed in/);
  assert.equal(button("Cancel"), undefined);
  await press("Sign In…");
  accounts.push({ id: "a", label: "ada@fixture.example", inUse: true });
  finish({ signedIn: true });
  await dom.settle();
  assert.match(text(), /ada@fixture\.example.*In use/);
  assert.doesNotMatch(text(), /Needed/);
  assert.ok(button("Add Account…"));
  assert.deepEqual(calls, [["signIn", null], ["cancel"], ["signIn", null]]);
  assert.equal(changed(), 2);
});

test("accounts are used, signed in again and signed out, and a sign-out the plugin could not finish says so", async (t) => {
  const accounts = [
    { id: "a", label: "Ada", inUse: true },
    { id: "b", label: "Bob", inUse: false },
  ];
  let told = true;
  const { calls } = await mounted(t, accounts, {
    use: (id) => accounts.forEach((account) => (account.inUse = account.id === id)),
    signIn: () => {
      throw new Error("the plugin's own words");
    },
    signOut: (id) => {
      accounts.splice(
        accounts.findIndex((account) => account.id === id),
        1,
      );
      return { told };
    },
  });
  assert.equal(button("Use").getAttribute("aria-label"), "Use Bob");
  await press("Use");
  assert.match(text(), /Using Bob/);
  await press("Sign In Again");
  assert.match(doc.querySelector('[role="alert"]').textContent, /Couldn’t sign in/);
  assert.doesNotMatch(text(), /own words/);
  await press("Sign Out");
  assert.match(text(), /Signed out$/);
  told = false;
  await press("Sign Out");
  assert.match(text(), /remove its access on the service’s own page too/);
  assert.deepEqual(calls, [
    ["use", "b"],
    ["signIn", "b"],
    ["signOut", "a"],
    ["signOut", "b"],
  ]);
});

test("closing the page gives up a sign-in that is still open", async (t) => {
  const { calls, view } = await mounted(t, [], { signIn: () => new Promise(() => {}) });
  await press("Sign In…");
  await view.unmount();
  assert.deepEqual(calls.at(-1), ["cancel"]);
});

test("a sign-out the plugin could not finish is told, also when the accounts can't be read then", async (t) => {
  const accounts = [{ id: "a", label: "Ada", inUse: true }];
  await mounted(t, accounts, {
    signOut: () => {
      // The list can't be copied any more, so reading it fails.
      accounts.push(() => {});
      return { told: false };
    },
    signIn: () => ({ signedIn: false, busy: true }),
  });
  await press("Add Account…");
  assert.match(text(), /Another plugin’s sign-in is open/);
  await press("Sign Out");
  assert.match(
    doc.querySelector('[role="alert"]').textContent,
    /remove its access on the service’s own page too\. Couldn’t read the accounts\./,
  );
});
