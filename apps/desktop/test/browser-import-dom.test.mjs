// The Import Cookies sheet as a person uses it: the real BrowserHost rendered into a DOM, the ⋯ menu answering "import", and a fake of the
// main process's cookie import (`window.jai.browser.cookies`) that answers what the test says and keeps every call. What the DOM shows
// and the calls it makes are what is checked: the order of the steps, when the Keychain guidance is in the way (only when the scan says a key
// is needed), what is counted, what Cancel does, every failure and its retry, and where the keyboard goes. The main process's own
// behaviour is tested in cookie-import.test.mjs and browser-ipc.test.mjs.
import test, { after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stop as stopEsbuild } from "esbuild";
import React from "react";
import dom from "./fixtures/dom.mjs";
import { desktopRoot, load } from "./fixtures/renderer-load.mjs";
import { createBrowserTabs } from "../renderer/src/mac/browserTabs.ts";

const { BrowserHost, BrowserSheetsProvider, ImportSheet, ImportDialog } = await load(
  "BrowserHost",
  "BrowserSheets",
  "BrowserImportSheet",
  "BrowserImportDialog",
);
await stopEsbuild();
const h = React.createElement;
const { click, settle, run } = dom;
after(() => dom.close());
const doc = dom.document;

/* ---------- Fakes ---------- */

const profile = (id, name, hasCookies = true) => ({ id, name, hasCookies });
/** What `sources()` says: Chrome with these profiles (none: not installed), and whether the Browser's cookies are encrypted here. */
const sourcesOf = (profiles, encrypted = true) => ({
  ok: true,
  chrome: profiles.length ? { profiles } : null,
  safari: null,
  encrypted,
});
/** What `scan()` says, from [site, importable, total] rows. */
const scanOf = (rows, needsKey = true) => {
  const sites = rows.map(([site, importable, total]) => ({
    site,
    importable,
    total,
    session: 0,
    unreadable: 0,
  }));
  const sum = (key) => sites.reduce((n, site) => n + site[key], 0);
  return {
    ok: true,
    sites,
    totals: {
      sites: sites.length,
      total: sum("total"),
      importable: sum("importable"),
      session: 0,
      unreadable: 0,
    },
    needsKey,
  };
};
/** Seven importable cookies on two sites, and two cookies on a third that none of which can come: "2 sites, 7 cookies", 4 can't. */
const defaultScan = () =>
  scanOf([
    ["a.example", 4, 4],
    ["b.example", 3, 5],
    ["c.example", 0, 2],
  ]);
const result = (site, status, extra = {}) => ({
  site,
  imported: 0,
  unreadable: 0,
  rejected: 0,
  expired: 0,
  staleLeft: 0,
  session: 0,
  status,
  ...extra,
});
const defaultResults = () => ({
  ok: true,
  results: [
    result("a.example", "ok", { imported: 4 }),
    result("b.example", "partial", { imported: 3, unreadable: 1, rejected: 1 }),
    result("c.example", "none", { expired: 2 }),
  ],
  cancelled: [],
});

/**
 * The main process's cookie import. `scan`, `import` and `sources` are an answer or a function of the request. `hold.<name>` keeps that
 * call's answer back until the test releases it. `manual` keeps an import running until `finish(answer)`; `cancels` is what a Cancel makes
 * a running import answer. Every call is recorded.
 */
