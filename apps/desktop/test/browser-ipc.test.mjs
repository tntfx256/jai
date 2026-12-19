import test from "node:test";
import assert from "node:assert/strict";
import { cookieProgressForWindow, createBrowserIpc, isTrustedSender } from "../src/browser-ipc.ts";
import { buildMenuTemplate } from "../src/app-menu.ts";

const mainFrame = { url: "file:///Applications/JAI.app/Contents/Resources/app/dist/renderer.html" };
const main = { mainFrame, isDestroyed: () => false };
const trustedEvent = { sender: main, senderFrame: mainFrame };

function setup(overrides = {}) {
  const calls = [];
  const spy =
    (name) =>
    (...args) => {
      calls.push([name, ...args]);
      return name === "address"
        ? "address" in overrides
          ? overrides.address
          : "https://example.com/a"
        : name === "tabs"
          ? [{ tabId: "t1" }]
          : name === "still"
            ? Promise.resolve("data:x")
            : { ok: true };
    };
  const manager = Object.fromEntries(
    [
      "openUrl",
      "go",
      "back",
      "forward",
      "reload",
      "stop",
      "dismiss",
      "close",
      "tabs",
      "icons",
      "newTab",
      "still",
      "address",
      "setViewport",
      "answerDialog",
      "answerDialogQuietly",
      "point",
      "pointKey",
      "pickDevice",
    ].map((name) => [name, spy(name)]),
  );
  // Read to draw the menu, so it is not counted with the calls that act.
  manager.device = () => ("device" in overrides ? overrides.device : null);
  const clipboard = [],
    opened = [];
  let menu = null;
  // The cookie import: every call is recorded, and what it answers is the test's (`overrides.cookies`), or an empty success.
  const cookies = overrides.cookies ?? {
    sources: async () => {
      calls.push(["cookies.sources"]);
      return { ok: true, chrome: null, safari: null, encrypted: true };
    },
    scan: async (request) => {
      calls.push(["cookies.scan", request]);
      return {
        ok: true,
        sites: [],
        totals: { sites: 0, total: 0, importable: 0, session: 0, unreadable: 0 },
        needsKey: false,
      };
    },
    import: async (request) => {
      calls.push(["cookies.import", request]);
      return { ok: true, results: [], cancelled: [] };
    },
    cancel: () => {
      calls.push(["cookies.cancel"]);
    },
  };
  // The address list: every call recorded with the others, and what it answers is the test's (`overrides.history`).
  const history =
    "noHistory" in overrides
      ? undefined
      : (overrides.history ?? {
          search: async (query) => {
            calls.push(["history.search", query]);
            return [];
          },
          remove: async (url) => {
            calls.push(["history.remove", url]);
            return true;
          },
        });
  const ipc = createBrowserIpc({
    manager,
    history,
    cookies: "noCookies" in overrides ? undefined : cookies,
    mainContents: () => overrides.main ?? main,
    browsers: async () => [
      { id: "safari", name: "Safari" },
      { id: "chrome", name: "Chrome" },
    ],
    openLinkWith: async (href, id) => {
      opened.push([href, id]);
      return true;
    },
    writeClipboard: (text) => clipboard.push(text),
    popupMenu: async (items) => {
      menu = items;
      return overrides.choose ?? null;
    },
  });
  return { ipc, calls, clipboard, opened, menu: () => menu };
}

test("only the main window's top frame is trusted", () => {
  assert.equal(isTrustedSender(trustedEvent, main), true);
  const otherFrame = { url: "file:///x/renderer.html" };
  assert.equal(
    isTrustedSender({ sender: main, senderFrame: otherFrame }, main),
    false,
    "a frame inside the page",
  );
  assert.equal(
    isTrustedSender({ sender: {}, senderFrame: mainFrame }, main),
    false,
    "another web contents",
  );
  assert.equal(isTrustedSender({ sender: main, senderFrame: null }, main), false, "no frame");
  assert.equal(isTrustedSender({ sender: main }, main), false);
  assert.equal(isTrustedSender(trustedEvent, null), false, "no window");
  assert.equal(
    isTrustedSender(trustedEvent, { ...main, isDestroyed: () => true }),
    false,
    "a destroyed window",
  );
  const web = { url: "https://evil.example/" };
  assert.equal(
    isTrustedSender(
      { sender: { mainFrame: web }, senderFrame: web },
      { mainFrame: web, isDestroyed: () => false },
    ),
    false,
    "a main frame that is not the app's file",
  );
});

test("every handler refuses an untrusted sender and does nothing", async () => {
  const { ipc, calls } = setup();
  const strangers = [
    { sender: {}, senderFrame: mainFrame },
    { sender: main, senderFrame: { url: "file:///x" } },
    { sender: main, senderFrame: null },
  ];
  const args = {
    "jai:browser-open": ["c", "https://example.com/"],
    "jai:browser-new": ["c"],
    "jai:browser-go": ["c", "example.com", "t1"],
    "jai:browser-nav": ["c", "back", "t1"],
    "jai:browser-close": ["c", "t1"],
    "jai:browser-tabs": [],
    "jai:browser-icons": [],
    "jai:browser-still": ["c", "t1"],
    "jai:browser-menu": ["c", { x: 1, y: 2 }, "t1"],
    "jai:browser-dialog": ["c", "t1", "d1", true, false],
    "jai:browser-dialog-quiet": ["c", "t1", "d1"],
    "jai:browser-device": ["c", "t1", { id: "ipad" }],
    "jai:browser-point": ["c", "t1", true],
    "jai:browser-point-key": ["c", "t1", "up"],
    "jai:history-search": ["fer"],
    "jai:history-remove": ["https://a.example/"],
    "jai:cookies-sources": [],
    "jai:cookies-scan": ["chrome", "Default"],
    "jai:cookies-import": ["chrome", "Default", true],
    "jai:cookies-cancel": [],
  };
  for (const [channel, handler] of Object.entries(ipc.handle)) {
    assert.ok(channel in args, channel + " is covered by this test");
    for (const stranger of strangers)
      await assert.rejects(async () => handler(stranger, ...args[channel]), /Not allowed/, channel);
  }
  ipc.on["jai:browser-viewport"](strangers[0], {
    chatId: "c",
    rect: { x: 0, y: 0, width: 1, height: 1 },
    visible: true,
    still: false,
  });
  assert.deepEqual(calls, []);
});

