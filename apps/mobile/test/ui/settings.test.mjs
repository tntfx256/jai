// Settings, Providers and Model over a fake bridge, rendered into a DOM (docs/mobile-step-3-plan.md, P4c-a): the rows and what they read,
// the key sheet and what it asks of the host (and the engine's own sentence when a key is not accepted), sign-in and its Cancel, sign-out and
// removal with their confirmations, the choice sheets, Appearance, and Erase with its refusal.
import test, { after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stop } from "esbuild";
import React from "react";
import dom from "../../../desktop/test/fixtures/dom.mjs";
import { fakeClient, load } from "../fixtures/ui-load.mjs";

const ui = await load("App.tsx", "state.ts", "nav.ts", "screens/SettingsTab.tsx", "appearance.ts");
await stop();
const h = React.createElement;
const win = dom.win;
const savedAppearance = new Map();
let rejectThemeErase = false;
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (key) => savedAppearance.get(key) ?? null,
    setItem: (key, value) => savedAppearance.set(key, value),
    removeItem: (key) => {
      if (key === "themes.json" && rejectThemeErase) throw new Error("test storage failure");
      savedAppearance.delete(key);
    },
  },
});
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
const PROVIDERS = { tab: "settings", page: "providers", depth: 2 };
const MODEL = { tab: "settings", page: "model", depth: 2 };
const gpt = {
  id: "codex:gpt-6.3-astra",
  provider: "codex",
  model: "gpt-6.3-astra",
  displayName: "GPT 6.3 Astra",
};
const nobody = [
  { id: "codex", status: "signed-out", account: "ChatGPT" },
  { id: "openrouter", status: "signed-out" },
  { id: "orcarouter", status: "signed-out" },
];
const signedIn = [
  {
    id: "codex",
    status: "connected",
    profileId: "acct-1",
    account: "ChatGPT",
    email: "nick@example.com",
  },
  { id: "openrouter", status: "connected" },
  { id: "orcarouter", status: "signed-out" },
];
const tavily = (state) => [
  { family: "web", choices: [{ key: "tavily@1", settings: [{ id: "tavily", state }] }] },
];

test("Settings: the rows with a value behind them, Mac off with its line, and Erase last", async () => {
  const view = await open(fakeClient({ routes: [gpt], providers: signedIn }), SETTINGS);
  await until(() => /Providers.*Ready/.test(text(view)), "the rows");
  assert.match(text(view), /Mac.*No Mac\. Linking comes in a later version/);
  assert.match(text(view), /Model.*Automatic/);
  assert.match(text(view), /Instructions.*JAI/);
  assert.match(text(view), /Memory.*On/);
  assert.match(text(view), /Appearance.*System/);
  assert.match(text(view), /Erase all data on this phone/);
  assert.match(text(view), /Google and Microsoft.*Not connected/);
});

test("Model is off, with its reason, when no subscription can run Automatic", async () => {
  const keyOnly = { id: "or:m", provider: "openrouter", model: "m", billing: "key" };
  const view = await open(fakeClient({ routes: [keyOnly], providers: signedIn }), SETTINGS);
  await until(() => /Model.*Needs a ChatGPT sign-in/.test(text(view)), "the Model row");
  assert.equal(button(view.container, "Model"), undefined, "an off row is not a button");
});

test("Providers: a connected plan and a saved key, with Sign out, Replace and Remove; Tavily has its row", async () => {
  const view = await open(
    fakeClient({ routes: [gpt], providers: signedIn, toolPlugins: tavily("missing") }),
    PROVIDERS,
  );
  await until(() => /Connected/.test(text(view)), "the rows");
  assert.match(text(view), /ChatGPT.*Connected · nick@example\.com/);
  assert.match(text(view), /OpenRouter.*Key saved/);
  assert.match(text(view), /OrcaRouter.*No key/);
  assert.match(text(view), /Claude.*Needs a Mac/);
  assert.match(text(view), /Tavily.*No key/);
  assert.ok(button(view.container, "Sign out"));
  assert.ok(button(view.container, "Replace"));
  assert.ok(button(view.container, "Remove"));
});

