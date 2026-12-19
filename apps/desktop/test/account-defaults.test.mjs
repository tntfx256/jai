import test from "node:test";
import assert from "node:assert/strict";
import {
  chooseAccount,
  forgetAccount,
  newTones,
  settleDefaults,
  shownDefaults,
} from "@jai/accounts/account-defaults";

// Which account takes a new item that names none, the order accounts were added in and their colours (account-defaults.ts,
// docs/design/account-colors.md, "Build plan"). Invented accounts.

const view = (provider, address, { blocks, state = "connected" } = {}) => ({
  id: `${provider}:${address}`,
  provider,
  address,
  state,
  blocks: { calendar: true, tasks: true, mail: true, ...blocks },
  missing: [],
});
const mailOnly = { calendar: false, tasks: false };
const G = view("google", "a@g.test");
const G2 = view("google", "b@g.test");
const O = view("microsoft", "o@o.test");

const choose = (views, defaults, ask = {}) =>
  chooseAccount(views, defaults, { block: "calendar", ...ask });
const took = (out) => [out.view?.id, out.byDefault];

test("new accounts join the order as added; a provider's first with a calendar or todos is its default, the oldest overall", () => {
  const first = settleDefaults([O], null);
  assert.deepEqual(first, {
    order: [O.id],
    microsoft: O.id,
    provider: "microsoft",
  });
  // Gmail added later leaves the earlier picks alone.
  const next = settleDefaults([G, O], first);
  assert.deepEqual(next, {
    order: [O.id, G.id],
    google: G.id,
    microsoft: O.id,
    provider: "microsoft",
  });
  // The same accounts again change nothing, whatever order they are listed in.
  assert.deepEqual(settleDefaults([O, G], next), next);
});

test("with no order kept yet, the first Gmail sign-in goes first and the rest as listed", () => {
  const out = settleDefaults([G, G2, O], null, G2.id);
  assert.deepEqual(out.order, [G2.id, G.id, O.id]);
  assert.equal(out.google, G2.id);
  assert.equal(out.provider, "google");
});

test("a mail-only account is not made the default while another can be", () => {
  const old = view("google", "old@g.test", { blocks: mailOnly });
  const out = settleDefaults([old, G], null, old.id);
  assert.equal(out.google, G.id);
  assert.deepEqual(settleDefaults([old], null), { order: [old.id] });
  assert.equal(shownDefaults([old], { order: [old.id] }).google, old.id);
});

test("removing the default names the next one; removing a provider's last moves the pick between providers", () => {
  const all = settleDefaults([G, G2, O], null);
  const without = settleDefaults([G2, O], forgetAccount(all, G.id));
  assert.equal(without.google, G2.id);
  assert.equal(without.provider, "google");
  const none = settleDefaults([O], forgetAccount(without, G2.id));
  assert.equal(none.google, undefined);
  assert.equal(none.provider, "microsoft");
});

test("a default that can't be read is kept, not replaced by settling", () => {
  const all = settleDefaults([G, G2], null);
  assert.equal(settleDefaults([G2], all).google, G.id);
});

test("a named account takes it, without the default mark; at both providers it has to say which", () => {
  const defaults = settleDefaults([G, G2, O], null);
  assert.deepEqual(took(choose([G, G2, O], defaults, { account: "B@g.test" })), [G2.id, false]);
  const twin = view("microsoft", "a@g.test");
  assert.match(choose([G, twin], defaults, { account: "a@g.test" }).refuse, /Say which account/);
  assert.deepEqual(
    took(choose([G, twin], defaults, { account: "a@g.test", provider: "microsoft" })),
    [twin.id, false],
  );
  assert.match(choose([G], defaults, { account: "no@x.test" }).refuse, /isn’t connected/);
  const old = view("google", "old@g.test", { blocks: mailOnly });
  assert.match(choose([old], defaults, { account: old.address }).refuse, /has no Calendar/);
});