test("a trusted sender reaches the manager with checked arguments", async () => {
  const { ipc, calls } = setup();
  await ipc.handle["jai:browser-open"](trustedEvent, "chat-1", "https://example.com/");
  await ipc.handle["jai:browser-go"](trustedEvent, "chat-1", "example.com", "t1");
  for (const action of ["back", "forward", "reload", "stop", "dismiss"])
    await ipc.handle["jai:browser-nav"](trustedEvent, "chat-1", action, "t1");
  await ipc.handle["jai:browser-close"](trustedEvent, "chat-1", "t1");
  assert.equal(await ipc.handle["jai:browser-still"](trustedEvent, "chat-1", "t1"), "data:x");
  assert.deepEqual(await ipc.handle["jai:browser-tabs"](trustedEvent), [{ tabId: "t1" }]);
  await ipc.handle["jai:browser-new"](trustedEvent, "chat-1");
  assert.deepEqual(
    calls.map((call) => call[0]),
    [
      "openUrl",
      "go",
      "back",
      "forward",
      "reload",
      "stop",
      "dismiss",
      "close",
      "still",
      "tabs",
      "newTab",
    ],
  );
});

test("arguments that are not what they should be are refused", async () => {
  const { ipc, calls } = setup();
  for (const chat of [undefined, null, 5, "", "x".repeat(300), {}, ["a"]]) {
    await assert.rejects(
      async () => ipc.handle["jai:browser-open"](trustedEvent, chat, "https://example.com/"),
      /Invalid chat/,
    );
    await assert.rejects(
      async () => ipc.handle["jai:browser-new"](trustedEvent, chat),
      /Invalid chat/,
    );
  }
  for (const action of ["goto", "", 5, null, "constructor", "__proto__", "toString"])
    await assert.rejects(
      async () => ipc.handle["jai:browser-nav"](trustedEvent, "c", action, "t1"),
      /Invalid action/,
    );
  for (const text of [5, null, {}, "x".repeat(5000)])
    await assert.rejects(
      async () => ipc.handle["jai:browser-go"](trustedEvent, "c", text, "t1"),
      /Invalid address/,
    );
  for (const options of [null, 5, {}, { x: NaN, y: 1 }, { x: 1, y: "2" }, { x: 1e9, y: 1 }])
    await assert.rejects(
      async () => ipc.handle["jai:browser-menu"](trustedEvent, "c", options, "t1"),
      /Invalid position/,
    );
  assert.deepEqual(calls, []);
});

test("an address to open is capped at the same length as one typed", async () => {
  const { ipc, calls } = setup();
  const long = "https://example.com/" + "a".repeat(4100);
  await assert.rejects(
    async () => ipc.handle["jai:browser-open"](trustedEvent, "c", long),
    /Invalid address/,
  );
  await ipc.handle["jai:browser-open"](
    trustedEvent,
    "c",
    "https://example.com/" + "a".repeat(4000),
  );
  assert.deepEqual(
    calls.map((call) => call[0]),
    ["openUrl"],
  );
});

test("the viewport message carries whether the address is being typed, and refuses anything else for it", () => {
  const { ipc, calls } = setup();
  const rect = { x: 1, y: 2, width: 3, height: 4 };
  const send = (payload) => ipc.on["jai:browser-viewport"](trustedEvent, payload);
  send({ chatId: "c", rect, editing: true, visible: true, still: false });
  send({ chatId: "c", rect, visible: true, still: false });
  send({ chatId: "c", rect, editing: "yes", visible: true, still: false });
  assert.deepEqual(
    calls.map((call) => call[1].editing),
    [true, undefined],
  );
});

test("the viewport message needs a chat or null, and two booleans; the rectangle is the manager's to check", () => {
  const { ipc, calls } = setup();
  const send = (payload) => ipc.on["jai:browser-viewport"](trustedEvent, payload);
  const rect = { x: 1, y: 2, width: 3, height: 4 };
  send({
    chatId: "c",
    rect,
    radius: 11,
    background: "#ffffff",
    ground: "#f6f6f7",
    hairline: "#ddddde",
    visible: true,
    still: false,
  });
  send({ chatId: null, rect: null, visible: false, still: false });
  assert.equal(calls.length, 2);
  for (const bad of [
    null,
    5,
    "x",
    { chatId: 5, rect, visible: true, still: false },
    { chatId: "", rect, visible: true, still: false },
    { chatId: "c", rect, visible: "yes", still: false },
    { chatId: "c", rect, visible: true },
  ])
    send(bad);
  assert.equal(calls.length, 2);
  assert.equal(calls[0][0], "setViewport");
  assert.equal(calls[0][1].background, "#ffffff");
  assert.deepEqual([calls[0][1].ground, calls[0][1].hairline], ["#f6f6f7", "#ddddde"]);
});