test("a key is typed, checked and saved; the page asks what is ready again; the engine's sentence stays in the sheet when it is refused", async () => {
  let refuse = true;
  const client = fakeClient({
    routes: [],
    providers: nobody,
    toolPlugins: tavily("missing"),
    overrides: {
      saveProviderKey: async () => {
        if (refuse) throw new Error("OpenRouter says that key is not valid.");
      },
    },
  });
  const view = await open(client, PROVIDERS);
  await until(() => button(view.container, "Add key"), "the rows");
  await dom.click(button(view.container, "Add key"));
  await until(() => doc().querySelector('input[aria-label="OpenRouter key"]'), "the key sheet");
  assert.equal(sheetButton("Save").disabled, true, "no key, no Save");
  const field = doc().querySelector('input[aria-label="OpenRouter key"]');
  await dom.type(field, "sk-or-v1-wrong");
  await dom.click(sheetButton("Save"));
  await until(
    () => /OpenRouter says that key is not valid\./.test(doc().textContent),
    "the refusal",
  );
  assert.ok(doc().querySelector('input[aria-label="OpenRouter key"]'), "the sheet stays");
  assert.deepEqual(calls(client, "saveProviderKey")[0], [
    "saveProviderKey",
    "openrouter",
    "sk-or-v1-wrong",
  ]);
  refuse = false;
  const reads = calls(client, "providerStatus").length;
  await dom.type(doc().querySelector('input[aria-label="OpenRouter key"]'), "sk-or-v1-right");
  await dom.click(sheetButton("Save"));
  await until(() => !doc().querySelector('input[aria-label="OpenRouter key"]'), "the sheet closed");
  await until(() => calls(client, "providerStatus").length > reads, "the status read again");
});

test("Tavily's key goes to the tool secret, not to a router", async () => {
  const client = fakeClient({ routes: [], providers: nobody, toolPlugins: tavily("missing") });
  const view = await open(client, PROVIDERS);
  await until(() => /Tavily/.test(text(view)) && button(view.container, "Add key"), "the rows");
  const adds = [...view.container.querySelectorAll("button")].filter(
    (b) => b.textContent === "Add key",
  );
  await dom.click(adds.at(-1));
  await until(() => doc().querySelector('input[aria-label="Tavily key"]'), "the key sheet");
  assert.match(doc().textContent, /saved as typed/);
  await dom.type(doc().querySelector('input[aria-label="Tavily key"]'), "tvly-abc");
  await dom.click(sheetButton("Save"));
  await until(() => calls(client, "saveToolSecret").length === 1, "the call");
  assert.deepEqual(calls(client, "saveToolSecret")[0], ["saveToolSecret", "tavily", "tvly-abc"]);
  assert.equal(calls(client, "saveProviderKey").length, 0);
});

test("Remove and Sign out ask first, say what stays, and do nothing until confirmed", async () => {
  const client = fakeClient({ routes: [gpt], providers: signedIn, toolPlugins: tavily("missing") });
  const view = await open(client, PROVIDERS);
  await until(() => button(view.container, "Remove"), "the rows");
  await dom.click(button(view.container, "Remove"));
  await until(() => /Remove the OpenRouter key\?/.test(doc().textContent), "the confirmation");
  assert.match(doc().textContent, /Chats that used it stay/);
  assert.equal(calls(client, "removeProviderKey").length, 0);
  await dom.click(sheetButton("Cancel"));
  await until(() => !/Remove the OpenRouter key\?/.test(doc().textContent), "it closed");
  assert.equal(calls(client, "removeProviderKey").length, 0);
  await dom.click(button(view.container, "Remove"));
  await until(() => /Remove the OpenRouter key\?/.test(doc().textContent));
  await dom.click(sheetButton("Remove"));
  await until(() => calls(client, "removeProviderKey").length === 1, "the call");
  assert.deepEqual(calls(client, "removeProviderKey")[0], ["removeProviderKey", "openrouter"]);
  await until(() => win.history.state.sheet === undefined, "the sheet closed");
  await until(() => button(view.container, "Sign out"), "the rows again");
  await dom.click(button(view.container, "Sign out"));
  await until(() => /Sign out of ChatGPT\?/.test(doc().textContent), "the confirmation");
  assert.match(doc().textContent, /Your chats stay/);
  assert.equal(calls(client, "signOutProviderAccount").length, 0);
});