function fakeCookies({
  sources = sourcesOf([profile("Default", "Personal")]),
  scan = defaultScan(),
  imported = defaultResults(),
  manual = false,
  cancels = { ok: false, code: "cancelled" },
  hold = {},
  // Whether the file needs the key when the import reads it, if that is not what the scan said (Chrome wrote to it in between).
  keyNeeded = undefined,
} = {}) {
  const calls = [];
  const listeners = new Set();
  let running = null;
  // Like the main process: one job at a time, a second request while one runs is told busy (see cookie-import.ts `exclusive`).
  let job = false;
  const busy = { ok: false, code: "busy" };
  const answer = (given, ...args) => (typeof given === "function" ? given(...args) : given);
  const needsKeyNow = (id) => {
    if (keyNeeded !== undefined) return keyNeeded;
    try {
      return answer(scan, id)?.needsKey === true;
    } catch {
      return false;
    }
  };
  const api = {
    async sources() {
      calls.push(["sources"]);
      if (hold.sources) await hold.sources;
      return answer(sources);
    },
    async scan(source, id) {
      calls.push(["scan", source, id]);
      if (job) return busy;
      job = true;
      try {
        if (hold.scan) await hold.scan;
        return answer(scan, id);
      } finally {
        job = false;
      }
    },
    // `guided` is what the window says about the guidance, and the main process refuses a profile that needs the key without it, before it
    // asks for anything (cookie-import.ts): the same rule here.
    async import(source, id, guided) {
      calls.push(["import", source, id, guided]);
      if (job) return busy;
      if (needsKeyNow(id) && guided !== true) return { ok: false, code: "needs-guidance" };
      job = true;
      if (manual)
        return new Promise((resolve) => {
          running = (value) => {
            job = false;
            resolve(value);
          };
        });
      try {
        if (hold.import) await hold.import;
        return answer(imported, id);
      } finally {
        job = false;
      }
    },
    async cancel() {
      calls.push(["cancel"]);
      running?.(cancels);
      running = null;
      return { ok: true };
    },
    onProgress(callback) {
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
  };
  return {
    api,
    calls,
    called: (name) => calls.filter((call) => call[0] === name),
    listening: () => listeners.size,
    emit: (progress) => run(() => listeners.forEach((callback) => callback(progress))),
    finish: (given) => {
      const resolve = running;
      running = null;
      return run(() => resolve?.(given));
    },
    isRunning: () => running !== null,
  };
}

/** The pane of a chat: the real BrowserHost. */
const host = (store, chatId) =>
  h(BrowserHost, {
    key: chatId,
    chatId,
    tabs: store,
    stopAgent: async () => {},
    locationRequest: 0,
  });

const mounted = [];
/**
 * A pane for chat "root" whose ⋯ menu answers `choice.value`. `cookies: null` is a main process with no import. `page` puts a page in the
 * tab (the empty page is the one with no tab at all).
 */
/** What the sheets asked of the app around them. */
const asked = { permissions: 0 };
async function pane({ cookies = fakeCookies(), choice = { value: "import" }, page = false } = {}) {
  const calls = [];
  const api = {
    open: async () => ({ ok: true }),
    go: async () => ({ ok: true }),
    nav: async () => {},
    close: async () => {},
    still: async (...args) => (calls.push(["still", ...args]), "data:image/jpeg;base64,AA"),
    menu: async () => choice.value,
    viewport: (payload) => void calls.push(["viewport", payload]),
    onEvent: () => () => {},
    onCommand: () => () => {},
    onKey: () => () => {},
    tabs: async () => [],
    ...(cookies ? { cookies: cookies.api } : {}),
  };
  window.jai = { browser: api, openLinkWith: async () => {} };
  const store = createBrowserTabs();
  store.connect(api);
  if (page)
    store.dispatch({
      type: "event",
      event: {
        type: "state",
        tab: {
          chatId: "root",
          tabId: "t1",
          opened: 1,
          url: "https://example.com/",
          title: "Example",
          loading: false,
          canGoBack: false,
          canGoForward: false,
          security: "secure",
          page: "page",
        },
      },
    });
  const view = await dom.mount(
    // The sheets live in the provider, above the pane, as JaiApp mounts them, so a pane that is mounted again does not close them.
    h(BrowserSheetsProvider, { onPermissions: () => asked.permissions++ }, host(store, "root")),
  );
  mounted.push(view);
  return {
    view,
    store,
    calls,
    cookies,
    called: (name) => calls.filter((call) => call[0] === name),
  };
}
afterEach(async () => {
  while (mounted.length) await mounted.pop().unmount();
  // A sheet that was left open is not the next test's.
  clearSheets();
});

/** Takes away a sheet that a test left open (and so one that a closing animation has not finished with): the next test starts clean. */
const clearSheets = () => {
  for (const element of doc.querySelectorAll('[data-slot="dialog-portal"]')) element.remove();
};

/* ---------- What a person sees ---------- */

/** The sheet that is open, the newest of them when a question is over it (a sheet that is closing still has its element for a moment). */
const sheet = () =>
  [...doc.querySelectorAll('[data-slot="dialog-content"]')]
    .filter((el) => el.hasAttribute("data-open"))
    .at(-1) ?? null;
/** The buttons a person can use: the open sheet's, or the pane's when none is open (the pane has a Back of its own). */
const buttons = () => [...(sheet() ?? doc).querySelectorAll("button")];
const button = (label) =>
  buttons().find((b) => b.textContent.trim() === label || b.getAttribute("aria-label") === label);
const title = () => sheet()?.querySelector('[data-slot="dialog-title"]')?.textContent ?? null;
/** The sheet's text as a person reads it, a space between one piece and the next. */
const words = () => {
  const out = [];
  const walk = (node) => {
    for (const child of node.childNodes)
      if (child.nodeType === 3) {
        if (child.textContent.trim()) out.push(child.textContent.trim());
      } else walk(child);
  };
  const open = sheet();
  if (open) walk(open);
  return out.join(" ");
};
const enabled = (label) => {
  const found = button(label);
  return found !== undefined && !found.disabled && found.getAttribute("aria-disabled") !== "true";
};
const choices = () =>
  [...(sheet()?.querySelectorAll(".br-choice") ?? [])].map((el) => ({
    text: el.textContent.trim(),
    checked: el.querySelector("input").checked,
    disabled: el.querySelector("input").disabled,
  }));
const problems = () =>
  [...(sheet()?.querySelectorAll(".br-problems li") ?? [])].map((el) => el.textContent.trim());
const summary = () =>
  [...(sheet()?.querySelectorAll('.br-results[aria-label="Summary"] li') ?? [])].map((el) =>
    el.textContent.trim(),
  );

/** The ⋯ menu, which answers "import": the sheet opens and what there is to import from is read. */
async function openImport() {
  await click(button("More"));
  await settle(30);
}
/** Through the choose step to the confirm step, for a test about what comes after. */
async function toConfirm() {
  await openImport();
  await click(button("Continue"));
  await settle(30);
  assert.equal(title(), "Import from Chrome · Personal");
}

/* ---------- Entry points ---------- */

test("Import Cookies… in the ⋯ menu opens the sheet on the choose step and reads what there is to import from", async () => {
  const cookies = fakeCookies();
  await pane({ cookies });
  assert.equal(sheet(), null, "not open until it is chosen");
  assert.deepEqual(cookies.calls, []);
  await openImport();
  assert.deepEqual(cookies.calls, [["sources"]]);
  assert.equal(title(), "Import Cookies");
  assert.deepEqual(choices(), [
    { text: "Google ChromeProfile “Personal”", checked: true, disabled: false },
  ]);
  assert.ok(enabled("Continue"));
  assert.ok(button("Cancel"));
  assert.equal(button("Safari"), undefined, "Safari is not offered in this stage");
  assert.doesNotMatch(words(), /Safari Needs Full Disk Access/);
  assert.match(
    words(),
    /Imported sessions may not work\. Some sites tie a sign-in to the device, and Google blocks sign-ins in embedded browsers\./,
  );
});

test("a choice other than Import Cookies…, or a main process with no import, opens nothing and draws no way in", async () => {
  await pane({ choice: { value: "copy" } });
  await openImport();
  assert.equal(sheet(), null);
  await mounted.pop().unmount();
  const p = await pane({ cookies: null });
  await openImport();
  assert.equal(sheet(), null, "no import to open");
  assert.equal(button("Import Cookies…"), undefined, "and the empty page does not offer one");
  assert.doesNotMatch(doc.body.textContent, /Signed-in pages need cookies/);
  assert.equal(p.cookies, null);
});

test("the empty page offers Import Cookies… and its hint, and the button opens the sheet", async () => {
  const cookies = fakeCookies();
  await pane({ cookies });
  const open = button("Import Cookies…");
  assert.ok(open, "the empty page's button");
  assert.match(doc.body.textContent, /Signed-in pages need cookies from Chrome\./);
  assert.doesNotMatch(doc.body.textContent, /Safari/, "Safari has no import in this stage");
  open.focus();
  await click(open);
  await settle(30);
  assert.equal(title(), "Import Cookies");
  assert.deepEqual(cookies.called("sources"), [["sources"]]);
  // The pointer is still stage A's: no pointer in the pane.
  assert.equal(button("Point at an Element"), undefined);
});

test("a page that is open has no Import Cookies… on it", async () => {
  await pane({ page: true });
  assert.equal(button("Import Cookies…"), undefined);
});

test("the page behind the sheet is a still while it is open", async () => {
  const p = await pane({ page: true });
  await openImport();
  await settle(60);
  assert.ok(p.called("still").length >= 1, "an image of the page was taken");
  assert.equal(p.called("viewport").at(-1)[1].still, true, "and the view stands down for it");
  assert.equal(
    p.called("viewport").at(-1)[1].cover,
    "modal",
    "an app modal: a page's dialog is quiet",
  );
});

/* ---------- Choose and profile ---------- */

test("Chrome not installed: Chrome is greyed out as Not installed, and there is nothing to continue with", async () => {
  await pane({ cookies: fakeCookies({ sources: sourcesOf([]) }) });
  await openImport();
  assert.equal(title(), "Import Cookies");
  assert.deepEqual(choices(), [
    { text: "Google ChromeNot installed", checked: false, disabled: true },
  ]);
  assert.equal(enabled("Continue"), false);
  assert.ok(enabled("Cancel"));
});

test("a run from source says its cookies are stored unencrypted, and an installed app does not", async () => {
  await pane({
    cookies: fakeCookies({ sources: sourcesOf([profile("Default", "Personal")], false) }),
  });
  await openImport();
  assert.match(words(), /Cookies are stored unencrypted in a run from source\./);
  await mounted.pop().unmount();
  await pane({ cookies: fakeCookies() });
  await openImport();
  assert.doesNotMatch(words(), /unencrypted/);
});

test("one profile skips the profile step: Continue scans it and the confirm step names it", async () => {
  const cookies = fakeCookies();
  await pane({ cookies });
  await openImport();
  await click(button("Continue"));
  await settle(30);
  assert.deepEqual(cookies.called("scan"), [["scan", "chrome", "Default"]]);
  assert.equal(title(), "Import from Chrome · Personal");
  assert.equal(button("Choose a Chrome Profile"), undefined);
});

test("several profiles: the profile step, the first with cookies chosen, same names told apart by folder, one with no cookies greyed out", async () => {
  const cookies = fakeCookies({
    sources: sourcesOf([
      profile("Default", "Personal"),
      profile("Profile 1", "Work"),
      profile("Profile 2", "Work"),
      profile("Profile 3", "Testing", false),
    ]),
  });
  await pane({ cookies });
  await openImport();
  assert.deepEqual(choices(), [
    { text: "Google Chrome4 profiles", checked: true, disabled: false },
  ]);
  await click(button("Continue"));
  await settle(30);
  assert.equal(title(), "Choose a Chrome Profile");
  assert.deepEqual(cookies.called("scan"), [], "nothing is scanned until a profile is chosen");
  assert.deepEqual(choices(), [
    { text: "Personal", checked: true, disabled: false },
    { text: "WorkFolder “Profile 1”", checked: false, disabled: false },
    { text: "WorkFolder “Profile 2”", checked: false, disabled: false },
    { text: "TestingNo cookies in this profile", checked: false, disabled: true },
  ]);
  // Choose the second Work and go on: that profile is scanned, and the title names it.
  await click(doc.querySelectorAll(".br-choice input")[2]);
  await settle(10);
  assert.deepEqual(
    choices().map((c) => c.checked),
    [false, false, true, false],
  );
  await click(button("Continue"));
  await settle(30);
  assert.deepEqual(cookies.called("scan"), [["scan", "chrome", "Profile 2"]]);
  assert.equal(title(), "Import from Chrome · Work");
  // Back from the count returns to the profiles, with the choice kept.
  await click(button("Back"));
  await settle(30);
  assert.equal(title(), "Choose a Chrome Profile");
  assert.deepEqual(
    choices().map((c) => c.checked),
    [false, false, true, false],
  );
  await click(button("Back"));
  await settle(30);
  assert.equal(title(), "Import Cookies");
});

test("the one profile with no cookie file is its own state, with Back and no scan", async () => {
  const cookies = fakeCookies({ sources: sourcesOf([profile("Default", "Personal", false)]) });
  await pane({ cookies });
  await openImport();
  await click(button("Continue"));
  await settle(30);
  assert.equal(title(), "No Cookies in This Profile");
  assert.match(words(), /Chrome has no cookie file for Personal\./);
  assert.deepEqual(cookies.called("scan"), []);
  assert.equal(button("Try Again"), undefined);
  await click(button("Back"));
  await settle(30);
  assert.equal(title(), "Import Cookies");
});

test("a scan that finds no cookie file says so too, when the profile was chosen", async () => {
  const cookies = fakeCookies({ scan: { ok: false, code: "no-cookie-file" } });
  await pane({ cookies });
  await openImport();
  await click(button("Continue"));
  await settle(30);
  assert.equal(title(), "No Cookies in This Profile");
});

/* ---------- Confirm ---------- */

test("the confirm step counts what will be imported and what can't, and Import is for the sites that have something", async () => {
  await pane();
  await toConfirm();
  const text = words();
  assert.match(
    text,
    /^Import from Chrome · Personal JAI imports every site with cookies in this profile\. Cookies JAI already has for these sites are replaced\. 2 sites, 7 cookies/,
  );
  assert.match(text, /2 sites, 7 cookies/);
  assert.match(text, /4 cookies on 2 sites can’t be imported/);
  assert.ok(enabled("Import 2 Sites"));
  assert.ok(enabled("Back"));
  assert.ok(enabled("Cancel"));
  assert.match(text, /Imported sessions may not work/);
});

test("nothing that can be imported: Nothing to import, and Import is off", async () => {
  await pane({ cookies: fakeCookies({ scan: scanOf([["old.example", 0, 4]]) }) });
  await toConfirm();
  assert.match(words(), /Nothing to import/);
  assert.match(words(), /None of the cookies in this profile can be imported\./);
  assert.match(words(), /4 cookies on 1 site can’t be imported/);
  assert.equal(enabled("Import"), false);
  assert.ok(enabled("Back"));
  await click(button("Import"));
  await settle(30);
  assert.equal(title(), "Import from Chrome · Personal", "nothing happens");
});

test("a profile with no cookies at all is Nothing to import as well", async () => {
  await pane({ cookies: fakeCookies({ scan: scanOf([]) }) });
  await toConfirm();
  assert.match(words(), /Nothing to import/);
  assert.doesNotMatch(words(), /can’t be imported/);
  assert.equal(enabled("Import"), false);
});

/* ---------- The Keychain guidance ---------- */

test("the guidance comes only after Import, and only when the scan says the key is needed; Back keeps the count", async () => {
  const cookies = fakeCookies({ manual: true });
  await pane({ cookies });
  await toConfirm();
  assert.deepEqual(cookies.called("import"), [], "the scan asks for no key and imports nothing");
  await click(button("Import 2 Sites"));
  await settle(30);
  assert.equal(title(), "Next, macOS Asks for Chrome’s Key");
  assert.deepEqual(
    cookies.called("import"),
    [],
    "the guidance is shown before anything is asked of the Keychain",
  );
  const text = words();
  assert.match(text, /Choose Allow \(or Allow Once\)\. Never Always Allow\./);
  assert.match(
    text,
    /Approve only right after you click Import in JAI\. If this prompt appears at any other time, choose Deny\./,
  );
  assert.match(text, /macOS shows a prompt asking for access to “Chrome Safe Storage”/);
  assert.doesNotMatch(
    text,
    /If the macOS prompt is still open, choose Deny/,
    "that is for Cancel, not here",
  );
  await click(button("Back"));
  await settle(30);
  assert.equal(title(), "Import from Chrome · Personal");
  assert.match(words(), /2 sites, 7 cookies/);
  assert.deepEqual(cookies.called("scan").length, 1, "Back does not scan again");
  await click(button("Import 2 Sites"));
  await settle(30);
  await click(button("Import"));
  await settle(30);
  assert.deepEqual(
    cookies.called("import"),
    [["import", "chrome", "Default", true]],
    "told that the guidance was shown",
  );
});

test("a profile whose scan says no key is needed goes from Import straight to importing, with no guidance and no waiting", async () => {
  const cookies = fakeCookies({ scan: scanOf([["a.example", 2, 2]], false), manual: true });
  await pane({ cookies });
  await toConfirm();
  await click(button("Import 1 Site"));
  await settle(30);
  assert.deepEqual(
    cookies.called("import"),
    [["import", "chrome", "Default", false]],
    "no guidance was shown, and the window says so",
  );
  assert.equal(title(), "Importing 1 Site");
  assert.doesNotMatch(words(), /macOS|Allow/);
  assert.match(words(), /Reading cookies… 0 of 1/);
  await cookies.finish({
    ok: true,
    results: [result("a.example", "ok", { imported: 2 })],
    cancelled: [],
  });
  await settle(30);
  assert.equal(title(), "Imported 1 Site");
});

/* ---------- Waiting, importing, Cancel ---------- */

test("after the guidance's Import the sheet waits for macOS, and Cancel asks the job to stop and shows the Cancelled state with the Deny line", async () => {
  const cookies = fakeCookies({ manual: true });
  await pane({ cookies });
  await toConfirm();
  await click(button("Import 2 Sites"));
  await settle(20);
  await click(button("Import"));
  await settle(20);
  assert.equal(title(), "Waiting for macOS");
  assert.match(
    words(),
    /Answer the macOS prompt about “Chrome Safe Storage”: choose Allow \(or Allow Once\)\. Never Always Allow\./,
  );
  assert.match(words(), /Waiting for your answer…/);
  assert.doesNotMatch(words(), /choose Deny/, "the Deny line is for the Cancelled state");
  assert.deepEqual(
    buttons()
      .filter((b) => doc.contains(b) && sheet()?.contains(b))
      .map((b) => b.textContent.trim()),
    ["Cancel"],
  );
  await click(button("Cancel"));
  await settle(30);
  assert.deepEqual(cookies.called("cancel"), [["cancel"]]);
  assert.equal(title(), "Import Cancelled");
  assert.match(words(), /Nothing was imported\./);
  assert.match(words(), /If the macOS prompt is still open, choose Deny\./);
  assert.ok(button("Close"));
  await click(button("Close"));
  await settle(120);
  assert.equal(sheet(), null);
});

test("the Deny line is on the Cancelled state only", async () => {
  const cookies = fakeCookies({ manual: true });
  await pane({ cookies });
  await toConfirm();
  await click(button("Import 2 Sites"));
  await settle(20);
  const seen = [];
  seen.push([title(), /If the macOS prompt is still open/.test(words())]);
  await click(button("Import"));
  await settle(20);
  seen.push([title(), /If the macOS prompt is still open/.test(words())]);
  await cookies.emit({ phase: "keychain" });
  await cookies.emit({ phase: "site", site: "a.example", index: 1, total: 2 });
  await settle(10);
  seen.push([title(), /If the macOS prompt is still open/.test(words())]);
  await cookies.finish(defaultResults());
  await settle(20);
  seen.push([title(), /If the macOS prompt is still open/.test(words())]);
  assert.deepEqual(seen, [
    ["Next, macOS Asks for Chrome’s Key", false],
    ["Waiting for macOS", false],
    ["Importing 2 Sites", false],
    ["Imported 2 Sites", false],
  ]);
});

test("Escape while waiting for macOS is Cancel: the job is asked to stop, and the sheet stays for its answer", async () => {
  const cookies = fakeCookies({ manual: true });
  await pane({ cookies });
  await toConfirm();
  await click(button("Import 2 Sites"));
  await settle(20);
  await click(button("Import"));
  await settle(20);
  await dom.key(sheet(), "Escape");
  await settle(30);
  assert.deepEqual(cookies.called("cancel"), [["cancel"]]);
  assert.equal(title(), "Import Cancelled", "and the Deny line is read, not closed over");
});

test("a press outside the sheet does not dismiss it while a job runs", async () => {
  const cookies = fakeCookies({ manual: true });
  await pane({ cookies });
  await toConfirm();
  await click(button("Import 2 Sites"));
  await settle(20);
  await click(button("Import"));
  await settle(20);
  const overlay = doc.querySelector('[data-slot="dialog-overlay"]');
  await run(() => {
    overlay.dispatchEvent(new dom.win.MouseEvent("mousedown", { bubbles: true }));
    overlay.dispatchEvent(new dom.win.MouseEvent("mouseup", { bubbles: true }));
    overlay.dispatchEvent(new dom.win.MouseEvent("click", { bubbles: true }));
  });
  await settle(30);
  assert.deepEqual(cookies.called("cancel"), []);
  assert.equal(title(), "Waiting for macOS");
});

test("importing shows the site being imported, n of the total and a bar, from the progress it is told", async () => {
  const cookies = fakeCookies({ manual: true });
  await pane({ cookies });
  await toConfirm();
  await click(button("Import 2 Sites"));
  await settle(20);
  await click(button("Import"));
  await settle(20);
  await cookies.emit({ phase: "keychain" });
  assert.equal(title(), "Waiting for macOS");
  // The job walks the sites the confirm step counted (2), and says which it is on: the one that runs is not done yet.
  await cookies.emit({ phase: "site", site: "a.example", index: 1, total: 2 });
  await settle(10);
  assert.equal(title(), "Importing 2 Sites", "the title says what the confirm step said");
  assert.match(words(), /Importing a\.example… 0 of 2/);
  assert.match(words(), /Nothing in Chrome is changed\. Cancel keeps the sites already imported\./);
  const bar = sheet().querySelector('[role="progressbar"]');
  assert.equal(bar.getAttribute("aria-valuenow"), "0");
  assert.equal(bar.getAttribute("aria-valuemax"), "2");
  assert.match(bar.firstElementChild.getAttribute("style"), /width:\s*0%/);
  await cookies.emit({ phase: "site", site: "b.example", index: 2, total: 2 });
  await settle(10);
  assert.match(words(), /Importing b\.example… 1 of 2/);
  assert.match(
    sheet().querySelector('[role="progressbar"]').firstElementChild.getAttribute("style"),
    /width:\s*50%/,
  );
  assert.ok(button("Cancel"));
});

test("Cancel while importing asks the job to stop and the sheet shows what was done: the sites imported and the ones that were not", async () => {
  const cookies = fakeCookies({
    manual: true,
    cancels: {
      ok: true,
      results: [result("a.example", "ok", { imported: 4 })],
      cancelled: ["b.example"],
    },
  });
  await pane({ cookies });
  await toConfirm();
  await click(button("Import 2 Sites"));
  await settle(20);
  await click(button("Import"));
  await settle(20);
  await cookies.emit({ phase: "keychain" });
  await cookies.emit({ phase: "site", site: "a.example", index: 1, total: 2 });
  await settle(10);
  await click(button("Cancel"));
  await settle(30);
  assert.deepEqual(cookies.called("cancel"), [["cancel"]]);
  assert.equal(title(), "Imported 1 of 2 Sites", "the sites the confirm step counted");
  assert.deepEqual(summary(), ["1 site imported4 cookies", "1 site not imported: cancelled"]);
  assert.deepEqual(problems(), [], "a cancelled site is counted, not listed");
});

test("Cancel is off once pressed, until the job has answered", async () => {
  const cookies = fakeCookies({ manual: true, cancels: undefined });
  await pane({ cookies });
  await toConfirm();
  await click(button("Import 2 Sites"));
  await settle(20);
  await click(button("Import"));
  await settle(20);
  // A job that has not answered a Cancel (it cannot stop at once).
  cookies.api.cancel = async () => {
    cookies.calls.push(["cancel"]);
    return { ok: true };
  };
  await click(button("Cancel"));
  await settle(20);
  assert.equal(enabled("Cancel"), false);
  await click(button("Cancel"));
  await settle(20);
  await dom.key(sheet(), "Escape");
  await settle(20);
  assert.equal(cookies.called("cancel").length, 1, "asked once, by the button or by Escape");
  assert.equal(title(), "Waiting for macOS");
  await cookies.finish({ ok: false, code: "cancelled" });
  await settle(20);
  assert.equal(title(), "Import Cancelled");
});

/* ---------- Done ---------- */

test("done counts each outcome that happened, lists only the sites to look at with their reasons, and does not list a site with nothing to import", async () => {
  const cookies = fakeCookies({
    imported: {
      ok: true,
      results: [
        result("a.example", "ok", { imported: 4 }),
        result("g.example", "ok", { imported: 2 }),
        result("b.example", "partial", { imported: 3, unreadable: 1, rejected: 1, staleLeft: 1 }),
        result("d.example", "failed", { rejected: 3 }),
        result("c.example", "none", { expired: 2 }),
        result("e.example", "none", { expired: 1 }),
      ],
      cancelled: [],
    },
  });
  await pane({ cookies });
  await toConfirm();
  await click(button("Import 2 Sites"));
  await settle(20);
  await click(button("Import"));
  await settle(40);
  assert.equal(title(), "Imported 3 of 4 Sites");
  assert.deepEqual(summary(), [
    "2 sites imported9 cookies",
    "1 site partly imported",
    "1 site with nothing imported",
  ]);
  assert.deepEqual(problems(), [
    "b.example1 couldn’t be read · 1 not accepted by JAI Browser · 1 old cookie left3 of 5 cookies",
    "d.example3 not accepted by JAI BrowserIts cookies in JAI are unchangedNothing imported",
  ]);
  const text = words();
  assert.doesNotMatch(text, /c\.example|e\.example/, "a site with nothing to import is not listed");
  assert.doesNotMatch(text, /cancelled/);
  assert.match(
    text,
    /Reload open pages to use them\. Agents’ tabs use them from their next page\./,
  );
  assert.match(text, /Imported sessions may not work/);
  assert.ok(button("Done"));
});

test("a site that is only a list of old cookies left is Imported, and a site with all its cookies reads as many as it had", async () => {
  const cookies = fakeCookies({
    imported: {
      ok: true,
      results: [result("a.example", "partial", { imported: 9, staleLeft: 2 })],
      cancelled: [],
    },
  });
  await pane({ cookies });
  await toConfirm();
  await click(button("Import 2 Sites"));
  await settle(20);
  await click(button("Import"));
  await settle(40);
  assert.deepEqual(problems(), ["a.example2 old cookies left9 cookies"]);
});

test("every site failed: Nothing Was Imported, and no line says to reload", async () => {
  const cookies = fakeCookies({
    imported: {
      ok: true,
      results: [result("d.example", "failed", { rejected: 3 })],
      cancelled: [],
    },
  });
  await pane({ cookies });
  await toConfirm();
  await click(button("Import 2 Sites"));
  await settle(20);
  await click(button("Import"));
  await settle(40);
  assert.equal(title(), "Nothing Was Imported");
  assert.deepEqual(summary(), ["1 site with nothing imported"]);
  assert.doesNotMatch(words(), /Reload open pages/);
});

test("Done closes the sheet and brings the keyboard back to the pane", async () => {
  const cookies = fakeCookies({ imported: defaultResults() });
  await pane({ cookies });
  button("More").focus();
  await toConfirm();
  await click(button("Import 2 Sites"));
  await settle(20);
  await click(button("Import"));
  await settle(40);
  assert.deepEqual(
    buttons().map((b) => b.textContent.trim()),
    ["Done"],
    "the done step has no button but Done",
  );
  await click(button("Done"));
  await settle(200);
  assert.equal(sheet(), null);
  assert.equal(doc.activeElement, button("More"), "the keyboard is back on the pane");
});

/* ---------- Failures and their retries ---------- */

/** Reaches the confirm step with `scan` as the scan's answer, then clicks Import (and the guidance's) so the import answers `imported`. */
async function failingImport(imported, { scan = defaultScan() } = {}) {
  const cookies = fakeCookies({ scan, imported });
  await pane({ cookies });
  await toConfirm();
  await click(button("Import 2 Sites"));
  await settle(20);
  if (scan.needsKey) {
    await click(button("Import"));
    await settle(40);
  }
  return cookies;
}

test("the file in use: Quit Chrome and try again; Try Again scans again and goes to the count, not straight to the Keychain", async () => {
  const answers = [{ ok: false, code: "file-in-use" }];
  const cookies = await failingImport(() => answers.shift() ?? defaultResults());
  assert.equal(title(), "Chrome’s Cookie File Is in Use");
  assert.match(words(), /Quit Chrome and try again\. Nothing was imported\./);
  assert.match(words(), /Chrome changed the file while JAI was reading it\./);
  assert.deepEqual(cookies.called("scan").length, 1);
  await click(button("Try Again"));
  await settle(40);
  assert.equal(cookies.called("scan").length, 2, "scanned again");
  assert.equal(
    cookies.called("import").length,
    1,
    "and the Keychain is not asked again behind a click that said Try Again",
  );
  assert.equal(title(), "Import from Chrome · Personal");
});

test("Chrome too old: the state, and Try Again scans again", async () => {
  const cookies = fakeCookies({ scan: { ok: false, code: "too-old" } });
  await pane({ cookies });
  await openImport();
  await click(button("Continue"));
  await settle(30);
  assert.equal(title(), "This Chrome Is Too Old");
  assert.match(words(), /Update Chrome, open it once, then try again\. Nothing was imported\./);
  await click(button("Try Again"));
  await settle(30);
  assert.equal(cookies.called("scan").length, 2);
});

test("another job is running: Can’t Import Right Now, and Try Again goes to the count when it has finished", async () => {
  const answers = [{ ok: false, code: "busy" }];
  const cookies = fakeCookies({ scan: () => answers.shift() ?? defaultScan() });
  await pane({ cookies });
  await openImport();
  await click(button("Continue"));
  await settle(30);
  assert.equal(title(), "Can’t Import Right Now");
  assert.match(words(), /Another import is running\. Try again when it has finished\./);
  await click(button("Try Again"));
  await settle(30);
  assert.equal(title(), "Import from Chrome · Personal");
});

test("an import that answers busy, in use or too old goes back through a scan", async () => {
  for (const [code, heading] of [
    ["busy", "Can’t Import Right Now"],
    ["file-in-use", "Chrome’s Cookie File Is in Use"],
    ["too-old", "This Chrome Is Too Old"],
  ]) {
    const answers = [{ ok: false, code }];
    const cookies = await failingImport(() => answers.shift() ?? defaultResults());
    assert.equal(title(), heading, code);
    await click(button("Try Again"));
    await settle(40);
    assert.equal(title(), "Import from Chrome · Personal", code);
    assert.equal(cookies.called("scan").length, 2, code);
    await mounted.pop().unmount();
    clearSheets();
  }
});

test("no key from the Keychain: neutral words, nothing imported, and Try Again goes back to the guidance, which asks for Allow again", async () => {
  const answers = [{ ok: false, code: "refused" }];
  const cookies = await failingImport(() => answers.shift() ?? defaultResults());
  assert.equal(title(), "JAI Didn’t Get Chrome’s Key");
  const text = words();
  assert.match(
    text,
    /Nothing was imported\. Try again, and choose Allow \(or Allow Once\) when macOS asks\./,
  );
  assert.match(text, /No cookies were read\./);
  assert.doesNotMatch(text, /denied|you chose/i, "it does not say who said no");
  await click(button("Try Again"));
  await settle(30);
  assert.equal(title(), "Next, macOS Asks for Chrome’s Key");
  assert.equal(
    cookies.called("import").length,
    1,
    "the Keychain is asked again only by the click on Import",
  );
  assert.equal(cookies.called("scan").length, 1);
  await click(button("Import"));
  await settle(40);
  assert.equal(cookies.called("import").length, 2);
  assert.equal(title(), "Imported 2 Sites");
});

test("a key that does not decrypt: Couldn’t Decrypt These Cookies, and Close", async () => {
  await failingImport({ ok: false, code: "decrypt" });
  assert.equal(title(), "Couldn’t Decrypt These Cookies");
  assert.match(words(), /Chrome’s key didn’t unlock them\./);
  assert.match(words(), /Decrypting failed for every cookie\./);
  assert.equal(button("Try Again"), undefined);
  await click(button("Close"));
  await settle(120);
  assert.equal(sheet(), null);
});

test("Chrome gone since the list was read: the choose step says Not installed", async () => {
  const cookies = fakeCookies({ scan: { ok: false, code: "not-installed" } });
  await pane({ cookies });
  await openImport();
  await click(button("Continue"));
  await settle(30);
  assert.equal(title(), "Import Cookies");
  assert.deepEqual(choices(), [
    { text: "Google ChromeNot installed", checked: false, disabled: true },
  ]);
});

test("a scan that fails with a code no state is drawn for says it could not read Chrome's cookies, and that nothing was imported: no import began", async () => {
  for (const code of ["unreadable", "failed", "unavailable", "something-new"]) {
    const cookies = fakeCookies({ scan: { ok: false, code } });
    await pane({ cookies });
    await openImport();
    await click(button("Continue"));
    await settle(30);
    assert.equal(title(), "Couldn’t Read Chrome’s Cookies", code);
    const text = words();
    assert.match(
      text,
      /^Couldn’t Read Chrome’s Cookies Nothing was imported\. Cancel Try Again$/,
      code,
    );
    assert.doesNotMatch(text, /Something went wrong/, code);
    assert.doesNotMatch(text, /in use|too old|decrypt|key|Cancelled/i, code);
    await click(button("Try Again"));
    await settle(30);
    assert.equal(cookies.called("scan").length, 2, code);
    await mounted.pop().unmount();
    clearSheets();
  }
});

test("macOS keeps Chrome's cookies from JAI: the sheet says Full Disk Access is needed, whichever call was refused, and offers Try Again and Permissions", async () => {
  const words_ =
    /^JAI Needs Full Disk Access macOS keeps Chrome’s cookies from other apps\. Turn on Full Disk Access for JAI, reopen JAI, then import again\. Nothing was imported\. Cancel Try Again Open Permissions$/;
  const refused = { ok: false, code: "blocked" };
  for (const [call, answers] of [
    ["sources", { sources: refused }],
    ["scan", { scan: refused }],
    ["import", { imported: refused }],
  ]) {
    const cookies = fakeCookies(answers);
    if (call === "import") await failingImport(refused);
    else {
      await pane({ cookies });
      await openImport();
      if (call === "scan") {
        await click(button("Continue"));
        await settle(30);
      }
    }
    assert.match(words(), words_, call);
    if (call === "scan") {
      await click(button("Try Again"));
      await settle(30);
      assert.equal(cookies.called("scan").length, 2);
      await click(button("Open Permissions"));
      await settle(30);
      assert.equal(title(), null, "the sheet is closed");
      assert.equal(asked.permissions, 1);
    }
    await mounted.pop().unmount();
    clearSheets();
  }
});

test("an import that fails with an unknown code, or that throws, is Import Didn’t Finish: an import began", async () => {
  await failingImport({ ok: false, code: "failed" });
  assert.equal(title(), "Import Didn’t Finish");
  assert.match(
    words(),
    /^Import Didn’t Finish Something went wrong\. Try again\. Cancel Try Again$/,
  );
  await mounted.pop().unmount();
  clearSheets();
  await failingImport(() => {
    throw new Error("SENTINEL_MESSAGE");
  });
  assert.equal(title(), "Import Didn’t Finish");
  assert.doesNotMatch(
    doc.body.textContent,
    /SENTINEL_MESSAGE/,
    "an error's message is never shown",
  );
});

test("what there is to import from cannot be read: Chrome's cookies could not be read, and Try Again reads it again", async () => {
  const answers = [{ ok: false, code: "unreadable" }];
  const cookies = fakeCookies({
    sources: () => answers.shift() ?? sourcesOf([profile("Default", "Personal")]),
  });
  await pane({ cookies });
  await openImport();
  assert.equal(title(), "Couldn’t Read Chrome’s Cookies");
  assert.match(words(), /Nothing was imported\./);
  await click(button("Try Again"));
  await settle(30);
  assert.equal(cookies.called("sources").length, 2);
  assert.equal(title(), "Import Cookies");
  assert.ok(enabled("Continue"));
});

/* ---------- Closing, late answers, progress ---------- */

test("Escape closes the sheet and the keyboard goes back to where it was", async () => {
  const cookies = fakeCookies();
  await pane({ cookies });
  const more = button("More");
  more.focus();
  await openImport();
  assert.notEqual(doc.activeElement, more, "the sheet has the keyboard");
  assert.ok(sheet().contains(doc.activeElement) || doc.activeElement === sheet());
  await dom.key(sheet(), "Escape");
  await settle(200);
  assert.equal(sheet(), null);
  assert.equal(doc.activeElement, more);
});

test("the keyboard goes to the ⋯ button when the empty page's Import button went with the empty page", async () => {
  const p = await pane({ cookies: fakeCookies() });
  const open = button("Import Cookies…");
  open.focus();
  await click(open);
  await settle(30);
  // A page opens behind the sheet: the button the keyboard came from is gone.
  p.view.container.querySelector(".br-state")?.remove();
  await click(button("Cancel"));
  await settle(200);
  assert.equal(doc.activeElement, button("More"));
});

test("after each step the keyboard is in the sheet, not on the page behind it", async () => {
  await pane();
  button("More").focus();
  await openImport();
  await click(button("Continue"));
  await settle(30);
  assert.ok(sheet().contains(doc.activeElement) || doc.activeElement === sheet(), "on the count");
  await click(button("Import 2 Sites"));
  await settle(30);
  assert.ok(
    sheet().contains(doc.activeElement) || doc.activeElement === sheet(),
    "on the guidance",
  );
  assert.notEqual(doc.activeElement, doc.body);
  // Escape from here still reaches the sheet.
  await dom.key(doc.activeElement, "Escape");
  await settle(200);
  assert.equal(sheet(), null);
});

test("an answer after the sheet has closed changes nothing, not even when it is opened again", async () => {
  let release;
  const cookies = fakeCookies({ hold: { scan: new Promise((resolve) => (release = resolve)) } });
  await pane({ cookies });
  await openImport();
  await click(button("Continue"));
  await settle(20);
  assert.equal(enabled("Continue"), false, "the scan is on its way, so Continue waits for it");
  assert.equal(title(), "Import Cookies");
  await click(button("Cancel"));
  await settle(120);
  assert.equal(sheet(), null);
  await openImport(); // the same sheet again
  assert.equal(title(), "Import Cookies");
  release(); // the first scan answers now
  await settle(40);
  assert.equal(
    title(),
    "Import Cookies",
    "the late answer is not the answer to anything on screen",
  );
  assert.equal(sheet().querySelector(".br-summary"), null);
});

test("the latest answer wins: Back while a scan is on its way drops that scan's answer", async () => {
  let release;
  const cookies = fakeCookies({
    sources: sourcesOf([profile("Default", "Personal"), profile("Profile 1", "Work")]),
    hold: { scan: new Promise((resolve) => (release = resolve)) },
  });
  await pane({ cookies });
  await openImport();
  await click(button("Continue"));
  await settle(20);
  await click(button("Continue")); // the profile step's: scans Personal (held)
  await settle(20);
  assert.equal(title(), "Choose a Chrome Profile");
  await click(button("Back"));
  await settle(20);
  assert.equal(title(), "Import Cookies");
  release();
  await settle(40);
  assert.equal(
    title(),
    "Import Cookies",
    "the scan that was asked for before Back does not take the sheet to the count",
  );
});

test("an import's answer that comes after the sheet was closed from outside and opened again is not the answer to anything on screen", async () => {
  const cookies = fakeCookies({ manual: true });
  // A job that does not stop at once when it is asked to.
  cookies.api.cancel = async () => {
    cookies.calls.push(["cancel"]);
    return { ok: true };
  };
  const render = (open) => h(ImportSheet, { api: cookies.api, open, onClose() {} });
  const view = await dom.mount(render(true));
  mounted.push(view);
  await settle(30);
  await click(button("Continue"));
  await settle(30);
  await click(button("Import 2 Sites"));
  await settle(20);
  await click(button("Import"));
  await settle(20);
  assert.equal(title(), "Waiting for macOS");
  await view.rerender(render(false));
  await settle(120);
  assert.equal(sheet(), null);
  assert.deepEqual(
    cookies.called("cancel"),
    [["cancel"]],
    "closed from outside, the job is asked to stop",
  );
  await view.rerender(render(true));
  await settle(30);
  assert.equal(title(), "Import Cookies", "it opens on the first step again");
  await cookies.finish(defaultResults());
  await cookies.emit({ phase: "site", site: "stray.example", index: 1, total: 3 });
  await settle(40);
  assert.equal(title(), "Import Cookies", "the old job's answer and progress change nothing");
  assert.doesNotMatch(words(), /stray\.example/);
});

test("a sources answer that arrives after a newer one is dropped", async () => {
  let first;
  let calls = 0;
  const cookies = fakeCookies({
    sources: () => {
      calls += 1;
      return calls === 1 ? new Promise((resolve) => (first = resolve)) : sourcesOf([]);
    },
  });
  await pane({ cookies });
  await openImport(); // the first read is held
  await click(button("Cancel"));
  await settle(120);
  await openImport(); // a second read answers: Chrome is not installed
  assert.deepEqual(choices(), [
    { text: "Google ChromeNot installed", checked: false, disabled: true },
  ]);
  first(sourcesOf([profile("Default", "Personal")]));
  await settle(40);
  assert.deepEqual(
    choices(),
    [{ text: "Google ChromeNot installed", checked: false, disabled: true }],
    "the older answer does not bring Chrome back",
  );
});

test("progress is followed only while the sheet is open, and only for an import this opening started", async () => {
  const cookies = fakeCookies({ manual: true });
  await pane({ cookies });
  assert.equal(cookies.listening(), 0, "nothing listens while the sheet is shut");
  await openImport();
  assert.equal(cookies.listening(), 1);
  // An event with no import of this opening's own running is not acted on.
  await cookies.emit({ phase: "site", site: "stray.example", index: 5, total: 9 });
  await settle(10);
  assert.equal(title(), "Import Cookies");
  assert.doesNotMatch(words(), /stray\.example/);
  await click(button("Cancel"));
  await settle(120);
  assert.equal(cookies.listening(), 0, "and it stops when the sheet closes");
});

/* ---------- After the review of B PR 4a-2 ---------- */

/** Through the confirm step and the guidance to the Import that starts the job. */
async function startImporting() {
  await toConfirm();
  await click(button("Import 2 Sites"));
  await settle(20);
  await click(button("Import"));
  await settle(20);
}
/** And, for a job that does not answer by itself, the wait for macOS. */
async function toWaiting() {
  await startImporting();
  assert.equal(title(), "Waiting for macOS");
}

test("a site the scan counted that came back with nothing imported is listed with its reason and with whether its cookies changed; a site with nothing to import is not listed", async () => {
  const cookies = fakeCookies({
    imported: {
      ok: true,
      cancelled: [],
      results: [
        result("a.example", "ok", { imported: 4 }),
        result("d.example", "failed", { unreadable: 2 }),
        result("e.example", "failed", { rejected: 3, changed: true }),
        result("c.example", "none", { expired: 2, unreadable: 1 }),
      ],
    },
  });
  await pane({ cookies });
  await startImporting();
  await settle(40);
  assert.equal(title(), "Imported 1 of 3 Sites", "the sites that were counted");
  assert.deepEqual(summary(), ["1 site imported4 cookies", "2 sites with nothing imported"]);
  assert.deepEqual(problems(), [
    "d.example2 couldn’t be readIts cookies in JAI are unchangedNothing imported",
    "e.example3 not accepted by JAI BrowserIts cookies in JAI may have changedNothing imported",
  ]);
  assert.doesNotMatch(words(), /c\.example/, "nothing to import: not listed");
});

test("a site that is nothing imported never says its cookies are unchanged when they may not be", async () => {
  const cookies = fakeCookies({
    imported: {
      ok: true,
      cancelled: [],
      results: [result("d.example", "failed", { changed: true })],
    },
  });
  await pane({ cookies });
  await startImporting();
  await settle(40);
  assert.doesNotMatch(words(), /are unchanged/);
  assert.match(words(), /Its cookies in JAI may have changed/);
});

test("the Keychain's prompt comes only after the guidance: an import that needs the key that the scan said it did not is sent to the guidance first", async () => {
  const cookies = fakeCookies({
    scan: scanOf([["a.example", 2, 2]], false),
    keyNeeded: true,
    manual: true,
  });
  await pane({ cookies });
  await toConfirm();
  await click(button("Import 1 Site"));
  await settle(30);
  assert.deepEqual(
    cookies.called("import"),
    [["import", "chrome", "Default", false]],
    "the window said it had shown no guidance",
  );
  assert.equal(title(), "Next, macOS Asks for Chrome’s Key");
  assert.match(words(), /Choose Allow \(or Allow Once\)\. Never Always Allow\./);
  assert.equal(cookies.isRunning(), false, "nothing is running, and nothing was asked");
  await click(button("Import"));
  await settle(30);
  assert.deepEqual(cookies.called("import").at(-1), ["import", "chrome", "Default", true]);
  assert.equal(title(), "Waiting for macOS");
  await cookies.finish(defaultResults());
  await settle(30);
  assert.equal(title(), "Imported 2 Sites");
});

test("a prompt that comes with no guidance shown still shows the wait for macOS: a keychain event moves the sheet to it", async () => {
  const cookies = fakeCookies({ scan: scanOf([["a.example", 2, 2]], false), manual: true });
  await pane({ cookies });
  await toConfirm();
  await click(button("Import 1 Site"));
  await settle(30);
  assert.equal(title(), "Importing 1 Site");
  await cookies.emit({ phase: "keychain" });
  assert.equal(title(), "Waiting for macOS");
  assert.match(words(), /choose Allow \(or Allow Once\)\. Never Always Allow\./);
  assert.ok(button("Cancel"));
  await cookies.emit({ phase: "site", site: "a.example", index: 1, total: 1 });
  assert.equal(title(), "Importing 1 Site");
});

test("a scan that Back left running in the main process does not make the next scan busy: the next waits for it", async () => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const cookies = fakeCookies({
    sources: sourcesOf([profile("Default", "Personal"), profile("Profile 1", "Work")]),
    hold: { scan: gate },
  });
  await pane({ cookies });
  await openImport();
  await click(button("Continue")); // the profile step
  await settle(20);
  await click(button("Continue")); // the first scan, which is held
  await settle(20);
  assert.equal(cookies.called("scan").length, 1);
  await click(button("Back"));
  await settle(20);
  await click(button("Continue"));
  await settle(20);
  await click(button("Continue")); // the second, while the first still runs in the main process
  await settle(20);
  assert.equal(cookies.called("scan").length, 1, "it does not ask while the first runs");
  assert.equal(enabled("Continue"), false, "and says it is on its way");
  release();
  await settle(60);
  assert.equal(cookies.called("scan").length, 2);
  assert.equal(title(), "Import from Chrome · Personal", "and is not told busy");
});