test("the ⋯ menu lists Copy Address and the other browsers, and acts on the choice", async () => {
  let t = setup({ choose: "copy" });
  assert.equal(
    await t.ipc.handle["jai:browser-menu"](trustedEvent, "c", { x: 1, y: 2 }, "t1"),
    null,
  );
  assert.deepEqual(
    t.menu().map((item) => item.label),
    ["Copy Address", "Open With Safari", "Open With Chrome", "Device Size", "Import Cookies…"],
  );
  assert.deepEqual(t.clipboard, ["https://example.com/a"]);
  t = setup({ choose: "with:chrome" });
  assert.equal(
    await t.ipc.handle["jai:browser-menu"](trustedEvent, "c", { x: 1, y: 2 }, "t1"),
    null,
  );
  assert.deepEqual(t.opened, [["https://example.com/a", "chrome"]]);
  // Import Cookies… is there (the import is there to open), set apart by a separator.
  assert.deepEqual(
    t.menu().map((item) => [item.label, item.separatorBefore === true]),
    [
      ["Copy Address", false],
      ["Open With Safari", false],
      ["Open With Chrome", false],
      ["Device Size", true],
      ["Import Cookies…", false],
    ],
  );
  // Device Size has the presets under it, the tab's own checked; a choice is the manager's and nothing goes back to the pane.
  t = setup({ choose: "device:ipad", device: { id: "laptop" } });
  assert.equal(
    await t.ipc.handle["jai:browser-menu"](trustedEvent, "c", { x: 1, y: 2 }, "t1"),
    null,
  );
  const sizes = t.menu().find((item) => item.label === "Device Size").submenu;
  assert.deepEqual(
    sizes.filter((item) => item.checked).map((item) => item.id),
    ["device:laptop"],
  );
  assert.deepEqual(
    [sizes[0].label, sizes.at(-1).label, sizes.every((item) => item.enabled)],
    ["Fit Pane", "Custom…", true],
  );
  assert.deepEqual(t.calls.at(-1), ["pickDevice", "c", "t1", "ipad"]);
  // A tab that is not there has the item off.
  t = setup({ device: undefined });
  await t.ipc.handle["jai:browser-menu"](trustedEvent, "c", { x: 1, y: 2 }, "t9");
  assert.equal(t.menu().find((item) => item.label === "Device Size").enabled, false);
  // Import Cookies… is the pane's to open, so the choice is returned.
  t = setup({ choose: "import" });
  assert.equal(
    await t.ipc.handle["jai:browser-menu"](trustedEvent, "c", { x: 1, y: 2 }, "t1"),
    "import",
  );
  // Without a page, the items that need one are off, and a choice made anyway does nothing. Import Cookies… needs no page.
  t = setup({ choose: "copy", address: null });
  await t.ipc.handle["jai:browser-menu"](trustedEvent, "c", { x: 1, y: 2 }, "t1");
  assert.deepEqual(
    t.menu().map((item) => [item.label, item.enabled]),
    [
      ["Copy Address", false],
      ["Open With Safari", false],
      ["Open With Chrome", false],
      ["Device Size", true],
      ["Import Cookies…", true],
    ],
  );
  // A main process with no import offers no Import Cookies…, and a choice of it (made up) is not an action.
  t = setup({ choose: "import", noCookies: true });
  assert.equal(
    await t.ipc.handle["jai:browser-menu"](trustedEvent, "c", { x: 1, y: 2 }, "t1"),
    null,
  );
  assert.deepEqual(
    t.menu().map((item) => item.label),
    ["Copy Address", "Open With Safari", "Open With Chrome", "Device Size"],
  );
  assert.deepEqual(t.clipboard, []);
  // A choice the menu did not offer is not an action.
  t = setup({ choose: "rm -rf" });
  assert.equal(
    await t.ipc.handle["jai:browser-menu"](trustedEvent, "c", { x: 1, y: 2 }, "t1"),
    null,
  );
});

test("an untrusted sender cannot use the cookie import", async () => {
  const { ipc, calls } = setup();
  const strangers = [
    { sender: {}, senderFrame: mainFrame },
    { sender: main, senderFrame: { url: "file:///x" } },
    { sender: main, senderFrame: null },
  ];
  const args = {
    "jai:cookies-sources": [],
    "jai:cookies-scan": ["chrome", "Default"],
    "jai:cookies-import": ["chrome", "Default", true],
    "jai:cookies-cancel": [],
  };
  for (const [channel, extra] of Object.entries(args))
    for (const stranger of strangers)
      await assert.rejects(
        async () => ipc.handle[channel](stranger, ...extra),
        /Not allowed/,
        channel,
      );
  assert.deepEqual(calls, []);
});

/* ---------- Cookie import ---------- */

const cookieEvent = trustedEvent;
/** What an answer may hold, as a list of every key at every depth, so that a field added on the way is seen. */
const keysOf = (value, found = new Set()) => {
  if (Array.isArray(value)) for (const item of value) keysOf(item, found);
  else if (value && typeof value === "object")
    for (const [key, inner] of Object.entries(value)) {
      found.add(key);
      keysOf(inner, found);
    }
  return found;
};