test("ChatGPT sign-in: 'Finish in the browser' with Cancel; Cancel is the person's, not a failure; a real failure says nothing was saved", async () => {
  let end;
  const client = fakeClient({
    routes: [],
    providers: nobody,
    overrides: {
      signInProvider: () => new Promise((_resolve, reject) => (end = reject)),
    },
  });
  const view = await open(client, PROVIDERS);
  await until(() => button(view.container, "Continue with ChatGPT"), "the rows");
  await dom.click(button(view.container, "Continue with ChatGPT"));
  await until(() => /Finish in the browser/.test(text(view)), "the notice");
  await dom.click(button(view.container, "Cancel"));
  assert.equal(calls(client, "cancelSignIn").length, 1);
  assert.deepEqual(calls(client, "cancelSignIn")[0], ["cancelSignIn", "codex"]);
  await dom.run(() => end(new Error("Sign-in was cancelled.")));
  await until(() => !/Finish in the browser/.test(text(view)), "the notice gone");
  assert.doesNotMatch(text(view), /didn’t sign in/);
  await dom.click(button(view.container, "Continue with ChatGPT"));
  await until(() => /Finish in the browser/.test(text(view)));
  await dom.run(() => end(new Error("OpenAI sign-in timed out.")));
  await until(() => /ChatGPT didn’t sign in/.test(text(view)), "the failure");
  assert.match(text(view), /OpenAI sign-in timed out\. Nothing was saved\. Try again\./);
});

test("Instructions and Memory: the choice sheet writes the setting the Mac writes, and the row shows it", async () => {
  const client = fakeClient({ routes: [gpt], providers: signedIn, settings: {} });
  const view = await open(client, SETTINGS);
  await until(() => button(view.container, "Instructions"), "the rows");
  await dom.click(button(view.container, "Instructions"));
  await until(() => button(doc(), "None"), "the sheet");
  assert.equal(button(doc(), "JAI").getAttribute("aria-checked"), "true");
  await dom.click(button(doc(), "None"));
  await until(() => calls(client, "setSetting").length === 1, "the call");
  assert.deepEqual(calls(client, "setSetting")[0], ["setSetting", "instructions", "none@1"]);
  await until(() => /Instructions.*None/.test(text(view)), "the row");
  await dom.click(button(view.container, "Memory"));
  await until(() => button(doc(), "Off"), "the sheet");
  await dom.click(button(doc(), "Off"));
  await until(() => calls(client, "setSetting").length === 2);
  assert.deepEqual(calls(client, "setSetting")[1], ["setSetting", "memory", "none@1"]);
  await until(() => /Memory.*Off/.test(text(view)), "the row");
});

test("Appearance: a choice sets the theme at once, and System follows the phone again", async () => {
  const view = await open(fakeClient({ routes: [gpt], providers: signedIn }), SETTINGS);
  await until(() => button(view.container, "Appearance"), "the rows");
  await dom.click(button(view.container, "Appearance"));
  await until(() => button(doc(), "Dark"), "the sheet");
  await dom.click(button(doc(), "Dark"));
  assert.equal(button(doc(), "Dark").getAttribute("aria-checked"), "true");
  assert.ok(button(doc(), "Dark").querySelector('[aria-label="Selected"]'));
  assert.ok(button(doc(), "Dark").classList.contains("min-h-12"));
  assert.ok(button(doc(), "Done").classList.contains("min-h-12"));
  await until(() => /Appearance.*Dark/.test(text(view)), "the row");
  assert.equal(dom.document.documentElement.dataset.theme, "dark");
  await dom.click(button(doc(), "Done"));
  await until(() => !button(doc(), "Done"), "appearance closes");
  await dom.click(button(view.container, "Appearance"));
  await until(() => button(doc(), "Light"));
  await dom.click(button(doc(), "Light"));
  await until(() => /Appearance.*Light/.test(text(view)));
  assert.equal(dom.document.documentElement.dataset.theme, "light");
  await dom.click(button(doc(), "Done"));
});