test("a scan left running by a sheet that was closed is waited for by the next sheet's scan", async () => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const cookies = fakeCookies({ hold: { scan: gate } });
  await pane({ cookies });
  await openImport();
  await click(button("Continue"));
  await settle(20);
  await click(button("Cancel"));
  await settle(120);
  assert.equal(sheet(), null);
  await openImport();
  await click(button("Continue"));
  await settle(20);
  assert.equal(cookies.called("scan").length, 1);
  release();
  await settle(60);
  assert.equal(cookies.called("scan").length, 2);
  assert.equal(title(), "Import from Chrome · Personal");
});

test("a job still running in the main process (an import the host closed the sheet on) is waited for before the next scan, which is then not told busy", async () => {
  const cookies = fakeCookies({ manual: true });
  // The job does not stop when it is asked to: it answers when the test says.
  cookies.api.cancel = async () => {
    cookies.calls.push(["cancel"]);
    return { ok: true };
  };
  const render = (open) => h(ImportSheet, { api: cookies.api, open, onClose() {} });
  const view = await dom.mount(render(true));
  mounted.push(view);
  await settle(30);
  await click(button("Continue"));
  await settle(30);
  await click(button("Import 2 Sites"));
  await settle(20);
  await click(button("Import"));
  await settle(20);
  assert.equal(title(), "Waiting for macOS");
  // The host closes the sheet while the import runs, and opens it again.
  await view.rerender(render(false));
  await settle(120);
  assert.deepEqual(cookies.called("cancel"), [["cancel"]]);
  assert.equal(cookies.isRunning(), true, "the main process is still on the import");
  await view.rerender(render(true));
  await settle(30);
  await click(button("Continue"));
  await settle(30);
  assert.equal(cookies.called("scan").length, 1, "the new scan is not asked while the import runs");
  assert.equal(enabled("Continue"), false, "and the sheet says it is on its way");
  await cookies.finish({ ok: false, code: "cancelled" });
  await settle(60);
  assert.equal(cookies.called("scan").length, 2, "it is asked when the import has ended");
  assert.equal(title(), "Import from Chrome · Personal", "and is not told busy");
});