test("the cookie channels hand the window's request to the import with checked arguments, and answer an object with ok", async () => {
  const { ipc, calls } = setup();
  assert.deepEqual(await ipc.handle["jai:cookies-sources"](cookieEvent), {
    ok: true,
    chrome: null,
    safari: null,
    encrypted: true,
  });
  assert.deepEqual(await ipc.handle["jai:cookies-scan"](cookieEvent, "chrome", "Profile 2"), {
    ok: true,
    sites: [],
    totals: { sites: 0, total: 0, importable: 0, session: 0, unreadable: 0 },
    needsKey: false,
  });
  assert.deepEqual(await ipc.handle["jai:cookies-import"](cookieEvent, "chrome", "Default", true), {
    ok: true,
    results: [],
    cancelled: [],
  });
  assert.deepEqual(await ipc.handle["jai:cookies-cancel"](cookieEvent), { ok: true });
  assert.deepEqual(calls, [
    ["cookies.sources"],
    ["cookies.scan", { source: "chrome", profile: "Profile 2" }],
    ["cookies.import", { source: "chrome", profile: "Default", guided: true }],
    ["cookies.cancel"],
  ]);
});

test("bad arguments are a code and reach nothing: a source that is not Chrome, a profile that is not a folder name", async () => {
  const { ipc, calls } = setup();
  for (const channel of ["jai:cookies-scan", "jai:cookies-import"])
    for (const [source, profile] of [
      ["safari", "Default"],
      ["chrome", "../Default"],
      ["chrome", "a/b"],
      ["chrome", ""],
      ["chrome", 5],
      ["chrome", null],
      ["chrome", undefined],
      ["chrome", "x".repeat(70)],
      [undefined, "Default"],
      [{}, "Default"],
    ])
      assert.deepEqual(
        await ipc.handle[channel](cookieEvent, source, profile, true),
        { ok: false, code: "bad-request" },
        `${channel} ${String(source)} ${String(profile)}`,
      );
  assert.deepEqual(calls, []);
});

test("an import is asked for only with the window's word on the guidance, a boolean: anything else is a bad request that reaches nothing", async () => {
  const { ipc, calls } = setup();
  for (const guided of [undefined, null, "true", 1, 0, {}, []])
    assert.deepEqual(
      await ipc.handle["jai:cookies-import"](cookieEvent, "chrome", "Default", guided),
      { ok: false, code: "bad-request" },
      String(guided),
    );
  assert.deepEqual(calls, []);
  // A boolean passes, as it is: true says the guidance was shown, false says it was not.
  await ipc.handle["jai:cookies-import"](cookieEvent, "chrome", "Default", false);
  await ipc.handle["jai:cookies-import"](cookieEvent, "chrome", "Default", true);
  assert.deepEqual(calls, [
    ["cookies.import", { source: "chrome", profile: "Default", guided: false }],
    ["cookies.import", { source: "chrome", profile: "Default", guided: true }],
  ]);
});

test("an import that throws is a code, and what it threw never reaches the window", async () => {
  const boom = () => {
    throw new Error("SENTINEL_ERROR_MESSAGE /Users/someone/Library/Cookies");
  };
  const { ipc } = setup({
    cookies: { sources: boom, scan: boom, import: boom, cancel: boom },
  });
  const answers = [
    await ipc.handle["jai:cookies-sources"](cookieEvent),
    await ipc.handle["jai:cookies-scan"](cookieEvent, "chrome", "Default"),
    await ipc.handle["jai:cookies-import"](cookieEvent, "chrome", "Default", true),
    await ipc.handle["jai:cookies-cancel"](cookieEvent),
  ];
  for (const answer of answers) assert.deepEqual(answer, { ok: false, code: "failed" });
  // A rejection too.
  const rejects = async () => Promise.reject(new Error("SENTINEL_REJECTION"));
  const second = setup({
    cookies: { sources: rejects, scan: rejects, import: rejects, cancel() {} },
  });
  assert.deepEqual(await second.ipc.handle["jai:cookies-scan"](cookieEvent, "chrome", "Default"), {
    ok: false,
    code: "failed",
  });
});

test("without an import the cookie channels say so", async () => {
  const { ipc } = setup({ noCookies: true });
  for (const [channel, extra] of [
    ["jai:cookies-sources", []],
    ["jai:cookies-scan", ["chrome", "Default"]],
    ["jai:cookies-import", ["chrome", "Default", true]],
    ["jai:cookies-cancel", []],
  ])
    assert.deepEqual(await ipc.handle[channel](cookieEvent, ...extra), {
      ok: false,
      code: "unavailable",
    });
});