test("naming nothing takes the picked provider's default; naming a provider takes its default", () => {
  const views = [G, G2, O];
  const defaults = { ...settleDefaults(views, null), google: G2.id, provider: "microsoft" };
  assert.deepEqual(took(choose(views, defaults)), [O.id, true]);
  assert.deepEqual(took(choose(views, defaults, { provider: "google" })), [G2.id, true]);
  assert.deepEqual(took(choose(views, { ...defaults, provider: "google" })), [G2.id, true]);
});

test("one account is never called the default", () => {
  assert.deepEqual(took(choose([O], settleDefaults([O], null))), [O.id, false]);
  const views = [G, O];
  assert.deepEqual(took(choose(views, settleDefaults(views, null), { provider: "google" })), [
    G.id,
    false,
  ]);
});

test("a signed-out default is chosen all the same, for the caller to refuse: it is never passed over", () => {
  const out = { ...G, state: "reconnect" };
  const views = [out, G2, O];
  const defaults = settleDefaults(views, null);
  assert.deepEqual(took(choose(views, defaults)), [G.id, true]);
});

test("a named provider is never swapped for the other", () => {
  const old = view("google", "old@g.test", { blocks: mailOnly });
  const views = [old, O];
  const out = choose(views, settleDefaults(views, null), { provider: "google" });
  assert.match(out.refuse, /No Google account with Calendar/);
});

test("a default that can't be read is refused, never passed over, across providers too", () => {
  const defaults = settleDefaults([G, O], null);
  // Its record couldn't be read, so only the Outlook account is listed.
  for (const ask of [{}, { provider: "google" }])
    assert.match(choose([O], defaults, ask).refuse, /default Google account can’t be read/);
  // Naming the other provider or account still works.
  assert.equal(choose([O], defaults, { provider: "microsoft" }).view.id, O.id);
  assert.equal(choose([O], defaults, { account: O.address }).view.id, O.id);
});

test("a default without the part: the only one with it takes it, several have to be named", () => {
  const noMail = view("google", "cal@g.test", { blocks: { mail: false } });
  const defaults = settleDefaults([noMail, G], null);
  assert.deepEqual(took(choose([noMail, G], defaults, { block: "mail" })), [G.id, false]);
  assert.match(
    choose([noMail, G, G2], defaults, { block: "mail" }).refuse,
    /Say which account: a@g\.test \(google\), b@g\.test \(google\)/,
  );
  // With no provider named, the other provider's default takes what the picked one has nothing for.
  assert.deepEqual(
    took(choose([noMail, O], settleDefaults([noMail, O], null), { block: "mail" })),
    [O.id, false],
  );
});

test("accounts with mail only: a draft goes to the first added", () => {
  const a = view("google", "x@g.test", { blocks: mailOnly });
  const b = view("google", "y@g.test", { blocks: mailOnly });
  const defaults = settleDefaults([a, b], null, b.id);
  assert.deepEqual(took(choose([a, b], defaults, { block: "mail" })), [b.id, true]);
});

test("each new address gets a colour no other has, red last, and keeps one already picked", () => {
  const order = [G.id, G2.id, O.id];
  assert.deepEqual(newTones([O, G, G2], order, {}), {
    "a@g.test": "accent",
    "b@g.test": "green",
    "o@o.test": "purple",
  });
  assert.deepEqual(newTones([G, G2, O], order, { "b@g.test": "accent" }), {
    "a@g.test": "green",
    "o@o.test": "purple",
  });
  assert.equal(newTones([G], order, { "a@g.test": "red" }), null);
  const many = Array.from({ length: 7 }, (_, i) => view("google", `${i}@g.test`));
  const tones = Object.values(
    newTones(
      many,
      many.map((v) => v.id),
      {},
    ),
  );
  assert.deepEqual(tones.slice(0, 6), ["accent", "green", "purple", "teal", "orange", "red"]);
  assert.equal(tones[6], "accent");
});
