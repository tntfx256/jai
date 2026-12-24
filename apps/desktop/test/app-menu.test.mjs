import test from "node:test";
import assert from "node:assert/strict";
import { buildMenuTemplate } from "../src/app-menu.ts";

const template = (state = {}) => {
  const sent = [];
  const menus = buildMenuTemplate({
    send: (command) => sent.push(command),
    state: {
      paneVisible: false,
      canGoBack: false,
      canGoForward: false,
      loading: false,
      ...state,
    },
  });
  return { menus, sent };
};

test("File has New Tab (⌘T), always on, above the Close Window a File menu on a Mac has; its command is the pane's", () => {
  const { menus, sent } = template();
  const file = menus.find((menu) => menu.role === "fileMenu");
  assert.deepEqual(
    file.submenu.map((item) => item.label ?? item.role ?? item.type),
    ["New Tab", "separator", "close"],
  );
  const [item] = file.submenu;
  assert.deepEqual([item.accelerator, item.enabled], ["CmdOrCtrl+T", true]);
  item.click();
  assert.deepEqual(sent, ["new-tab"]);
});

test("View shows or hides each pane: ⇧⌘L the Browser, ⇧⌘E Files, ⌃` the Terminal, always on", () => {
  const { menus, sent } = template();
  const view = menus.find((menu) => menu.label === "View");
  const panes = view.submenu.filter((item) => item.id?.startsWith("browser-toggle-"));
  assert.deepEqual(
    panes.map((item) => [item.label, item.accelerator, item.enabled]),
    [
      ["Toggle Browser", "CmdOrCtrl+Shift+L", true],
      ["Toggle Files", "CmdOrCtrl+Shift+E", true],
      ["Toggle Terminal", "Ctrl+`", true],
    ],
  );
  for (const item of panes) item.click();
  assert.deepEqual(sent, ["toggle-browser", "toggle-files", "toggle-terminal"]);
});

test("no two items share a shortcut", () => {
  const keys = template()
    .menus.flatMap((menu) => menu.submenu ?? [])
    .map((item) => item.accelerator)
    .filter(Boolean);
  assert.equal(new Set(keys).size, keys.length, keys.join(" "));
});

test("View has a Ghost Mode checkbox (⇧⌘J) that shows whether it is on and toggles it itself, not the pane", () => {
  let toggled = 0;
  const build = (on) =>
    buildMenuTemplate({
      send: () => assert.fail("ghost mode is the app's, not a pane command"),
      state: { paneVisible: false, canGoBack: false, canGoForward: false, loading: false },
      ghost: { on, toggle: () => toggled++ },
    })
      .find((menu) => menu.label === "View")
      .submenu.find((item) => item.id === "ghost-mode");
  const off = build(false);
  assert.deepEqual(
    [off.label, off.type, off.checked, off.accelerator, off.enabled],
    ["Ghost Mode", "checkbox", false, "CmdOrCtrl+Shift+J", true],
  );
  assert.equal(build(true).checked, true);
  off.click();
  assert.equal(toggled, 1);
  // Without it (the menu's other tests) there is no item.
  assert.equal(
    template()
      .menus.find((menu) => menu.label === "View")
      .submenu.some((item) => item.id === "ghost-mode"),
    false,
  );
});

test("View has Device Size for the tab on show: one check, off with the pane, and a choice is a command", () => {
  const sizes = (state) => {
    const { menus, sent } = template(state);
    const item = menus
      .find((menu) => menu.label === "View")
      .submenu.find((entry) => entry.label === "Device Size");
    return { item, sent };
  };
  const off = sizes();
  assert.equal(off.item.enabled, false);
  assert.ok(off.item.submenu.every((row) => row.enabled === false));
  const on = sizes({ paneVisible: true, device: { id: "ipad", landscape: true } });
  assert.equal(on.item.enabled, true);
  assert.deepEqual(
    on.item.submenu.filter((row) => row.checked).map((row) => row.label),
    ["iPad"],
  );
  on.item.submenu[0].click();
  on.item.submenu.at(-1).click();
  assert.deepEqual(on.sent, ["device:pane", "device:custom"]);
});

test("Bash revocation and ChatGPT background consent are distinct menu actions", () => {
  let revoked = 0,
    toggles = 0;
  const menus = buildMenuTemplate({
    send: () => assert.fail("permission changes are host actions"),
    state: { paneVisible: false, canGoBack: false, canGoForward: false, loading: false },
    revokeBash: () => revoked++,
    chatGPTBackground: { allowed: false, toggle: () => toggles++ },
  });
  const bash = menus.find((menu) => menu.label === "Tools").submenu[0];
  const provider = menus.find((menu) => menu.label === "Providers").submenu[0];
  assert.equal(bash.id, "revoke-bash");
  assert.equal(provider.checked, false);
  bash.click();
  provider.click();
  assert.deepEqual([revoked, toggles], [1, 1]);
});

test("a new JAI has no Tools or Providers menu", () => {
  const menus = buildMenuTemplate({
    send() {},
    state: { paneVisible: false, canGoBack: false, canGoForward: false, loading: false },
    revokeBash: undefined,
    chatGPTBackground: false,
  });
  assert.deepEqual(
    menus.map((menu) => menu.label ?? menu.role),
    ["appMenu", "fileMenu", "editMenu", "View", "Go", "windowMenu"],
  );
});

test("Help has the update items only when the app checks: the newer version, and a daily-check box", () => {
  const help = (updates) =>
    buildMenuTemplate({
      send: () => assert.fail("updates are the app's, not a pane command"),
      state: { paneVisible: false, canGoBack: false, canGoForward: false, loading: false },
      help: { show() {}, copyDiagnostics() {}, updates },
    }).find((menu) => menu.role === "help").submenu;
  const labels = (updates) => help(updates).map((item) => item.label ?? item.type);
  const always = ["JAI Help", "Copy Troubleshooting Information"];
  assert.deepEqual(labels(undefined), always);
  let toggled = 0;
  const off = { enabled: false, available: null, open() {}, toggle: () => toggled++ };
  assert.deepEqual(labels(off), [...always, "separator", "Check for Updates Daily"]);
  const box = help(off).at(-1);
  assert.deepEqual([box.type, box.checked], ["checkbox", false]);
  box.click();
  assert.equal(toggled, 1);
  assert.deepEqual(labels({ ...off, enabled: true, available: "0.2.0" }), [
    ...always,
    "separator",
    "Update Available: 0.2.0…",
    "Check for Updates Daily",
  ]);
});