test("every answer is rebuilt from named fields: nothing else the import returned reaches the window", async () => {
  const extra = {
    name: "SENTINEL_NAME",
    value: "SENTINEL_VALUE",
    path: "/Users/x/Cookies",
    token: "SENTINEL_TOKEN",
  };
  const { ipc } = setup({
    cookies: {
      sources: async () => ({
        ok: true,
        chrome: {
          profiles: [{ ...extra, id: "Default", name: "Person 1", hasCookies: true }],
          ...extra,
        },
        safari: { profiles: [] },
        encrypted: false,
        ...extra,
      }),
      scan: async () => ({
        ok: true,
        sites: [{ site: "a.com", importable: 2, total: 3, session: 1, unreadable: 1, ...extra }],
        totals: { sites: 1, total: 3, importable: 2, session: 1, unreadable: 1, ...extra },
        needsKey: true,
        ...extra,
      }),
      import: async () => ({
        ok: true,
        results: [
          {
            site: "a.com",
            imported: 2,
            unreadable: 1,
            rejected: 0,
            expired: 3,
            staleLeft: 0,
            session: 1,
            status: "partial",
            changed: true,
            ...extra,
          },
          {
            site: "b.com",
            imported: -1,
            unreadable: 1.5,
            rejected: "x",
            expired: -2,
            staleLeft: NaN,
            session: null,
            status: "weird",
            changed: "true",
          },
        ],
        cancelled: ["c.com", 5, null, "d.com"],
        ...extra,
      }),
      cancel() {},
    },
  });
  const sources = await ipc.handle["jai:cookies-sources"](cookieEvent);
  assert.deepEqual(sources, {
    ok: true,
    chrome: { profiles: [{ id: "Default", name: "Person 1", hasCookies: true }] },
    safari: null,
    encrypted: false,
  });
  const scan = await ipc.handle["jai:cookies-scan"](cookieEvent, "chrome", "Default");
  assert.deepEqual(scan, {
    ok: true,
    sites: [{ site: "a.com", importable: 2, total: 3, session: 1, unreadable: 1 }],
    totals: { sites: 1, total: 3, importable: 2, session: 1, unreadable: 1 },
    needsKey: true,
  });
  const done = await ipc.handle["jai:cookies-import"](cookieEvent, "chrome", "Default", true);
  assert.deepEqual(done, {
    ok: true,
    results: [
      {
        site: "a.com",
        imported: 2,
        unreadable: 1,
        rejected: 0,
        expired: 3,
        staleLeft: 0,
        session: 1,
        status: "partial",
        changed: true,
      },
      {
        site: "b.com",
        imported: 0,
        unreadable: 0,
        rejected: 0,
        expired: 0,
        staleLeft: 0,
        session: 0,
        status: "failed",
        changed: false,
      },
    ],
    cancelled: ["c.com", "d.com"],
  });
  // Deep: no key at any depth is one the window should not have.
  const allowed = new Set([
    "ok",
    "chrome",
    "profiles",
    "id",
    "name",
    "hasCookies",
    "safari",
    "encrypted",
    "sites",
    "site",
    "importable",
    "total",
    "session",
    "unreadable",
    "totals",
    "needsKey",
    "results",
    "imported",
    "rejected",
    "expired",
    "staleLeft",
    "status",
    "changed",
    "cancelled",
  ]);
  for (const answer of [sources, scan, done])
    for (const key of keysOf(answer)) assert.ok(allowed.has(key), key);
  assert.equal(JSON.stringify([sources, scan, done]).includes("SENTINEL"), false);
});

test("a scan says the key is needed only when the import says so with a true", async () => {
  const scan = (needsKey) => ({
    ok: true,
    sites: [],
    totals: { sites: 0, total: 0, importable: 0, session: 0, unreadable: 0 },
    ...(needsKey === undefined ? {} : { needsKey }),
  });
  for (const [given, expected] of [
    [true, true],
    [false, false],
    [undefined, false],
    ["true", false],
    [1, false],
  ]) {
    const { ipc } = setup({
      cookies: { sources() {}, scan: async () => scan(given), import() {}, cancel() {} },
    });
    const answer = await ipc.handle["jai:cookies-scan"](cookieEvent, "chrome", "Default");
    assert.equal(answer.needsKey, expected, String(given));
  }
});

test("a site's status is ok, partial, none or failed, and anything else is failed", async () => {
  const result = (status) => ({
    site: "a.com",
    imported: 0,
    unreadable: 0,
    rejected: 0,
    expired: 1,
    staleLeft: 0,
    session: 0,
    status,
  });
  const { ipc } = setup({
    cookies: {
      sources() {},
      scan() {},
      import: async () => ({
        ok: true,
        results: ["ok", "partial", "none", "failed", "skipped", undefined].map(result),
        cancelled: [],
      }),
      cancel() {},
    },
  });
  const done = await ipc.handle["jai:cookies-import"](cookieEvent, "chrome", "Default", true);
  assert.deepEqual(
    done.results.map((entry) => entry.status),
    ["ok", "partial", "none", "failed", "failed", "failed"],
  );
  assert.equal(done.results[2].expired, 1);
});

test("a failure carries a code made of lower-case words, and anything else is `failed`", async () => {
  for (const [code, expected] of [
    ["file-in-use", "file-in-use"],
    ["too-old", "too-old"],
    ["needs-guidance", "needs-guidance"],
    ["SENTINEL MESSAGE", "failed"],
    ["/Users/x", "failed"],
    ["", "failed"],
    [5, "failed"],
    [undefined, "failed"],
    ["a".repeat(40), "failed"],
  ]) {
    const { ipc } = setup({
      cookies: {
        sources() {},
        scan: async () => ({ ok: false, code }),
        import: async () => ({ ok: false, code }),
        cancel() {},
      },
    });
    assert.deepEqual(
      await ipc.handle["jai:cookies-scan"](cookieEvent, "chrome", "Default"),
      { ok: false, code: expected },
      String(code),
    );
    assert.deepEqual(
      await ipc.handle["jai:cookies-import"](cookieEvent, "chrome", "Default", true),
      {
        ok: false,
        code: expected,
      },
    );
  }
  // And an answer that is not an object at all.
  const { ipc } = setup({
    cookies: {
      sources: async () => null,
      scan: async () => "SENTINEL",
      import: async () => undefined,
      cancel() {},
    },
  });
  for (const [channel, extra] of [
    ["jai:cookies-sources", []],
    ["jai:cookies-scan", ["chrome", "Default"]],
    ["jai:cookies-import", ["chrome", "Default", true]],
  ])
    assert.deepEqual(await ipc.handle[channel](cookieEvent, ...extra), {
      ok: false,
      code: "failed",
    });
});