test("Back from No Cookies in This Profile reads what there is to import from again, so a profile that has cookies now can be chosen", async () => {
  let has = false;
  const cookies = fakeCookies({
    sources: () => sourcesOf([profile("Default", "Personal", has)]),
  });
  await pane({ cookies });
  await openImport();
  await click(button("Continue"));
  await settle(30);
  assert.equal(title(), "No Cookies in This Profile");
  has = true; // the person signed in to a site in that profile, as the sheet said
  await click(button("Back"));
  await settle(40);
  assert.equal(cookies.called("sources").length, 2, "read again");
  assert.equal(title(), "Import Cookies");
  await click(button("Continue"));
  await settle(30);
  assert.deepEqual(cookies.called("scan"), [["scan", "chrome", "Default"]]);
  assert.equal(title(), "Import from Chrome · Personal");
});

test("a profile Chrome no longer lists (bad-request) sends the sheet back to read what there is to import from, and does not loop", async () => {
  // One profile left: the choose step.
  const one = fakeCookies({ scan: { ok: false, code: "bad-request" } });
  await pane({ cookies: one });
  await openImport();
  await click(button("Continue"));
  await settle(40);
  assert.equal(title(), "Import Cookies");
  assert.equal(one.called("sources").length, 2, "read again");
  assert.equal(button("Try Again"), undefined, "no state that scans the same profile again");
  await mounted.pop().unmount();
  clearSheets();
  // Several: the profile step.
  const many = fakeCookies({
    sources: sourcesOf([profile("Default", "Personal"), profile("Profile 1", "Work")]),
    scan: { ok: false, code: "bad-request" },
  });
  await pane({ cookies: many });
  await openImport();
  await click(button("Continue"));
  await settle(30);
  await click(button("Continue"));
  await settle(40);
  assert.equal(title(), "Choose a Chrome Profile");
  assert.equal(many.called("sources").length, 2);
  await mounted.pop().unmount();
  clearSheets();
  // An import that is told so too.
  const answers = [{ ok: false, code: "bad-request" }];
  const imp = await failingImport(() => answers.shift() ?? defaultResults());
  await settle(40);
  assert.equal(title(), "Import Cookies");
  assert.equal(imp.called("sources").length, 2);
});