test("Appearance imports a bounded local theme file and removes the active theme without Core settings writes", async () => {
  const oldStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const values = new Map();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, value),
      removeItem: (key) => values.delete(key),
    },
  });
  const client = fakeClient();
  const view = await open(client, SETTINGS);
  const pick = async (file) => {
    const input = doc().querySelector('input[aria-label="Theme file"]');
    assert.ok(input);
    assert.equal(
      input.hasAttribute("accept"),
      false,
      "native picker must not disable unknown MIME types for .jaitheme",
    );
    Object.defineProperty(input, "files", { configurable: true, value: [file] });
    await React.act(async () => input.dispatchEvent(new win.Event("change", { bubbles: true })));
  };
  try {
    await dom.click(button(view.container, "Appearance"));
    await until(() => button(doc(), "Add Theme…"));
    const appearanceCard = button(doc(), "Add Theme…").closest('[data-slot="card"]');
    assert.ok(
      appearanceCard.classList.contains("overflow-auto"),
      "all theme rows remain reachable on short screens",
    );
    assert.match(appearanceCard.className, /max-h-\[calc\(100dvh_-/);
    // Native picker change supplies a File. Refuse the size limit before reading it.
    await pick({
      size: 65537,
      arrayBuffer: () => {
        throw new Error("oversized input must not be read");
      },
    });
    await until(() => /Theme exceeds the 64 KiB limit/.test(doc().textContent));
    await pick(new File(["{invalid"], "bad.jaitheme", { type: "application/octet-stream" }));
    await until(() => /Invalid JSON/.test(doc().textContent));
    assert.equal(values.has("themes.json"), false);
    const file = new File(
      [readFileSync(new URL("../../../../examples/themes/forest.jaitheme", import.meta.url))],
      "forest.jaitheme",
      { type: "application/octet-stream" },
    );
    await pick(file);
    await until(() => button(doc(), "Install Theme"));
    assert.ok(button(doc(), "Install Theme").classList.contains("min-h-12"));
    assert.ok(button(doc(), "License").classList.contains("min-h-12"));
    // The existing system Back closes the appearance sheet and its nested preview without writing a theme.
    await dom.run(() => ui.navigation.closeSheet());
    await until(() => !button(doc(), "Install Theme"), "preview closes with sheet");
    assert.equal(ui.getThemeAppearance().store.activeId, null);
    assert.equal(values.get("themes.json"), undefined);
    await dom.click(button(view.container, "Appearance"));
    await until(() => button(doc(), "Add Theme…"));
    assert.ok(button(doc(), "Add Theme…").classList.contains("min-h-12"));
    await pick(file);
    await until(() => button(doc(), "Install Theme"));
    await dom.click(button(doc(), "Install Theme"));
    await until(() => ui.getThemeAppearance().store.activeId === "example/forest");
    assert.equal(JSON.parse(values.get("themes.json")).activeId, "example/forest");
    assert.equal(dom.document.documentElement.dataset.themeId, "example/forest");
    await dom.click(button(doc(), "Dark"));
    assert.equal(button(doc(), "Dark").getAttribute("aria-checked"), "true");
    assert.ok(button(doc(), "Dark").querySelector('[aria-label="Selected"]'));
    assert.equal(dom.document.documentElement.dataset.theme, "dark");
    assert.equal(ui.getThemeAppearance().store.activeId, "example/forest");
    assert.equal(calls(client, "setSetting").length, 0);
    assert.ok(button(doc(), "Remove Forest").classList.contains("min-h-12"));
    await dom.click(button(doc(), "Remove Forest"));
    await until(() => ui.getThemeAppearance().store.activeId === null);
    assert.deepEqual(JSON.parse(values.get("themes.json")).themes, []);
    assert.equal(dom.document.documentElement.dataset.themeId, undefined);
    assert.equal(dom.document.documentElement.dataset.theme, "dark");
    const ocean = JSON.parse(
      readFileSync(new URL("../../../../examples/themes/ocean.jaitheme", import.meta.url)),
    );
    const files = [ocean, { ...ocean, version: "1.1.0" }];
    for (const [index, theme] of files.entries()) {
      await pick(
        new File([JSON.stringify(theme)], "ocean.jaitheme", { type: "application/octet-stream" }),
      );
      const action = index ? "Replace Theme" : "Install Theme";
      await until(() => button(doc(), action));
      await dom.click(button(doc(), action));
      await until(() => ui.getThemeAppearance().store.themes[0]?.version === theme.version);
    }
    await dom.click(button(doc(), "Light"));
    assert.equal(dom.document.documentElement.dataset.theme, "light");
    assert.equal(ui.getThemeAppearance().store.activeId, ocean.id);
    await dom.click(button(doc(), "Remove Ocean"));
    await until(() => ui.getThemeAppearance().store.activeId === null);
    assert.equal(dom.document.documentElement.dataset.theme, "light");
    assert.equal(calls(client, "setSetting").length, 0);
    await dom.click(button(doc(), "Done"));
  } finally {
    await React.act(async () => ui.eraseThemeAppearance());
    if (oldStorage) Object.defineProperty(globalThis, "localStorage", oldStorage);
    else delete globalThis.localStorage;
  }
});