test("progress is a phase, or a site with its place, and nothing else", () => {
  assert.deepEqual(cookieProgressForWindow({ phase: "keychain" }), { phase: "keychain" });
  assert.deepEqual(
    cookieProgressForWindow({ phase: "site", site: "a.com", index: 2, total: 9, name: "SENTINEL" }),
    { phase: "site", site: "a.com", index: 2, total: 9 },
  );
  assert.deepEqual(cookieProgressForWindow({ phase: "site", site: 5, index: -3, total: "x" }), {
    phase: "site",
    site: "",
    index: 0,
    total: 0,
  });
  for (const bad of [null, undefined, "keychain", 5, {}, { phase: "other" }, []])
    assert.equal(cookieProgressForWindow(bad), null);
});

/* ---------- Menu bar ---------- */

const flat = (items) =>
  items.flatMap((item) => [item, ...(item.submenu ? flat(item.submenu) : [])]);
test("the menu bar has the standard menus, and the Browser's commands with their keys", () => {
  const sent = [];
  const items = flat(
    buildMenuTemplate({
      send: (command) => sent.push(command),
      state: {
        paneVisible: true,
        canGoBack: true,
        canGoForward: true,
        loading: true,
      },
    }),
  );
  const roles = items.map((item) => item.role).filter(Boolean);
  for (const role of ["appMenu", "fileMenu", "editMenu", "windowMenu", "togglefullscreen"])
    assert.ok(roles.includes(role), role);
  // The default ⌘R reload of the app's own page is gone.
  assert.equal(
    roles.some((role) => /^(reload|forceReload)$/i.test(role)),
    false,
  );
  const by = (id) => items.find((item) => item.id === `browser-${id}`);
  assert.deepEqual(
    ["back", "forward", "reload", "stop", "location"].map((id) => by(id).accelerator),
    ["CmdOrCtrl+[", "CmdOrCtrl+]", "CmdOrCtrl+R", "CmdOrCtrl+.", "CmdOrCtrl+L"],
  );
  assert.equal(by("widen"), undefined);
  by("back").click();
  by("location").click();
  assert.deepEqual(sent, ["back", "location"]);
});

test("the Browser's commands are off when the pane is not showing, or there is nothing to go to", () => {
  const enabled = (state) =>
    Object.fromEntries(
      flat(buildMenuTemplate({ send() {}, state }))
        .filter((item) => item.id && !item.id.startsWith("browser-device:"))
        .map((item) => [item.id, item.enabled]),
    );
  assert.deepEqual(
    enabled({
      paneVisible: false,
      canGoBack: true,
      canGoForward: true,
      loading: true,
    }),
    {
      "browser-reload": false,
      "browser-stop": false,
      "browser-back": false,
      "browser-forward": false,
      "browser-location": true,
      "browser-new-tab": true,
      "browser-toggle-browser": true,
      "browser-toggle-files": true,
      "browser-toggle-terminal": true,
      "browser-notifications": true,
    },
  );
  assert.deepEqual(
    enabled({
      paneVisible: true,
      canGoBack: false,
      canGoForward: true,
      loading: false,
    }),
    {
      "browser-reload": true,
      "browser-stop": false,
      "browser-back": false,
      "browser-forward": true,
      "browser-location": true,
      "browser-new-tab": true,
      "browser-toggle-browser": true,
      "browser-toggle-files": true,
      "browser-toggle-terminal": true,
      "browser-notifications": true,
    },
  );
});

/* ---------- Which tab: its chat and its id ---------- */

test("the tab's id names the tab a call is about, and reaches the manager after its chat; no tab is null for an address and the menu, and all of the chat's for a close", async () => {
  const { ipc, calls } = setup();
  const send = async (channel, ...args) => ipc.handle[channel](trustedEvent, ...args);
  await send("jai:browser-go", "chat-1", "example.com", "t12");
  await send("jai:browser-nav", "chat-1", "reload", "t12");
  await send("jai:browser-close", "chat-1", "t12");
  await send("jai:browser-still", "chat-1", "t12");
  await send("jai:browser-menu", "chat-1", { x: 1, y: 2 }, "t12");
  assert.deepEqual(
    calls.map((call) => [call[0], call[1], call.at(-1)]),
    [
      ["go", "chat-1", "t12"],
      ["reload", "chat-1", "t12"],
      ["close", "chat-1", "t12"],
      ["still", "chat-1", "t12"],
      ["address", "chat-1", "t12"],
    ],
  );
  calls.length = 0;
  await send("jai:browser-go", "chat-1", "example.com", null);
  await send("jai:browser-close", "chat-1");
  await send("jai:browser-menu", "chat-1", { x: 1, y: 2 }, null);
  assert.deepEqual(calls, [
    ["go", "chat-1", "example.com", null],
    ["close", "chat-1", undefined],
    ["address", "chat-1", null],
  ]);
});

const BAD_TABS = [
  "robot",
  "",
  "T1",
  " t1",
  "t",
  "t-1",
  "t1 ",
  "t1234567890",
  5,
  true,
  {},
  ["t1"],
  "constructor",
];