test("a profile Chrome no longer lists is not offered again while the list is read again", async () => {
  let reads = 0;
  let second;
  const cookies = fakeCookies({
    sources: () =>
      ++reads === 1
        ? sourcesOf([profile("Default", "Personal"), profile("Profile 1", "Work")])
        : new Promise((resolve) => (second = resolve)),
    scan: { ok: false, code: "bad-request" },
  });
  await pane({ cookies });
  await openImport();
  await click(button("Continue"));
  await settle(30);
  await click(button("Continue")); // the profile step's: the scan says the profile is gone
  await settle(40);
  assert.equal(reads, 2, "the list is read again");
  assert.equal(title(), "Import Cookies");
  assert.deepEqual(choices(), [], "the list that has a profile that is gone is not shown");
  assert.equal(enabled("Continue"), false, "and there is nothing to continue with yet");
  second(sourcesOf([profile("Profile 1", "Work")]));
  await settle(40);
  assert.deepEqual(choices(), [
    { text: "Google ChromeProfile “Work”", checked: true, disabled: false },
  ]);
});

test("two clicks on Import in one breath ask for one import", async () => {
  const cookies = fakeCookies({ manual: true });
  await pane({ cookies });
  await toConfirm();
  await click(button("Import 2 Sites"));
  await settle(20);
  const importButton = button("Import");
  await run(() => {
    importButton.click();
    importButton.click();
  });
  await settle(20);
  await cookies.finish(defaultResults());
  await settle(40);
  assert.equal(cookies.called("import").length, 1);
  // The same where there is no guidance in the way.
  await mounted.pop().unmount();
  clearSheets();
  const plain = fakeCookies({ scan: scanOf([["a.example", 2, 2]], false), manual: true });
  await pane({ cookies: plain });
  await toConfirm();
  const go = button("Import 1 Site");
  await run(() => {
    go.click();
    go.click();
  });
  await settle(20);
  await plain.finish({
    ok: true,
    results: [result("a.example", "ok", { imported: 2 })],
    cancelled: [],
  });
  await settle(40);
  assert.equal(plain.called("import").length, 1);
});