test("Model: Quick and Reasoning each choose among the subscription models, or Automatic", async () => {
  const client = fakeClient({
    routes: [
      gpt,
      { ...gpt, id: "codex:gpt-6.2-sol", model: "gpt-6.2-sol", displayName: "GPT 6.2 Sol" },
    ],
    providers: signedIn,
    settings: {},
  });
  const view = await open(client, MODEL);
  await until(() => button(view.container, "Quick"), "the rows");
  assert.match(text(view), /Quick.*Automatic/);
  await dom.click(button(view.container, "Quick"));
  await until(() => button(doc(), "GPT 6.3 Astra"), "the sheet");
  await dom.click(button(doc(), "GPT 6.3 Astra"));
  await until(() => calls(client, "setSetting").length === 1, "the call");
  assert.deepEqual(calls(client, "setSetting")[0], [
    "setSetting",
    "automaticQuick",
    "codex:gpt-6.3-astra",
  ]);
});

test("Erase: asks first, runs, and the host's refusal while a reply runs is said in the sheet", async () => {
  let refuse = true;
  const client = fakeClient({
    routes: [gpt],
    providers: signedIn,
    overrides: {
      eraseAll: async () => {
        if (refuse) throw new Error("A reply is still running. Stop it first, then erase.");
      },
    },
  });
  const view = await open(client, SETTINGS);
  await until(() => button(view.container, "Erase all data on this phone"), "the rows");
  await dom.click(button(view.container, "Erase all data on this phone"));
  await until(() => /Erase all data on this phone\?/.test(doc().textContent), "the sheet");
  assert.match(doc().textContent, /can’t be undone/);
  assert.equal(calls(client, "eraseAll").length, 0);
  await dom.click(sheetButton("Erase"));
  await until(
    () => /A reply is still running\. Stop it first, then erase\./.test(doc().textContent),
    "the refusal",
  );
  assert.equal(calls(client, "eraseAll").length, 1);
  refuse = false;
  await dom.click(sheetButton("Erase"));
  await until(() => /This phone is erased/.test(doc().textContent), "the done state");
  assert.equal(calls(client, "eraseAll").length, 2);
});