test("a tab id that is not one is refused by every call that takes one, and nothing reaches the manager", async () => {
  const { ipc, calls } = setup();
  const takes = {
    "jai:browser-go": [(tab) => ["c", "example.com", tab], [undefined]],
    "jai:browser-nav": [(tab) => ["c", "reload", tab], [undefined, null]],
    "jai:browser-close": [(tab) => ["c", tab], [null]],
    "jai:browser-still": [(tab) => ["c", tab], [undefined, null]],
    "jai:browser-menu": [(tab) => ["c", { x: 1, y: 2 }, tab], [undefined]],
    "jai:browser-dialog": [(tab) => ["c", tab, "d1", true, false], [undefined, null]],
    "jai:browser-dialog-quiet": [(tab) => ["c", tab, "d1"], [undefined, null]],
  };
  for (const [channel, [args, none]] of Object.entries(takes))
    for (const tab of [...BAD_TABS, ...none])
      await assert.rejects(
        async () => ipc.handle[channel](trustedEvent, ...args(tab)),
        /Invalid tab/,
        `${channel} with ${JSON.stringify(tab)}`,
      );
  assert.deepEqual(calls, []);
});

test("every tab is listed by a call that checks the sender, and the list is the manager's; so are the icons", async () => {
  const listed = [{ chatId: "chat-1", tabId: "t1" }];
  const icons = [{ chatId: "chat-1", tabId: "t1", pixels: new Uint8Array(4096) }];
  const ipc = createBrowserIpc({
    manager: { tabs: () => listed, icons: () => icons },
    mainContents: () => main,
    browsers: async () => [],
    openLinkWith: async () => true,
    writeClipboard() {},
    popupMenu: async () => null,
  });
  assert.deepEqual(await ipc.handle["jai:browser-tabs"](trustedEvent), listed);
  assert.deepEqual(await ipc.handle["jai:browser-icons"](trustedEvent), icons);
  for (const channel of ["jai:browser-tabs", "jai:browser-icons"])
    await assert.rejects(
      async () => ipc.handle[channel]({ sender: {}, senderFrame: mainFrame }),
      /Not allowed/,
    );
});

test("the viewport message carries the tab it shows; one that is not a tab's id is dropped", () => {
  const { ipc, calls } = setup();
  const rect = { x: 1, y: 2, width: 3, height: 4 };
  const send = (payload) => ipc.on["jai:browser-viewport"](trustedEvent, payload);
  send({ chatId: "c", tabId: "t1", rect, visible: true, still: false });
  send({ chatId: "c", tabId: null, rect, visible: true, still: false });
  send({ chatId: "c", rect, visible: true, still: false });
  for (const tabId of BAD_TABS) send({ chatId: "c", tabId, rect, visible: true, still: false });
  assert.deepEqual(
    calls.map((call) => call[1].tabId),
    ["t1", null, undefined],
  );
});

/* ---------- A page's dialog ---------- */

test("the person's answer to a page dialog reaches the manager with checked arguments, and the manager's word comes back", async () => {
  const { ipc, calls } = setup();
  const answer = (...args) => ipc.handle["jai:browser-dialog"](trustedEvent, ...args);
  assert.deepEqual(await answer("chat-1", "t1", "d12", true, false), { ok: true });
  await answer("chat-1", "t2", "d13", false, true);
  assert.deepEqual(calls, [
    ["answerDialog", "chat-1", "t1", "d12", true, false],
    ["answerDialog", "chat-1", "t2", "d13", false, true],
  ]);
  await answer("chat-1", "t1", "x".repeat(64), true, false);
  assert.equal(calls.length, 3);
});

test("a dialog answer that is not what it should be is refused, and nothing reaches the manager", async () => {
  const { ipc, calls } = setup();
  const answer = (...args) => ipc.handle["jai:browser-dialog"](trustedEvent, ...args);
  for (const chat of [undefined, null, 5, "", "x".repeat(300), {}])
    await assert.rejects(async () => answer(chat, "t1", "d1", true, false), /Invalid chat/);
  for (const id of [undefined, null, 5, "", "x".repeat(65), {}, ["d1"]])
    await assert.rejects(async () => answer("c", "t1", id, true, false), /Invalid dialog/);
  for (const accept of [undefined, null, "true", 1, 0, {}])
    await assert.rejects(async () => answer("c", "t1", "d1", accept, false), /Invalid answer/);
  for (const stop of [undefined, null, "false", 1, 0, {}])
    await assert.rejects(async () => answer("c", "t1", "d1", true, stop), /Invalid answer/);
  assert.deepEqual(calls, []);
});

test("the pane's own quiet answer to a page dialog is its own channel: it reaches the manager with a checked chat and id, and no answer in it", async () => {
  const { ipc, calls } = setup();
  const quiet = (...args) => ipc.handle["jai:browser-dialog-quiet"](trustedEvent, ...args);
  assert.deepEqual(await quiet("chat-1", "t1", "d12"), { ok: true });
  await quiet("chat-1", "t1", "x".repeat(64));
  // Whatever else is sent, an `accept` or `stopMore` is not read: the call has none (it is not the person's answer).
  await quiet("chat-1", "t1", "d13", true, true);
  assert.deepEqual(calls, [
    ["answerDialogQuietly", "chat-1", "t1", "d12"],
    ["answerDialogQuietly", "chat-1", "t1", "x".repeat(64)],
    ["answerDialogQuietly", "chat-1", "t1", "d13"],
  ]);
  for (const chat of [undefined, null, 5, "", "x".repeat(300), {}])
    await assert.rejects(async () => quiet(chat, "t1", "d1"), /Invalid chat/);
  for (const id of [undefined, null, 5, "", "x".repeat(65), {}, ["d1"]])
    await assert.rejects(async () => quiet("c", "t1", id), /Invalid dialog/);
  assert.equal(calls.length, 3, "nothing that was refused reached the manager");
});