test("the menu path returns the keyboard to the ⋯ button, whichever control had it when the menu answered", async () => {
  const choice = {
    get value() {
      // The menu answers while the keyboard is somewhere else in the pane.
      button("Reload")?.focus();
      return "import";
    },
  };
  await pane({ choice, page: true });
  const more = button("More");
  more.focus();
  await openImport();
  assert.ok(sheet());
  await dom.key(sheet(), "Escape");
  await settle(200);
  assert.equal(sheet(), null);
  assert.equal(
    doc.activeElement,
    more,
    "the ⋯ button, which asked for the menu, not the control that had it later",
  );
});

test("the choose step says Chrome is not changed (only Chrome can be imported from for now), and offers no Safari import", async () => {
  await pane();
  await openImport();
  assert.match(words(), /Chrome is not changed\./);
  assert.doesNotMatch(words(), /Safari/);
  assert.equal(button("Safari"), undefined);
});

test("the choose step names only the browsers it offers: Chrome alone says Chrome is not changed, and Safari is named when it is offered (4b)", async () => {
  const draw = (browsers) =>
    h(ImportDialog, { open: true, step: "choose", from: "chrome", browsers, onClose() {} });
  const chrome = { name: "Google Chrome", detail: "2 profiles" };
  const view = await dom.mount(draw([chrome]));
  mounted.push(view);
  await settle(30);
  assert.match(words(), /Chrome is not changed\./);
  assert.doesNotMatch(words(), /Safari/);
  await view.rerender(draw([chrome, { name: "Safari", detail: "Needs Full Disk Access" }]));
  await settle(30);
  assert.match(words(), /Chrome and Safari are not changed\./);
});