test("Erase partially succeeds: failed local theme removal stays visible and retries without a second Core erase", async () => {
  const client = fakeClient({ overrides: { eraseAll: async () => {} } });
  const view = await open(client, SETTINGS);
  savedAppearance.set("themes.json", JSON.stringify({ activeId: null, themes: [] }));
  rejectThemeErase = true;
  try {
    await dom.click(button(view.container, "Erase all data on this phone"));
    await until(() => sheetButton("Erase"));
    await dom.click(sheetButton("Erase"));
    await until(() => sheetButton("Retry local themes"));
    assert.match(doc().textContent, /Could not clear local themes/);
    assert.doesNotMatch(doc().textContent, /This phone is erased/);
    assert.equal(calls(client, "eraseAll").length, 1);
    assert.ok(savedAppearance.has("themes.json"));
    await dom.click(sheetButton("Close"));
    await until(() => !sheetButton("Retry local themes"));
    await dom.click(button(view.container, "Erase all data on this phone"));
    await until(() => sheetButton("Retry local themes"));
    rejectThemeErase = false;
    await dom.click(sheetButton("Retry local themes"));
    await until(() => /This phone is erased/.test(doc().textContent));
    assert.equal(calls(client, "eraseAll").length, 1);
    assert.equal(savedAppearance.has("themes.json"), false);
  } finally {
    rejectThemeErase = false;
  }
});

test("a sheet is a step in the history: Back closes it before it leaves the page", async () => {
  const view = await open(
    fakeClient({ routes: [gpt], providers: signedIn, settings: {} }),
    SETTINGS,
  );
  await until(() => button(view.container, "Memory"));
  await dom.click(button(view.container, "Memory"));
  await until(() => button(doc(), "Off"));
  assert.equal(win.history.state.sheet, "choice");
  assert.equal(win.history.state.arg, "memory");
  await dom.run(() => ui.navigation.closeSheet());
  await until(() => !button(doc(), "Off"), "the sheet closed");
  assert.equal(win.history.state.sheet, undefined);
  assert.equal(win.history.state.tab, "settings");
});

test("Sign out twice quickly: one call, and a late error does not open the next sheet with a red line", async () => {
  let fail = false;
  const client = fakeClient({
    routes: [gpt],
    providers: signedIn,
    toolPlugins: tavily("missing"),
    overrides: {
      signOutProviderAccount: async () => {
        if (fail) throw new Error("This OpenAI account is no longer saved.");
      },
    },
  });
  const view = await open(client, PROVIDERS);
  await until(() => button(view.container, "Sign out"), "the rows");
  await dom.click(button(view.container, "Sign out"));
  await until(() => /Sign out of ChatGPT\?/.test(doc().textContent), "the confirmation");
  await dom.click(sheetButton("Sign out"));
  await dom.click(sheetButton("Sign out"));
  await until(() => calls(client, "signOutProviderAccount").length >= 1, "the call");
  assert.equal(calls(client, "signOutProviderAccount").length, 1, "a double tap is one call");
  await until(() => win.history.state.sheet === undefined, "the sheet closed");
  fail = true;
  await until(() => button(view.container, "Remove"), "the rows");
  await dom.click(button(view.container, "Remove"));
  await until(() => /Remove the OpenRouter key\?/.test(doc().textContent));
  assert.doesNotMatch(doc().textContent, /no longer saved/);
});

test("an Erase refusal does not outlive its sheet: dismissed by Back, it opens clean", async () => {
  const client = fakeClient({
    routes: [gpt],
    providers: signedIn,
    overrides: {
      eraseAll: async () => {
        throw new Error("A reply is still running. Stop it first, then erase.");
      },
    },
  });
  const view = await open(client, SETTINGS);
  await until(() => button(view.container, "Erase all data on this phone"), "the rows");
  await dom.click(button(view.container, "Erase all data on this phone"));
  await until(() => sheetButton("Erase"));
  await dom.click(sheetButton("Erase"));
  await until(() => /A reply is still running/.test(doc().textContent), "the refusal");
  await dom.run(() => ui.navigation.closeSheet());
  await until(() => win.history.state.sheet === undefined, "the sheet closed");
  await dom.click(button(view.container, "Erase all data on this phone"));
  await until(() => sheetButton("Erase"), "the sheet again");
  assert.doesNotMatch(doc().textContent, /A reply is still running/);
});