test("the viewport message carries what covers the page: one of four words, none when it is missing, and a message with any other is dropped", () => {
  const { ipc, calls } = setup();
  const rect = { x: 1, y: 2, width: 3, height: 4 };
  const send = (extra) =>
    ipc.on["jai:browser-viewport"](trustedEvent, {
      chatId: "c",
      rect,
      visible: true,
      still: false,
      ...extra,
    });
  for (const cover of ["none", "page-dialog", "floating", "modal"]) send({ cover });
  send({});
  for (const cover of ["alert", "", null, 5, true, {}, "MODAL", "constructor"]) send({ cover });
  assert.deepEqual(
    calls.map((call) => call[1].cover),
    ["none", "page-dialog", "floating", "modal", undefined],
  );
});

/* ---------- The address list ---------- */

const row = (extra = {}) => ({
  url: "https://ferries.example/fares",
  title: "Ferry fares",
  where: "ferries.example/fares",
  titleRanges: [[0, 5]],
  whereRanges: [[0, 3]],
  ...extra,
});

test("a query reaches the address list as the text it is, capped at 256 characters, and anything else is refused", async () => {
  const { ipc, calls } = setup({
    history: {
      search: async (query) => (calls.push(["history.search", query]), [row()]),
      remove: async () => true,
    },
  });
  const search = (...args) => ipc.handle["jai:history-search"](trustedEvent, ...args);
  assert.deepEqual(await search("fer"), [row()]);
  assert.deepEqual(await search("x".repeat(256)), [row()]);
  for (const bad of ["x".repeat(257), 42, null, undefined, {}, ["fer"], true])
    await assert.rejects(async () => search(bad), /Invalid query/, String(bad));
  assert.deepEqual(
    calls.map((call) => call[1].length),
    [3, 256],
    "only the two that were fine reached it",
  );
});

test("the rows of the address list reach the window as the list made them, which are its own and are not rebuilt here", async () => {
  const rows = [
    row(),
    row({ url: "https://ferrymap.example/routes", title: "", where: "ferrymap.example/routes" }),
  ];
  const { ipc } = setup({ history: { search: async () => rows, remove: async () => true } });
  assert.deepEqual(await ipc.handle["jai:history-search"](trustedEvent, "fer"), rows);
  // Nothing is asked of a list that is not one that answers with rows: whatever it throws stays here.
  const odd = setup({ history: { search: async () => null, remove: async () => true } });
  assert.deepEqual(await odd.ipc.handle["jai:history-search"](trustedEvent, "fer"), []);
});

test("an address is forgotten by the address, which must be text up to the longest the Browser takes", async () => {
  const { ipc, calls } = setup();
  const remove = (...args) => ipc.handle["jai:history-remove"](trustedEvent, ...args);
  assert.equal(await remove("https://a.example/"), true);
  assert.equal(await remove("a".repeat(2048)), true);
  for (const bad of ["", "a".repeat(2049), 42, null, undefined, {}, ["https://a.example/"]])
    await assert.rejects(async () => remove(bad), /Invalid address/, String(bad));
  assert.deepEqual(calls.filter((call) => call[0] === "history.remove").length, 2);
});

test("a list that fails, or that is not there, is an empty answer and a false one, and its message never reaches the window", async () => {
  const failing = setup({
    history: {
      search: async () => {
        throw new Error("SENTINEL_MESSAGE");
      },
      remove: async () => {
        throw new Error("SENTINEL_MESSAGE");
      },
    },
  });
  assert.deepEqual(await failing.ipc.handle["jai:history-search"](trustedEvent, "fer"), []);
  assert.equal(
    await failing.ipc.handle["jai:history-remove"](trustedEvent, "https://a.example/"),
    false,
  );
  const none = setup({ noHistory: true });
  assert.deepEqual(await none.ipc.handle["jai:history-search"](trustedEvent, "fer"), []);
  assert.equal(
    await none.ipc.handle["jai:history-remove"](trustedEvent, "https://a.example/"),
    false,
  );
});

test("the address list has no channel but these two, and none that an agent's tool is given", () => {
  const { ipc } = setup();
  assert.deepEqual(
    Object.keys(ipc.handle)
      .filter((channel) => /history/.test(channel))
      .sort(),
    ["jai:history-remove", "jai:history-search"],
  );
  assert.deepEqual(
    Object.keys(ipc.on).filter((channel) => /history/.test(channel)),
    [],
  );
});

test("pointing: a boolean to turn it on or off, and only the four keys of pointing", async () => {
  const { ipc, calls } = setup();
  const sender = { sender: main, senderFrame: mainFrame };
  await ipc.handle["jai:browser-point"](sender, "chat-1", "t1", true);
  await ipc.handle["jai:browser-point-key"](sender, "chat-1", "t1", "escape");
  assert.deepEqual(
    calls.filter(([name]) => name === "point" || name === "pointKey"),
    [
      ["point", "chat-1", "t1", true],
      ["pointKey", "chat-1", "t1", "escape"],
    ],
  );
  assert.throws(
    () => ipc.handle["jai:browser-point"](sender, "chat-1", "t1", "yes"),
    /Invalid pointing/,
  );
  assert.throws(
    () => ipc.handle["jai:browser-point-key"](sender, "chat-1", "t1", "Tab"),
    /Invalid key/,
  );
  assert.throws(
    () => ipc.handle["jai:browser-point"](sender, "chat-1", "../x", true),
    /Invalid tab/,
  );
});