test("the sheets are held above the pane: a pane that is mounted again (another chat, or across the dock threshold) neither closes the sheet nor stops the import, nor lets the page's view flash over it", async () => {
  const cookies = fakeCookies({ manual: true });
  const p = await pane({ cookies });
  await toWaiting();
  // The pane goes and comes back in another place of the tree, for another chat: its host is made again.
  await p.view.rerender(
    h(BrowserSheetsProvider, null, h("section", { className: "moved" }, host(p.store, "other"))),
  );
  await settle(60);
  assert.equal(title(), "Waiting for macOS", "the sheet is where it was");
  assert.deepEqual(cookies.called("cancel"), [], "and no job was asked to stop");
  assert.equal(cookies.listening(), 1);
  // The first thing the new pane tells the main process is that a dialog is open: its view is not to be shown over the sheet.
  const placed = () =>
    p.calls
      .filter((call) => call[0] === "viewport" && call[1].chatId === "other")
      .map((call) => call[1]);
  assert.ok(placed().length > 0, "the new pane placed its view");
  assert.equal(placed()[0].still, true, "from its first frame, a still stands in for the page");
  await cookies.emit({ phase: "site", site: "a.example", index: 1, total: 2 });
  assert.equal(title(), "Importing 2 Sites", "progress is still followed");
  await settle(200);
  assert.deepEqual(
    placed().filter((payload) => payload.still !== true),
    [],
    "and in no frame while the sheet is open is the page's view shown over it",
  );
  await cookies.finish(defaultResults());
  await settle(40);
  assert.equal(title(), "Imported 2 Sites");
  assert.ok(button("Done"));
});

test("an open import sheet stands the page's view down like any other dialog: every frame says `still` while it is open (the main process then takes the corner covers away with the view), and none does once it has closed", async () => {
  const p = await pane({ page: true });
  const root = () =>
    p.calls
      .filter((call) => call[0] === "viewport" && call[1].chatId === "root")
      .map((call) => call[1]);
  await settle(100);
  assert.equal(root().at(-1).still, false, "the page is shown before the sheet is opened");
  await openImport();
  await settle(300);
  const opened = root().length;
  assert.equal(root().at(-1).still, true, "stood down for the sheet");
  assert.ok(
    root().at(-1).radius !== undefined,
    "the frame is the one that carries the corners' radius and colours",
  );
  await click(button("Cancel"));
  await settle(400);
  assert.equal(sheet(), null);
  assert.equal(root().at(-1).still, false, "and shown again when it has closed");
  assert.ok(root().length > opened);
});

test("the sheets are mounted above the app's frame, so neither the dock threshold nor a chat switch can unmount them", () => {
  const app = readFileSync(`${desktopRoot}/renderer/src/mac/JaiApp.tsx`, "utf8");
  const provider = app.indexOf("<BrowserSheetsProvider");
  assert.ok(provider > 0, "JaiApp mounts the provider");
  assert.ok(provider < app.indexOf("<MacFrame"), "above the frame that holds both layouts");
  assert.ok(app.indexOf("</BrowserSheetsProvider>") > app.indexOf("</MacFrame>"));
  // Open Permissions on a blocked import shows Settings at that section.
  assert.match(app, /<BrowserSheetsProvider onPermissions=\{openPermissions\}>/);
  assert.match(app, /setDialog\(\{ kind: "settings", section: "permissions" \}\)/);
  assert.match(
    app,
    /initialSection=\{\s*dialog\?\.kind === "settings" \? dialog\.section : undefined\s*\}/,
  );
  const hostSource = readFileSync(`${desktopRoot}/renderer/src/mac/BrowserHost.tsx`, "utf8");
  assert.doesNotMatch(hostSource, /<ImportSheet/, "the pane does not hold a sheet");
});

/* ---------- What the window is given ---------- */

test("the api the window calls has the five calls and no value, and nothing but the named fields reaches the screen", async () => {
  const decoy = "SENTINEL_VALUE_0f3a";
  const noisy = (answer) => ({
    ...answer,
    value: decoy,
    name: decoy,
    path: `/Users/${decoy}`,
    token: decoy,
  });
  const cookies = fakeCookies({
    sources: noisy({
      ...sourcesOf([{ ...profile("Default", "Personal"), value: decoy }]),
      chrome: {
        profiles: [{ ...profile("Default", "Personal"), value: decoy, path: decoy }],
        value: decoy,
      },
    }),
    scan: noisy({
      ...defaultScan(),
      sites: defaultScan().sites.map((site) => ({ ...site, value: decoy, name: decoy })),
    }),
    imported: noisy({
      ...defaultResults(),
      results: defaultResults().results.map((r) => ({
        ...r,
        value: decoy,
        name: decoy,
        cookies: [{ value: decoy }],
      })),
    }),
  });
  assert.deepEqual(Object.keys(cookies.api).sort(), [
    "cancel",
    "import",
    "onProgress",
    "scan",
    "sources",
  ]);
  await pane({ cookies });
  await toConfirm();
  await click(button("Import 2 Sites"));
  await settle(20);
  await cookies.emit({ phase: "keychain", value: decoy });
  await click(button("Import"));
  await settle(40);
  assert.equal(title(), "Imported 2 Sites");
  assert.equal(
    doc.body.innerHTML.includes(decoy),
    false,
    "no value, name, path or token is on the screen",
  );
  assert.equal(doc.body.textContent.includes("SENTINEL"), false);
  // And the sheet's own source reads no cookie value or name: its calls take a source and a profile folder and nothing else.
  const source = readFileSync(`${desktopRoot}/renderer/src/mac/BrowserImportSheet.tsx`, "utf8");
  assert.doesNotMatch(source, /\.value\b|\.name\b.*cookie|cookie\.name|cookie\.value/i);
  assert.deepEqual(
    cookies.calls.filter((call) => call[0] === "scan" || call[0] === "import"),
    [
      ["scan", "chrome", "Default"],
      ["import", "chrome", "Default", true],
    ],
  );
});

test("a main process that throws instead of answering a scan is Couldn’t Read Chrome’s Cookies, and no message is shown", async () => {
  const cookies = fakeCookies({
    scan: () => {
      throw new Error("SENTINEL_BOOM");
    },
  });
  await pane({ cookies });
  await openImport();
  await click(button("Continue"));
  await settle(30);
  assert.equal(title(), "Couldn’t Read Chrome’s Cookies");
  assert.doesNotMatch(doc.body.textContent, /SENTINEL_BOOM/);
});

/* ---------- After the second review of B PR 4a-2 ---------- */

test("the total while importing is the main process's, not the scan's, and the bar follows its index", async () => {
  const cookies = fakeCookies({ manual: true });
  await pane({ cookies });
  await toWaiting();
  // The scan said 2 sites; the import read the file again and walks 5.
  await cookies.emit({ phase: "site", site: "a.example", index: 1, total: 5 });
  assert.equal(title(), "Importing 5 Sites");
  assert.match(words(), /Importing a\.example… 0 of 5/);
  await cookies.emit({ phase: "site", site: "c.example", index: 3, total: 5 });
  assert.equal(title(), "Importing 5 Sites");
  assert.match(words(), /Importing c\.example… 2 of 5/);
  await cookies.finish(defaultResults());
  await settle(30);
});

test("a failed site is never listed for no reason: cookies that expired since the scan say so, and a site whose import failed says that", async () => {
  const cookies = fakeCookies({
    imported: {
      ok: true,
      cancelled: [],
      results: [
        result("a.example", "ok", { imported: 4 }),
        result("d.example", "failed", { expired: 2 }),
        result("e.example", "failed", { changed: true }),
        result("f.example", "failed", { unreadable: 1, expired: 3 }),
        result("g.example", "partial", { imported: 1, unreadable: 1, expired: 5 }),
        result("h.example", "partial", { imported: 2 }),
      ],
    },
  });
  await pane({ cookies });
  await startImporting();
  await settle(40);
  assert.deepEqual(problems(), [
    "g.example1 couldn’t be read1 of 2 cookies",
    "h.example2 cookies",
    "d.example2 had expiredIts cookies in JAI are unchangedNothing imported",
    "e.exampleImporting it failedIts cookies in JAI may have changedNothing imported",
    "f.example1 couldn’t be readIts cookies in JAI are unchangedNothing imported",
  ]);
});

test("an import that answers unreadable, before anything began, is Couldn’t Read Chrome’s Cookies, and Try Again scans again", async () => {
  const cookies = fakeCookies({ imported: { ok: false, code: "unreadable" } });
  await pane({ cookies });
  await startImporting();
  await settle(30);
  assert.equal(title(), "Couldn’t Read Chrome’s Cookies");
  assert.match(words(), /^Couldn’t Read Chrome’s Cookies Nothing was imported\. Cancel Try Again$/);
  assert.doesNotMatch(words(), /Something went wrong/);
  await click(button("Try Again"));
  await settle(40);
  assert.equal(cookies.called("scan").length, 2);
  assert.equal(title(), "Import from Chrome · Personal");
});

test("Chrome gone since the list was read keeps what the list said about the Browser's cookies", async () => {
  const cookies = fakeCookies({
    sources: sourcesOf([profile("Default", "Personal")], false),
    scan: { ok: false, code: "not-installed" },
  });
  await pane({ cookies });
  await openImport();
  assert.match(words(), /Cookies are stored unencrypted in a run from source\./);
  await click(button("Continue"));
  await settle(30);
  assert.deepEqual(choices(), [
    { text: "Google ChromeNot installed", checked: false, disabled: true },
  ]);
  assert.match(words(), /Cookies are stored unencrypted in a run from source\./);
});
