import test, { mock } from "node:test";
import assert from "node:assert/strict";
import {
  allowNavigation,
  classifyLoadError,
  isLoopbackHost,
  acceptsInvalidCertificate,
  isWebUrl,
  MAX_VIEWS,
  normalizeAddress,
  securityOf,
  STILL_CAPTURE_LIMIT_MS,
  STILL_REFRESH_MS,
  validRect,
  viewMemoryLimit,
  viewWebPreferences,
} from "../src/browser.ts";
import { createViewHost } from "../src/browser-host.ts";
import { FakeContents, FakeView, setup } from "./fixtures/fake-views.mjs";
import {
  FakeItem,
  MARK,
  fakeFiles,
  finish,
  startDownload,
  tick,
} from "./fixtures/fake-downloads.mjs";
import { agentSetup } from "./fixtures/fake-drivers.mjs";

/* ---------- Addresses ---------- */

test("a bare host gets https, and a page on this Mac gets http", () => {
  assert.deepEqual(normalizeAddress("example.com"), { ok: true, url: "https://example.com/" });
  assert.deepEqual(normalizeAddress("  www.example.com/a b".replace(" b", "")), {
    ok: true,
    url: "https://www.example.com/a",
  });
  assert.deepEqual(normalizeAddress("localhost:3000/app"), {
    ok: true,
    url: "http://localhost:3000/app",
  });
  assert.deepEqual(normalizeAddress("127.0.0.1:8080"), { ok: true, url: "http://127.0.0.1:8080/" });
  assert.deepEqual(normalizeAddress("[::1]:5173"), { ok: true, url: "http://[::1]:5173/" });
  assert.deepEqual(normalizeAddress("myapp.localhost"), {
    ok: true,
    url: "http://myapp.localhost/",
  });
  assert.deepEqual(normalizeAddress("example.com:8443/x?y=1#z"), {
    ok: true,
    url: "https://example.com:8443/x?y=1#z",
  });
});

test("explicit http and https addresses are kept as typed", () => {
  assert.deepEqual(normalizeAddress("http://example.com"), {
    ok: true,
    url: "http://example.com/",
  });
  assert.deepEqual(normalizeAddress("HTTPS://Example.com/Path"), {
    ok: true,
    url: "https://example.com/Path",
  });
});

test("international host names become their ASCII form", () => {
  assert.deepEqual(normalizeAddress("bücher.example"), {
    ok: true,
    url: "https://xn--bcher-kva.example/",
  });
});

test("there is no search: words, questions and spaces are refused", () => {
  for (const text of ["weather in istanbul", "hello", "what is 1+1?", "a b.com", "intranet"])
    assert.deepEqual(normalizeAddress(text), { ok: false, kind: "invalid" }, text);
  assert.deepEqual(normalizeAddress("   "), { ok: false, kind: "empty" });
  assert.deepEqual(normalizeAddress(""), { ok: false, kind: "empty" });
});

test("other schemes are refused by name", () => {
  const cases = {
    "file:///etc/passwd": "file:",
    "javascript:alert(1)": "javascript:",
    "data:text/html,hi": "data:",
    "about:blank": "about:",
    "mailto:a@b.co": "mailto:",
    "zoommtg://x": "zoommtg:",
    "ftp://example.com": "ftp:",
    "view-source:https://example.com": "view-source:",
    "chrome://settings": "chrome:",
    "JAVASCRIPT:alert(1)": "javascript:",
  };
  for (const [text, scheme] of Object.entries(cases))
    assert.deepEqual(normalizeAddress(text), { ok: false, kind: "blocked", scheme }, text);
});

test("phrases with a colon are not schemes: they get the hint, not the Blocked page", () => {
  for (const text of [
    "note: hi",
    "a.com:/x",
    "Re: the ferry",
    "ratio 3:1",
    "http: //x",
    "meeting at 10:30 today",
    "foo.bar:baz",
  ])
    assert.deepEqual(normalizeAddress(text), { ok: false, kind: "invalid" }, text);
  // Real schemes stay refused by name, and the dangerous ones even with spaces in them.
  for (const [text, scheme] of Object.entries({
    "javascript:alert(1)": "javascript:",
    "javascript:void 0": "javascript:",
    "data:text/html,a b": "data:",
    "file:///a b": "file:",
    "view-source:https://a.example": "view-source:",
    "mailto:a@b.co": "mailto:",
    "tel:+90555": "tel:",
    "zoommtg://join": "zoommtg:",
    "x-apple.systempreferences:": undefined,
  })) {
    const result = normalizeAddress(text);
    if (scheme) assert.deepEqual(result, { ok: false, kind: "blocked", scheme }, text);
    else assert.equal(result.ok, false, text);
  }
  // A host and a port are still an address.
  assert.deepEqual(normalizeAddress("example.com:8080/a"), {
    ok: true,
    url: "https://example.com:8080/a",
  });
  assert.deepEqual(normalizeAddress("localhost:3000"), { ok: true, url: "http://localhost:3000/" });
});

test("credentials in an address, control characters and huge text are refused", () => {
  assert.equal(normalizeAddress("https://user:pw@example.com").ok, false);
  assert.equal(normalizeAddress("https://example.com/\u0000").ok, false);
  assert.equal(normalizeAddress("a".repeat(3000) + ".com").ok, false);
  assert.equal(normalizeAddress("http:example.com").ok, false);
  for (const value of [null, undefined, 5, {}, []]) assert.equal(normalizeAddress(value).ok, false);
});

test("loopback pages are not Not Secure over http; other http is", () => {
  assert.equal(isLoopbackHost("localhost"), true);
  assert.equal(isLoopbackHost("127.9.9.9"), true);
  assert.equal(isLoopbackHost("[::1]"), true);
  assert.equal(isLoopbackHost("localhost.evil.com"), false);
  assert.equal(isLoopbackHost("127.0.0.1.evil.com"), false);
  assert.equal(securityOf("http://localhost:3000/"), "secure");
  assert.equal(securityOf("https://example.com/"), "secure");
  assert.equal(securityOf("http://example.com/"), "insecure");
});

test("navigation: main frames are web only; frames may use the inert schemes pages build with", () => {
  assert.equal(isWebUrl("https://a.example/"), true);
  assert.equal(isWebUrl("file:///a"), false);
  assert.equal(isWebUrl("not a url"), false);
  for (const url of [
    "file:///etc/passwd",
    "javascript:1",
    "data:text/html,x",
    "blob:https://a/1",
    "about:blank",
    "mailto:a@b.co",
    "zoommtg://x",
  ])
    assert.equal(allowNavigation(url, true), false, url);
  for (const url of [
    "about:blank",
    "about:srcdoc",
    "blob:https://a/1",
    "data:text/html,x",
    "https://a.example/",
  ])
    assert.equal(allowNavigation(url, false), true, url);
  for (const url of ["file:///etc/passwd", "javascript:1", "mailto:a@b.co"])
    assert.equal(allowNavigation(url, false), false, url);
});

test("Chromium's PDF viewer may load into a frame, and nothing else of an extension, and never a main frame", () => {
  const viewer =
    "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html?src=https%3A%2F%2Fa.example%2Fx.pdf";
  assert.equal(allowNavigation(viewer, false), true);
  assert.equal(
    allowNavigation("chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/", false),
    true,
  );
  assert.equal(allowNavigation(viewer, true), false);
  for (const other of [
    "chrome-extension://abcdefghijklmnopabcdefghijklmnop/index.html",
    "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjaiXX/index.html",
    "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai.evil.example/",
    "chrome://pdf-viewer/",
    "chrome-untrusted://x/",
  ])
    assert.equal(allowNavigation(other, false), false, other);
});

test("load errors: cancelled is ignored, offline, certificate and the rest", () => {
  assert.equal(classifyLoadError(-3), "ignore");
  assert.equal(classifyLoadError(-106), "offline");
  for (const code of [-200, -201, -202, -207, -299])
    assert.equal(classifyLoadError(code), "certificate");
  for (const code of [-105, -102, -324, -300, -118])
    assert.equal(classifyLoadError(code), "failed");
});

test("the web views have no preload, no node, a sandbox and context isolation", () => {
  const prefs = viewWebPreferences("persist:jai-browser", "user");
  assert.equal(prefs.partition, "persist:jai-browser");
  assert.equal("preload" in prefs, false);
  assert.equal(prefs.sandbox, true);
  assert.equal(prefs.contextIsolation, true);
  assert.equal(prefs.nodeIntegration, false);
  assert.equal(prefs.nodeIntegrationInSubFrames, false);
  assert.equal(prefs.webviewTag, false);
  assert.equal(prefs.webSecurity, true);
});

test("no view shows a native dialog: every view's listener is taken over by the host, and a quiet one has disableDialogs", () => {
  const view = viewWebPreferences("persist:jai-browser");
  const quiet = viewWebPreferences("persist:jai-browser", true);
  assert.equal(
    view.disableDialogs,
    false,
    "Electron's listener is what holds the page; the host replaces it",
  );
  assert.equal(
    quiet.disableDialogs,
    true,
    "the view made again when the listener could not be taken over",
  );
  // Everything else is the same.
  const { disableDialogs: _p, ...rest } = view;
  const { disableDialogs: _q, ...quietRest } = quiet;
  assert.deepEqual(quietRest, rest);
});

test("a rectangle from the page is checked before it reaches a native view", () => {
  assert.deepEqual(validRect({ x: 1, y: 2, width: 3, height: 4 }), {
    x: 1,
    y: 2,
    width: 3,
    height: 4,
  });
  for (const bad of [
    null,
    undefined,
    1,
    "x",
    {},
    { x: NaN, y: 0, width: 1, height: 1 },
    { x: 0, y: 0, width: -1, height: 1 },
    { x: 0, y: 0, width: 1, height: Infinity },
    { x: 1e9, y: 0, width: 1, height: 1 },
    { x: "1", y: 0, width: 1, height: 1 },
  ])
    assert.equal(validRect(bad), null);
});

/* ---------- The manager, with fake views ---------- */

const notices = (events) => events.filter((event) => event.type === "notice");
const last = (events) => events.filter((event) => event.type === "state").at(-1)?.tab;

test("a link opens a view in the persistent partition and says what it shows", async () => {
  const { manager, views, sessions, events } = setup();
  assert.deepEqual(manager.openUrl("chat-1", "https://example.com/a"), { ok: true });
  assert.equal(views.length, 1);
  assert.equal(views[0].partition, "persist:jai-browser");
  assert.deepEqual(views[0].webContents.loads, ["https://example.com/a"]);
  assert.equal(views[0].background, "#ecebe9");
  assert.equal(last(events).page, "page");
  assert.equal(last(events).security, "secure");
  // Pages see Electron's own user agent, unchanged.
  assert.equal(
    sessions.get("persist:jai-browser").ua,
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) jai-desktop/0.1.0 Chrome/156.0.8078.109 Electron/45.5.0 Safari/537.36",
  );
});

test("only web links open, as given", () => {
  const { manager, views } = setup();
  for (const url of [
    "file:///etc/passwd",
    "javascript:alert(1)",
    "mailto:a@b.co",
    "data:text/html,x",
    "example.com",
    5,
    null,
    "https://a b",
  ])
    assert.equal(manager.openUrl("c", url).ok, false, String(url));
  assert.equal(views.length, 0);
});

test("one persistent partition, and every grant refused but writing to the clipboard", () => {
  const { sessions, manager } = setup();
  const session = sessions.get("persist:jai-browser");
  assert.deepEqual([...sessions.keys()], ["persist:jai-browser"]);
  let granted = "unset";
  session.handlers.request({}, "geolocation", (value) => {
    granted = value;
  });
  assert.equal(granted, false);
  assert.equal(session.handlers.check(), false);
  assert.equal(session.handlers.check({}, "geolocation"), false);
  // A Copy button on a page writes to the clipboard, with no notice; reading it stays refused.
  let copy = "unset";
  session.handlers.request({}, "clipboard-sanitized-write", (value) => {
    copy = value;
  });
  assert.equal(copy, true);
  assert.equal(session.handlers.check({}, "clipboard-sanitized-write"), true);
  let read = "unset";
  session.handlers.request({}, "clipboard-read", (value) => {
    read = value;
  });
  assert.equal(read, false);
  assert.equal(session.handlers.check({}, "clipboard-read"), false);
  assert.equal(session.handlers.device(), false);
  let streams;
  session.handlers.display({}, (value) => {
    streams = value;
  });
  assert.deepEqual(streams, {});
  assert.equal(manager.liveViews(), 0);
});

test("a refused permission is said in the pane", () => {
  const { manager, views, sessions, events } = setup();
  manager.openUrl("c", "https://example.com/");
  sessions
    .get("persist:jai-browser")
    .handlers.request(views[0].webContents, "notifications", () => {});
  assert.equal(notices(events).at(-1).kind, "permission");
  assert.match(notices(events).at(-1).text, /notifications/);
});

/* ---------- Downloads: saved to Downloads, without asking ---------- */

/** What the pane was told, and only the notices (a download says nothing until it ends). */
const said = (events) => notices(events).map((event) => [event.owner, event.kind, event.text]);

test("a download is saved to Downloads without asking, and the person is told when it is done", async () => {
  const { manager, views, sessions, events } = setup();
  const session = sessions.get("persist:jai-browser");
  manager.openUrl("c", "https://example.com/");
  const item = new FakeItem("setup.dmg");
  const event = startDownload(session, item, views[0].webContents);
  // Not stopped, not cancelled, nowhere else to go: it has its path in the same tick (else Electron would ask), and nothing is said yet.
  assert.equal(event.prevented, false);
  assert.equal(item.cancelled, false);
  assert.equal(item.savePath, "/Users/test/Downloads/setup.dmg");
  assert.deepEqual(said(events), []);
  await finish(item);
  assert.deepEqual(said(events), [["user", "saved", "Saved “setup.dmg” to Downloads."]]);
  assert.equal(notices(events).at(-1).chatId, "c");
});

test("a download whose name is taken is saved as name (1), and two at the same moment never share one", async () => {
  const { manager, views, sessions, events, files } = setup();
  const session = sessions.get("persist:jai-browser");
  manager.openUrl("c", "https://example.com/");
  files.there.add("/Users/test/Downloads/a.pdf");
  const [one, two, three] = ["a.pdf", "b.pdf", "b.pdf"].map((name) => new FakeItem(name));
  for (const item of [one, two, three]) startDownload(session, item, views[0].webContents);
  assert.deepEqual(
    [one, two, three].map((item) => item.savePath),
    [
      "/Users/test/Downloads/a (1).pdf",
      "/Users/test/Downloads/b.pdf",
      "/Users/test/Downloads/b (1).pdf",
    ],
  );
  await finish(two);
  await finish(three);
  assert.deepEqual(
    said(events).map(([, , text]) => text),
    ["Saved “b.pdf” to Downloads.", "Saved “b (1).pdf” to Downloads."],
  );
});

test("the page's path is never followed: the file is a plain name in Downloads", async () => {
  const { manager, views, sessions, events } = setup();
  const session = sessions.get("persist:jai-browser");
  manager.openUrl("c", "https://example.com/");
  const item = new FakeItem("../../.ssh/authorized_keys");
  startDownload(session, item, views[0].webContents);
  assert.equal(item.savePath, "/Users/test/Downloads/authorized_keys");
  await finish(item);
  assert.equal(notices(events).at(-1).text, "Saved “authorized_keys” to Downloads.");
});

test("a transfer that breaks half way ends the download at once: said to have failed, cancelled, and its name held until Electron says it is over", () => {
  const { manager, views, sessions, events } = setup();
  const session = sessions.get("persist:jai-browser");
  manager.openUrl("c", "https://example.com/");
  const item = new FakeItem("big.zip");
  startDownload(session, item, views[0].webContents);
  item.update("progressing");
  assert.deepEqual(said(events), []);
  // Electron says a transfer that could be resumed is `interrupted` in its progress, and never says `done` for it unless it is cancelled.
  item.update("interrupted");
  assert.equal(item.cancelled, true);
  assert.deepEqual(said(events), [["user", "download", "“big.zip” couldn’t be downloaded."]]);
  const meanwhile = new FakeItem("big.zip");
  startDownload(session, meanwhile, views[0].webContents);
  assert.equal(
    meanwhile.savePath,
    "/Users/test/Downloads/big (1).zip",
    "its half of a file may still be there",
  );
  // The cancel is over: nothing more is said, and the name is free.
  item.end("cancelled");
  item.update("interrupted");
  assert.equal(said(events).length, 1);
  const after = new FakeItem("big.zip");
  startDownload(session, after, views[0].webContents);
  assert.equal(after.savePath, "/Users/test/Downloads/big.zip");
});

test("a download that is interrupted says so and frees its name; a cancelled one says nothing", () => {
  const { manager, views, sessions, events } = setup();
  const session = sessions.get("persist:jai-browser");
  manager.openUrl("c", "https://example.com/");
  const broken = new FakeItem("big.zip");
  startDownload(session, broken, views[0].webContents);
  broken.end("interrupted");
  assert.deepEqual(said(events), [["user", "download", "“big.zip” couldn’t be downloaded."]]);
  // Nothing was left under the name: the next download of it has it.
  const again = new FakeItem("big.zip");
  startDownload(session, again, views[0].webContents);
  assert.equal(again.savePath, "/Users/test/Downloads/big.zip");
  again.end("cancelled");
  assert.equal(said(events).length, 1, "a cancelled download is nothing to tell");
  const third = new FakeItem("big.zip");
  startDownload(session, third, views[0].webContents);
  assert.equal(third.savePath, "/Users/test/Downloads/big.zip", "and its name is free too");
});

test("a download that cannot be given a path is cancelled, said to have failed, and holds no name", () => {
  const { manager, views, sessions, events } = setup();
  const session = sessions.get("persist:jai-browser");
  manager.openUrl("c", "https://example.com/");
  // Electron is not told a path: it must not be left to open its own Save panel.
  const gone = new FakeItem("x.bin");
  gone.failToSave = true;
  const event = startDownload(session, gone, views[0].webContents);
  assert.equal(event.prevented && gone.cancelled, true);
  assert.deepEqual(said(events), [["user", "download", "“x.bin” couldn’t be downloaded."]]);
  const next = new FakeItem("x.bin");
  startDownload(session, next, views[0].webContents);
  assert.equal(next.savePath, "/Users/test/Downloads/x.bin");
  // An item that cannot even say its name is gone: cancelled the same way, and the failure is said with the name no file has.
  const nameless = new FakeItem(new Error("Object has been destroyed"));
  const second = startDownload(session, nameless, views[0].webContents);
  assert.equal(second.prevented && nameless.cancelled, true);
  assert.equal(nameless.savePath, null);
  assert.equal(notices(events).at(-1).text, "“download” couldn’t be downloaded.");
});

test("with no Downloads folder given, every download is cancelled and said to have failed", () => {
  const { manager, views, sessions, events } = setup({ downloads: undefined });
  const session = sessions.get("persist:jai-browser");
  manager.openUrl("c", "https://example.com/");
  const item = new FakeItem("a.pdf");
  const event = startDownload(session, item, views[0].webContents);
  assert.equal(event.prevented && item.cancelled, true);
  assert.equal(item.savePath, null);
  assert.deepEqual(said(events), [["user", "download", "“a.pdf” couldn’t be downloaded."]]);
});

test("a download from a page that is not one of the tabs is saved too, with nobody to tell", async () => {
  const { sessions, events } = setup();
  const item = new FakeItem("stray.bin");
  startDownload(sessions.get("persist:jai-browser"), item, { stray: true });
  assert.equal(item.savePath, "/Users/test/Downloads/stray.bin");
  await finish(item);
  assert.deepEqual(said(events), []);
});

test("a download that ends after its page, its tab or the app is gone is no trouble and says nothing", async () => {
  const { manager, views, sessions, events } = setup();
  const session = sessions.get("persist:jai-browser");
  manager.openUrl("a", "https://example.com/");
  manager.openUrl("b", "https://example.com/");
  manager.openUrl("c", "https://example.com/");
  const [a, b, c] = ["a.bin", "b.bin", "c.bin"].map((name) => new FakeItem(name));
  startDownload(session, a, views[0].webContents);
  startDownload(session, b, views[1].webContents);
  startDownload(session, c, views[2].webContents);
  // The page is gone (its contents are destroyed): the item is never asked about it. The tab closed: nothing is said to a tab that is not there.
  views[0].webContents.destroyed = true;
  manager.close("b");
  const before = said(events).length;
  await finish(a);
  b.end("interrupted");
  assert.equal(
    said(events).length,
    before + 1,
    "only the tab that is still there hears of its file",
  );
  assert.equal(notices(events).at(-1).chatId, "a");
  // The app quits with one running: Chromium ends it, and the manager is gone.
  manager.dispose();
  const after = events.length;
  assert.doesNotThrow(() => c.end("cancelled"));
  assert.doesNotThrow(() => startDownload(session, new FakeItem("late.bin"), views[2].webContents));
  assert.equal(events.length, after, "nothing is said after the manager is disposed");
});

test("a download started once the manager is disposed is cancelled", () => {
  const { manager, views, sessions } = setup();
  const session = sessions.get("persist:jai-browser");
  manager.openUrl("c", "https://example.com/");
  manager.dispose();
  const item = new FakeItem("late.bin");
  const event = startDownload(session, item, views[0].webContents);
  assert.equal(event.prevented && item.cancelled, true);
  assert.equal(item.savePath, null);
});

test("a download that leaves the page as it was: loading ends and the address stays", () => {
  const { manager, views, sessions, events } = setup();
  const session = sessions.get("persist:jai-browser");
  manager.openUrl("c", "https://example.com/");
  views[0].webContents.commit("https://example.com/", "Example");
  // The page asks for a file: Chromium starts the download, the navigation ends without a page (ERR_ABORTED), and loading stops.
  views[0].webContents.loading = true;
  startDownload(session, new FakeItem("setup.dmg"), views[0].webContents);
  views[0].webContents.emit(
    "did-fail-load",
    {},
    -3,
    "ERR_ABORTED",
    "https://example.com/setup.dmg",
    true,
  );
  views[0].webContents.loading = false;
  views[0].webContents.emit("did-stop-loading");
  const state = manager.state("c");
  assert.deepEqual([state.url, state.page, state.loading], ["https://example.com/", "page", false]);
  assert.equal(notices(events).filter((event) => event.kind === "download").length, 0);
});

/* ---------- Downloads: the quarantine mark ---------- */

/** A promise that is settled by the test: a mark that takes as long as the test wants. */
const gate = () => {
  const held = {};
  held.promise = new Promise((resolve, reject) => Object.assign(held, { resolve, reject }));
  return held;
};

test("a download is marked before it is said to be saved, and its name is held until then", async () => {
  const { manager, views, sessions, events, files } = setup();
  const session = sessions.get("persist:jai-browser");
  manager.openUrl("c", "https://example.com/");
  const held = gate();
  files.markBehavior = () => held.promise;
  const item = new FakeItem("setup.dmg");
  startDownload(session, item, views[0].webContents);
  item.end("completed");
  await tick();
  // Whole and being marked: nothing is said, and the name is not given to another download.
  assert.deepEqual(files.marks, [["/Users/test/Downloads/setup.dmg", MARK, 5000]]);
  assert.deepEqual(said(events), []);
  const other = new FakeItem("setup.dmg");
  startDownload(session, other, views[0].webContents);
  assert.equal(other.savePath, "/Users/test/Downloads/setup (1).dmg");
  held.resolve();
  await tick();
  assert.deepEqual(said(events), [["user", "saved", "Saved “setup.dmg” to Downloads."]]);
  assert.deepEqual(files.removed, []);
  // The mark is over: the name is free again.
  const later = new FakeItem("setup.dmg");
  startDownload(session, later, views[0].webContents);
  assert.equal(later.savePath, "/Users/test/Downloads/setup.dmg");
});

test("a file that cannot be marked is removed and the download is said to have failed, not saved", async () => {
  const { manager, views, sessions, events, files } = setup();
  const session = sessions.get("persist:jai-browser");
  manager.openUrl("c", "https://example.com/");
  files.markBehavior = () => Promise.reject(new Error("xattr: Operation not permitted"));
  const item = new FakeItem("setup.dmg");
  startDownload(session, item, views[0].webContents);
  await finish(item);
  assert.deepEqual(files.removed, ["/Users/test/Downloads/setup.dmg"], "that one file");
  assert.deepEqual(said(events), [["user", "download", "“setup.dmg” couldn’t be downloaded."]]);
  assert.equal(
    notices(events).some((event) => event.kind === "saved"),
    false,
  );
  // Its name is free again once it was removed.
  const again = new FakeItem("setup.dmg");
  startDownload(session, again, views[0].webContents);
  assert.equal(again.savePath, "/Users/test/Downloads/setup.dmg");
});

test("a file with no mark is removed after its second try, and a removal that does not end does not hold the download", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { manager, views, sessions, events, files } = setup();
  const session = sessions.get("persist:jai-browser");
  manager.openUrl("c", "https://example.com/");
  files.markBehavior = () => Promise.reject(new Error("xattr: Operation not permitted"));
  files.remove = () => new Promise(() => {});
  const item = new FakeItem("big.iso");
  startDownload(session, item, views[0].webContents);
  item.end("completed");
  await tick();
  assert.equal(files.marks.length, 2, "tried again");
  assert.deepEqual(
    said(events),
    [],
    "its name is held, and nothing is said, until the removal ends or its time is up",
  );
  t.mock.timers.tick(5000);
  await tick();
  assert.deepEqual(said(events), [["user", "download", "“big.iso” couldn’t be downloaded."]]);
  // The name is let go with it.
  const again = new FakeItem("big.iso");
  startDownload(session, again, views[0].webContents);
  assert.equal(again.savePath, "/Users/test/Downloads/big.iso");
});

test("the file is the one there when the download has ended: a placeholder that held the path before is not it, and a link is never marked", async () => {
  const run = async (start, end) => {
    const { manager, views, sessions, events, files } = setup();
    manager.openUrl("c", "https://example.com/");
    files.statBehavior = () => start;
    const item = new FakeItem("a.bin");
    startDownload(sessions.get("persist:jai-browser"), item, views[0].webContents);
    item.update("progressing");
    files.statBehavior = () => end;
    await finish(item);
    return { files, said: said(events) };
  };
  const failed = [["user", "download", "“a.bin” couldn’t be downloaded."]];
  const saved = [["user", "saved", "Saved “a.bin” to Downloads."]];
  // Chromium holds the path with an empty file and renames its own over it: another inode at the end is the download (measured).
  for (const start of [
    { dev: 1, ino: 8, regular: true },
    { dev: 1, ino: 7, regular: true },
    null,
  ]) {
    const same = await run(start, { dev: 1, ino: 7, regular: true });
    assert.deepEqual([same.files.marks.length, same.files.removed, same.said], [1, [], saved]);
  }
  for (const end of [{ dev: 1, ino: 7, regular: false }, null]) {
    const other = await run({ dev: 1, ino: 7, regular: true }, end);
    assert.deepEqual([other.files.marks, other.files.removed, other.said], [[], [], failed]);
  }
});

test("a name that begins with a dash is a file of the folder, and xattr is given the whole path", async () => {
  const { manager, views, sessions, files } = setup();
  const session = sessions.get("persist:jai-browser");
  manager.openUrl("c", "https://example.com/");
  const item = new FakeItem("-rf");
  startDownload(session, item, views[0].webContents);
  assert.equal(item.savePath, "/Users/test/Downloads/-rf");
  await finish(item);
  assert.deepEqual(files.marks, [["/Users/test/Downloads/-rf", MARK, 5000]]);
});

test("a download whose folder cannot be looked at is cancelled and said to have failed: no name is guessed free", () => {
  const { manager, views, sessions, events } = setup({
    downloads: {
      ...fakeFiles(),
      exists: () => {
        throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      },
    },
  });
  const session = sessions.get("persist:jai-browser");
  manager.openUrl("c", "https://example.com/");
  const item = new FakeItem("a.pdf");
  const event = startDownload(session, item, views[0].webContents);
  assert.equal(event.prevented && item.cancelled, true);
  assert.equal(item.savePath, null);
  assert.deepEqual(said(events), [["user", "download", "“a.pdf” couldn’t be downloaded."]]);
});

test("a tab, the manager or the app that goes while a file is being marked is no trouble, and a quit waits for nothing", async () => {
  // The tab is closed meanwhile: the file is marked all the same, and nothing is said to a tab that is not there.
  {
    const { manager, views, sessions, events, files } = setup();
    manager.openUrl("c", "https://example.com/");
    const held = gate();
    files.markBehavior = () => held.promise;
    const item = new FakeItem("a.bin");
    startDownload(sessions.get("persist:jai-browser"), item, views[0].webContents);
    item.end("completed");
    await tick();
    manager.close("c");
    held.resolve();
    await tick();
    assert.deepEqual(said(events), []);
    assert.deepEqual(files.removed, []);
  }
  // The page is gone (its contents destroyed): the item is not asked about it.
  {
    const { manager, views, sessions, events, files } = setup();
    manager.openUrl("c", "https://example.com/");
    const held = gate();
    files.markBehavior = () => held.promise;
    const item = new FakeItem("a.bin");
    startDownload(sessions.get("persist:jai-browser"), item, views[0].webContents);
    item.end("completed");
    views[0].webContents.destroyed = true;
    held.resolve();
    await tick();
    assert.equal(said(events).length, 1, "the tab is still there to say it to");
  }
  // The manager is disposed meanwhile (the app quits): dispose does not wait for the mark, nothing is said, and a file that
  // could not be marked is still removed, with no unhandled rejection.
  for (const marked of [true, false]) {
    const { manager, views, sessions, events, files } = setup();
    manager.openUrl("c", "https://example.com/");
    const held = gate();
    files.markBehavior = () => held.promise;
    const item = new FakeItem("a.bin");
    startDownload(sessions.get("persist:jai-browser"), item, views[0].webContents);
    item.end("completed");
    await tick();
    const before = events.length;
    const started = Date.now();
    manager.dispose();
    assert.ok(Date.now() - started < 100, "dispose does not wait");
    if (marked) held.resolve();
    else held.reject(new Error("xattr failed"));
    await tick();
    assert.equal(events.length, before, "nothing is said after dispose");
    assert.deepEqual(files.removed, marked ? [] : ["/Users/test/Downloads/a.bin"]);
  }
});

test("device pickers are cancelled", () => {
  const { sessions, manager } = setup();
  for (const name of ["select-hid-device", "select-serial-port", "select-usb-device"]) {
    let prevented = false,
      picked = "unset";
    sessions.get("persist:jai-browser").emit(
      name,
      {
        preventDefault() {
          prevented = true;
        },
      },
      {},
      (id) => {
        picked = id;
      },
    );
    assert.equal(prevented, true, name);
    assert.equal(picked, undefined, name);
  }
  assert.equal(manager.liveViews(), 0);
});

test("a main frame cannot go to a file, a script or an app scheme, by link or by redirect", () => {
  const { manager, views, events } = setup();
  manager.openUrl("c", "https://example.com/");
  const contents = views[0].webContents;
  for (const event of ["will-navigate", "will-redirect", "will-frame-navigate"]) {
    for (const url of [
      "file:///etc/passwd",
      "javascript:alert(1)",
      "zoommtg://join",
      "mailto:a@b.co",
      "data:text/html,x",
    ])
      assert.equal(contents.navigate(event, url, true).defaultPrevented, true, `${event} ${url}`);
    assert.equal(contents.navigate(event, "https://example.org/", true).defaultPrevented, false);
  }
  assert.equal(notices(events).at(-1).kind, "blocked");
  assert.equal(notices(events).at(-1).text, "Blocked an address that isn’t a web page.");
});

test("a PDF's viewer frame is let through by the manager, and the same address as a main frame is not", () => {
  const { manager, views, events } = setup();
  manager.openUrl("c", "https://example.com/doc.pdf");
  const contents = views[0].webContents;
  const viewer = "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html";
  assert.equal(contents.navigate("will-frame-navigate", viewer, false).defaultPrevented, false);
  assert.equal(notices(events).length, 0);
  assert.equal(contents.navigate("will-navigate", viewer, true).defaultPrevented, true);
});

test("a frame inside a page may use about:blank and blob, but not file", () => {
  const { manager, views } = setup();
  manager.openUrl("c", "https://example.com/");
  const contents = views[0].webContents;
  assert.equal(
    contents.navigate("will-frame-navigate", "about:blank", false).defaultPrevented,
    false,
  );
  assert.equal(
    contents.navigate("will-frame-navigate", "blob:https://example.com/1", false).defaultPrevented,
    false,
  );
  assert.equal(
    contents.navigate("will-frame-navigate", "file:///etc/passwd", false).defaultPrevented,
    true,
  );
});

/** The person presses in the page: what it opens within `ACTIVATION_MS` is theirs. */
const press = (contents) =>
  contents.emit(
    "before-mouse-event",
    { preventDefault() {} },
    { type: "mouseDown", x: 5, y: 5, button: "left" },
  );

test("a pop-up the person caused opens as a tab after its page, on show, and closing itself shows its page again", async () => {
  const { manager, views, events } = setup({ byId: true });
  manager.openUrl("c", "https://example.com/");
  const contents = views[0].webContents;
  // Its page is the one on show.
  manager.setViewport({
    chatId: "c",
    tabId: manager.tabs()[0].tabId,
    rect: { x: 0, y: 0, width: 800, height: 600 },
    visible: true,
    still: false,
  });
  press(contents);
  const answer = contents.openHandler({
    url: "https://accounts.example.org/login",
    disposition: "new-window",
  });
  assert.equal(answer.action, "allow");
  assert.equal(answer.outlivesOpener, true, "closing its page leaves the pop-up open");
  // Electron makes the pop-up's contents and asks for them back; the manager puts them in a view of a tab of its own.
  const made = answer.createWindow({ webContents: {} });
  assert.equal(views.length, 2);
  assert.equal(made, views[1].webContents);
  const show = events.filter((event) => event.type === "show").at(-1);
  const popup = show.tabId;
  assert.notEqual(popup, manager.tabs()[0].tabId);
  assert.equal(notices(events).at(-1).text, "example.com opened this tab.");
  assert.deepEqual(contents.loads, ["https://example.com/"], "its page stays");
  // A sign-in closes its pop-up while it is on show: the tab goes, and its page is the one on show again.
  manager.setViewport({
    chatId: "c",
    tabId: popup,
    rect: { x: 0, y: 0, width: 800, height: 600 },
    visible: true,
    still: false,
  });
  views[1].webContents.emit("close");
  assert.ok(events.some((event) => event.type === "closed" && event.tabId === popup));
  assert.equal(
    events.filter((event) => event.type === "show").at(-1).tabId,
    manager.tabs()[0].tabId,
  );
});

test("a pop-up the page opens on its own is held, and Open It opens it as a tab; a full set loads it in its page's tab", async () => {
  const { manager, views, events } = setup({ byId: true });
  manager.openUrl("c", "https://example.com/");
  const first = manager.tabs()[0].tabId;
  const contents = views[0].webContents;
  assert.deepEqual(
    contents.openHandler({ url: "https://ads.example.org/", disposition: "new-window" }),
    { action: "deny" },
  );
  await Promise.resolve();
  assert.deepEqual(contents.loads, ["https://example.com/"]);
  assert.equal(notices(events).at(-1).kind, "popup-held");
  assert.equal(notices(events).at(-1).text, "example.com tried to open a pop-up on its own.");
  manager.popup("c", first);
  const shown = events.filter((event) => event.type === "show").at(-1);
  assert.ok(shown && shown.tabId !== first);
  assert.equal(manager.state("c", shown.tabId).url, "https://ads.example.org/");
  // A blank window, a file, a script: dropped, pressed or not.
  press(contents);
  for (const url of ["", "about:blank", "file:///etc/passwd", "javascript:1"])
    assert.deepEqual(contents.openHandler({ url, disposition: "new-window" }), { action: "deny" });
  // Ten tabs: the pop-up the person caused loads in its page's tab, as before.
  for (let i = manager.tabs().length; i < 10; i++)
    manager.go("c", `https://example.com/${i}`, null);
  press(contents);
  assert.deepEqual(
    contents.openHandler({ url: "https://accounts.example.org/login", disposition: "new-window" }),
    { action: "deny" },
  );
  assert.equal(
    notices(events).at(-1).text,
    "A pop-up from example.com opened in this tab: 10 tabs are open.",
  );
});

test("a form that POSTs into a new window opens it when the person sent it; on its own it is refused, and the page stays", async () => {
  const { manager, views, events } = setup({ byId: true });
  manager.openUrl("c", "https://example.com/");
  const contents = views[0].webContents;
  const post = {
    data: [{ type: "rawData", bytes: new Uint8Array([97, 61, 98]) }],
    contentType: "x",
  };
  assert.deepEqual(
    contents.openHandler({
      url: "https://example.com/pay",
      disposition: "new-window",
      postBody: post,
    }),
    { action: "deny" },
  );
  await Promise.resolve();
  assert.deepEqual(contents.loads, ["https://example.com/"], "the POST is not re-issued as a GET");
  assert.equal(notices(events).at(-1).kind, "popup");
  assert.equal(
    notices(events).at(-1).text,
    "A form tried to open its result in a new window. JAI Browser can’t do that, so the page was left as it is.",
  );
  assert.equal(views.length, 1);
  // Sent by the person: the engine sends the POST itself into the pop-up's tab.
  press(contents);
  const answer = contents.openHandler({
    url: "https://example.com/pay",
    disposition: "new-window",
    postBody: post,
  });
  assert.equal(answer.action, "allow");
});

test("a refused address becomes the Blocked page with the page behind it, and Go Back returns", () => {
  const { manager, views, events } = setup();
  manager.openUrl("c", "https://example.com/");
  assert.deepEqual(manager.go("c", "file:///etc/passwd"), {
    ok: false,
    reason: "blocked",
    scheme: "file:",
  });
  assert.equal(views[0].webContents.loads.length, 1);
  let state = last(events);
  assert.equal(state.page, "blocked");
  assert.equal(state.scheme, "file:");
  assert.equal(state.url, "file:///etc/passwd");
  assert.equal(state.security, "secure");
  manager.dismiss("c");
  state = last(events);
  assert.equal(state.page, "page");
  assert.equal(state.url, "https://example.com/");
});

test("a refused address in an empty tab makes no view; going back leaves it empty", () => {
  const { manager, views, events } = setup();
  manager.go("c", "javascript:alert(1)");
  assert.equal(views.length, 0);
  assert.equal(last(events).page, "blocked");
  manager.dismiss("c");
  assert.equal(last(events).page, "empty");
});

test("words are searched for on Google; an address that is neither an address nor words changes nothing", () => {
  const { manager, views, events } = setup();
  assert.equal(manager.go("c", "what is a ferry").ok, true);
  assert.deepEqual(views[0].webContents.loads, [
    "https://www.google.com/search?q=what%20is%20a%20ferry",
  ]);
  assert.equal(manager.go("c", "timetable").ok, true);
  assert.equal(views[0].webContents.loads.at(-1), "https://www.google.com/search?q=timetable");
  // A pasted error message is words; words after a scheme that runs things are not.
  assert.equal(manager.go("c", "Error: ENOENT no such file").ok, true);
  assert.match(
    views[0].webContents.loads.at(-1),
    /^https:\/\/www\.google\.com\/search\?q=Error%3A/,
  );
  assert.equal(manager.go("c", "javascript: alert(1)").ok, false);
  const before = events.length;
  // A user name in an address, a host with a bad port: refused, never searched.
  for (const text of ["https://user:pw@example.com/", "a.com:/x"])
    assert.deepEqual(manager.go("c", text), { ok: false, reason: "invalid", scheme: undefined });
  assert.equal(events.length, before);
});

test("load failures: certificate, offline, failed; a cancelled load and a failed frame change nothing", () => {
  const { manager, views, events } = setup();
  manager.go("c", "example.com");
  const contents = views[0].webContents;
  contents.emit("did-fail-load", {}, -3, "ERR_ABORTED", "https://example.com/", true);
  assert.equal(last(events).page, "page");
  contents.emit("did-fail-load", {}, -105, "x", "https://ads.example/", false);
  assert.equal(last(events).page, "page");
  contents.emit(
    "did-fail-load",
    {},
    -202,
    "ERR_CERT_AUTHORITY_INVALID",
    "https://example.com/",
    true,
  );
  assert.equal(last(events).page, "certificate");
  assert.equal(last(events).security, "certificate");
  assert.equal(last(events).url, "https://example.com/");
  contents.emit(
    "did-fail-load",
    {},
    -106,
    "ERR_INTERNET_DISCONNECTED",
    "https://example.com/",
    true,
  );
  assert.equal(last(events).page, "offline");
  contents.emit("did-fail-load", {}, -102, "ERR_CONNECTION_REFUSED", "https://example.com/", true);
  assert.equal(last(events).page, "failed");
  // Try Again loads the failed address again; the next committed page clears the failure.
  manager.reload("c");
  assert.equal(contents.loads.at(-1), "https://example.com/");
  contents.emit("did-navigate", {}, "https://example.com/", 200);
  assert.equal(last(events).page, "page");
});

test("an invalid certificate is accepted only on this Mac: a page by its own address, a part of one only in a page on this Mac", () => {
  const page = { isMainFrame: true, pageUrl: "" };
  for (const url of [
    "https://localhost:5173/",
    "https://LOCALHOST/",
    "https://app.localhost/",
    "https://127.0.0.1:53829/",
    "https://127.4.5.6/x",
    "https://[::1]:8443/",
  ])
    assert.equal(acceptsInvalidCertificate(url, page), true, url);
  for (const url of [
    "https://example.com/",
    "https://localhost.example.com/",
    "https://127.0.0.1.example.com/",
    "https://10.0.0.1/",
    "https://192.168.1.2/",
    "https://0.0.0.0/",
    "https://[::2]/",
    "https://[::ffff:127.0.0.1]/",
    "not a url",
    "",
  ])
    assert.equal(acceptsInvalidCertificate(url, page), false, url);
  // A part of a page: a dev server's live reload and script from a page on this Mac, yes; from a page elsewhere, or with none yet, no.
  const local = { isMainFrame: false, pageUrl: "https://localhost:5173/" };
  assert.equal(acceptsInvalidCertificate("wss://localhost:5173/hmr", local), true);
  assert.equal(acceptsInvalidCertificate("https://127.0.0.1:5173/app.js", local), true);
  assert.equal(acceptsInvalidCertificate("https://example.com/x.js", local), false);
  for (const pageUrl of ["https://example.com/", "http://badcert.test/", ""])
    assert.equal(
      acceptsInvalidCertificate("https://127.0.0.1:8443/api", { isMainFrame: false, pageUrl }),
      false,
      pageUrl,
    );
});

test("certificate errors: accepted on this Mac, refused elsewhere, by the request's own address; a client certificate, with none to offer, is none; other views untouched", () => {
  const { manager, views } = setup();
  manager.openUrl("c", "https://example.com/");
  const mine = views[0].webContents,
    other = {};
  const answer = (url, isMainFrame) => {
    let accepted = "unset",
      prevented = false;
    const handled = manager.answerCertificateError(
      {
        preventDefault() {
          prevented = true;
        },
      },
      mine,
      url,
      isMainFrame,
      (value) => {
        accepted = value;
      },
    );
    return { handled, prevented, accepted };
  };
  const yes = { handled: true, prevented: true, accepted: true },
    no = { handled: true, prevented: true, accepted: false };
  // The page itself, on this Mac: typed, or a redirect to it.
  assert.deepEqual(answer("https://127.0.0.1:53829/", true), yes);
  assert.deepEqual(answer("https://example.com/", true), no);
  // A part of a page: judged by the page the tab has committed too.
  mine.commit("https://example.com/");
  assert.deepEqual(answer("https://127.0.0.1:53829/api", false), no);
  mine.commit("https://localhost:3000/");
  assert.deepEqual(answer("https://localhost:3000/app.js", false), yes);
  assert.deepEqual(answer("https://example.com/script.js", false), no);
  let called = "unset";
  let prevented = false;
  assert.equal(
    manager.chooseClientCertificate(
      {
        preventDefault() {
          prevented = true;
        },
      },
      mine,
      "https://vpn.example/",
      [],
      (...args) => {
        called = args;
      },
    ),
    true,
  );
  assert.equal(prevented, true);
  assert.deepEqual(called, []);
  assert.equal(
    manager.answerCertificateError(
      {
        preventDefault() {
          throw new Error("not ours");
        },
      },
      other,
      "https://localhost/",
      true,
      () => {
        throw new Error("not ours");
      },
    ),
    false,
  );
  assert.equal(
    manager.chooseClientCertificate(
      {
        preventDefault() {
          throw new Error("not ours");
        },
      },
      other,
      "https://vpn.example/",
      [],
      () => {},
    ),
    false,
  );
});

test("back, forward, reload and stop reach the view of that chat only", async () => {
  const { manager, views, events } = setup();
  manager.openUrl("a", "https://one.example/");
  manager.openUrl("b", "https://two.example/");
  manager.openUrl("a", "https://one.example/next");
  views[0].webContents.loading = true;
  manager.stop("a");
  assert.equal(views[0].webContents.stopped, true);
  assert.equal(views[1].webContents.stopped, undefined);
  manager.back("a");
  assert.equal(views[0].webContents.url, "https://one.example/");
  assert.equal(manager.state("a").canGoForward, true);
  manager.forward("a");
  assert.equal(views[0].webContents.url, "https://one.example/next");
  manager.reload("b");
  assert.equal(views[1].webContents.reloaded, true);
  assert.equal(views[0].webContents.reloaded, undefined);
  assert.equal(last(events).chatId, "a");
});

test("closing a tab removes its view and closes its contents; an unknown chat is a no-op", () => {
  const { manager, views, removed, events } = setup();
  manager.openUrl("c", "https://example.com/");
  manager.close("c");
  assert.equal(removed.length, 1);
  assert.equal(views[0].webContents.closed, true);
  assert.equal(manager.state("c"), null);
  assert.equal(last(events).page, "empty");
  manager.close("nobody");
  manager.back("nobody");
  manager.forward("nobody");
  manager.reload("nobody");
  manager.stop("nobody");
  assert.equal(manager.liveViews(), 0);
});

test("a view is shown only where the pane says, scaled by the page zoom", () => {
  const { manager, views, setZoom } = setup();
  manager.openUrl("c", "https://example.com/");
  const view = views[0];
  assert.equal(view.visible, false);
  manager.setViewport({
    chatId: "c",
    rect: { x: 100.4, y: 50.6, width: 400, height: 500 },
    radius: 11,
    visible: true,
    still: false,
  });
  assert.deepEqual(view.bounds, { x: 100, y: 51, width: 400, height: 500 });
  assert.equal(
    view.radius,
    null,
    "the view is square; the corners are apart from it (browser-corners.test.mjs)",
  );
  assert.equal(view.visible, true);
  // The same rectangle again changes nothing.
  const calls = view.calls.length;
  manager.setViewport({
    chatId: "c",
    rect: { x: 100.4, y: 50.6, width: 400, height: 500 },
    radius: 11,
    visible: true,
    still: false,
  });
  assert.equal(view.calls.length, calls);
  setZoom(1.25);
  manager.setViewport({
    chatId: "c",
    rect: { x: 100, y: 50, width: 400, height: 500 },
    radius: 11,
    visible: true,
    still: false,
  });
  assert.deepEqual(view.bounds, { x: 125, y: 63, width: 500, height: 625 });
  // A still, a closed pane or another chat hides it.
  manager.setViewport({
    chatId: "c",
    rect: { x: 100, y: 50, width: 400, height: 500 },
    radius: 11,
    visible: true,
    still: true,
  });
  assert.equal(view.visible, false);
  manager.setViewport({
    chatId: "c",
    rect: { x: 100, y: 50, width: 400, height: 500 },
    radius: 11,
    visible: true,
    still: false,
  });
  assert.equal(view.visible, true);
  manager.setViewport({
    chatId: "other",
    rect: { x: 100, y: 50, width: 400, height: 500 },
    visible: true,
    still: false,
  });
  assert.equal(view.visible, false);
  manager.setViewport({
    chatId: "c",
    rect: { x: 100, y: 50, width: 400, height: 500 },
    visible: false,
    still: false,
  });
  assert.equal(view.visible, false);
  // A bad rectangle is the same as no pane.
  manager.setViewport({
    chatId: "c",
    rect: { x: NaN, y: 0, width: 1, height: 1 },
    visible: true,
    still: false,
  });
  assert.equal(view.visible, false);
  assert.equal(manager.paneVisible(), false);
});

test("a page with nothing to show (blocked, failed, certificate) is not drawn by a view", () => {
  const { manager, views, events } = setup();
  manager.openUrl("c", "https://example.com/");
  manager.setViewport({
    chatId: "c",
    rect: { x: 0, y: 0, width: 300, height: 300 },
    visible: true,
    still: false,
  });
  assert.equal(views[0].visible, true);
  views[0].webContents.emit("did-fail-load", {}, -202, "x", "https://example.com/", true);
  assert.equal(views[0].visible, false);
  manager.dismiss("c");
  assert.equal(last(events).page, "empty");
  manager.openUrl("c", "https://example.org/");
  // The view of the failed first page was removed; the new page has its own. Nothing leaks.
  assert.equal(manager.liveViews(), 1);
  assert.equal(views.filter((view) => !view.webContents.closed).length, 1);
});

test("a still is taken, falls back to the last one when slow, and never waits past the limit", async () => {
  const { manager, views } = setup();
  manager.openUrl("c", "https://example.com/");
  views[0].webContents.commit("https://example.com/");
  assert.equal(await manager.still("c"), "data:image/jpeg;base64,AQID");
  views[0].webContents.capturePage = () => new Promise(() => {});
  const started = Date.now();
  assert.equal(await manager.still("c"), "data:image/jpeg;base64,AQID");
  assert.ok(Date.now() - started < 400);
  assert.equal(await manager.still("nobody"), null);
});

test("the number of live views is capped; the one shown longest ago gives up its page but keeps its address, and says why", () => {
  const { manager, views, removed, events } = setup({ maxViews: 2 });
  manager.openUrl("a", "https://a.example/page");
  views[0].webContents.title = "Page A";
  views[0].webContents.emit("page-title-updated", {}, "Page A");
  manager.setViewport({
    chatId: "a",
    rect: { x: 0, y: 0, width: 10, height: 10 },
    visible: true,
    still: false,
  });
  manager.openUrl("b", "https://b.example/");
  manager.setViewport({
    chatId: "b",
    rect: { x: 0, y: 0, width: 10, height: 10 },
    visible: true,
    still: false,
  });
  manager.openUrl("c", "https://c.example/");
  assert.equal(manager.liveViews(), 2);
  assert.equal(removed.length, 1);
  assert.equal(views[0].webContents.closed, true);
  // The tab is not gone: it carries the address and says it was closed, so the pane shows both whenever it is opened again, mounted or not.
  const state = manager.state("a");
  assert.equal(state.page, "empty");
  assert.equal(state.url, "https://a.example/page");
  assert.equal(state.title, "Page A");
  assert.equal(state.evicted, true);
  assert.equal(state.notice, undefined, "the pane has its own words for it");
  assert.equal(
    last(events.filter((event) => event.type === "state" && event.tab.chatId === "a")).evicted,
    true,
  );
  // Reload brings the page back, and it is no longer closed.
  manager.reload("a");
  assert.equal(manager.liveViews(), 2);
  assert.equal(manager.state("a").url, "https://a.example/page");
  assert.equal(manager.state("a").evicted, undefined);
  assert.equal(manager.state("a").page, "page");
  // Another address in an evicted tab does the same.
  manager.setViewport({
    chatId: "c",
    rect: { x: 0, y: 0, width: 10, height: 10 },
    visible: true,
    still: false,
  });
  manager.openUrl("d", "https://d.example/");
  const evicted = ["a", "b", "c"]
    .map((chat) => manager.state(chat))
    .find((tab) => tab.page === "empty");
  assert.ok(evicted);
  manager.go(evicted.chatId, "example.org");
  assert.equal(manager.state(evicted.chatId).evicted, undefined);
});

test("a capture that finishes after the page was replaced is dropped, never shown for the next page", async () => {
  const { manager, views } = setup({ stillTimeoutMs: 30 });
  manager.openUrl("c", "https://a.example/");
  manager.setViewport({
    chatId: "c",
    rect: { x: 0, y: 0, width: 10, height: 10 },
    visible: true,
    still: false,
  });
  const contents = views[0].webContents;
  assert.equal(await manager.still("c"), "data:image/jpeg;base64,AQID");
  // A slow capture of page A is under way when page B commits.
  let finish;
  contents.capturePage = () =>
    new Promise((resolve) => {
      finish = () => resolve({ isEmpty: () => false, toJPEG: () => new Uint8Array([9, 9, 9]) });
    });
  const slow = manager.still("c");
  contents.emit("did-navigate", {}, "https://b.example/", 200);
  assert.equal(await slow, null, "the old still is gone with the old page");
  finish();
  await new Promise((resolve) => setTimeout(resolve, 5));
  contents.capturePage = async () => {
    throw new Error("no capture");
  };
  assert.equal(
    await manager.still("c"),
    null,
    "and the slow one did not arrive late to take its place",
  );
});

test("the old title stays until the new page commits, so a refused or failed load does not blank the tab", () => {
  const { manager, views, events } = setup();
  manager.openUrl("c", "https://a.example/");
  views[0].webContents.title = "Page A";
  views[0].webContents.emit("page-title-updated", {}, "Page A");
  assert.equal(manager.state("c").title, "Page A");
  manager.openUrl("c", "https://b.example/");
  assert.equal(last(events).title, "Page A");
  manager.go("c", "javascript:alert(1)");
  assert.equal(manager.state("c").title, "Page A");
  manager.dismiss("c");
  views[0].webContents.title = "Page B";
  views[0].webContents.emit("did-navigate", {}, "https://b.example/", 200);
  assert.equal(manager.state("c").title, "Page B");
});

test("shortcuts the app uses are forwarded from a page, and the page does not see them", () => {
  const { manager, views, keys } = setup();
  manager.openUrl("c", "https://example.com/");
  const contents = views[0].webContents;
  const press = (key, over = {}) => {
    let prevented = false;
    contents.emit(
      "before-input-event",
      {
        preventDefault() {
          prevented = true;
        },
      },
      { type: "keyDown", key, meta: true, control: false, alt: false, shift: false, ...over },
    );
    return prevented;
  };
  assert.equal(press("k"), true);
  assert.equal(press("B", { shift: true }), true);
  assert.equal(press("n"), true);
  assert.deepEqual(keys, [
    { key: "k", shift: false },
    { key: "b", shift: true },
    { key: "n", shift: false },
  ]);
  assert.equal(press("c"), false);
  assert.equal(press("k", { meta: false }), false);
  assert.equal(press("k", { alt: true }), false);
  assert.equal(press("k", { type: "keyUp" }), false);
});

test("the address, for Copy Address, is the shown page's, and only a web page has one", () => {
  const { manager } = setup();
  assert.equal(manager.address("c"), null);
  manager.openUrl("c", "https://example.com/a?b=1");
  assert.equal(manager.address("c"), "https://example.com/a?b=1");
  manager.go("c", "file:///x");
  assert.equal(manager.address("c"), null);
});

test("a tab per chat: states are kept apart", () => {
  const { manager } = setup();
  manager.openUrl("a", "https://one.example/");
  manager.openUrl("b", "https://two.example/");
  assert.equal(manager.state("a").url, "https://one.example/");
  assert.equal(manager.state("b").url, "https://two.example/");
  assert.equal(manager.state("a", "agent"), null);
});

/* ---------- A page's alert() and confirm() in a person's tab (docs/browser-dialogs-plan.md) ---------- */

const PANE = { x: 40, y: 40, width: 420, height: 300 };
const raw = (type = "confirm", extra = {}) => ({
  type,
  message: `${type}?`,
  origin: "https://ferries.example",
  embedded: false,
  ...extra,
});

/** A manager with the window on screen (`rig.window.on = false` minimizes it), a keyboard that records, and helpers to raise dialogs. */
function dialogRig(options = {}) {
  const window = { on: true };
  const keyboard = [];
  const t = setup({
    windowShown: () => window.on,
    keyboard: {
      held: () => false,
      give: () => keyboard.push("give"),
      giveToPage: () => keyboard.push("page"),
    },
    ...options,
  });
  const { manager, events } = t;
  const answers = [];
  /** A person's tab with a committed page. */
  const tab = (chat = "chat", url = "https://ferries.example/") => {
    manager.go(chat, url);
    const contents = manager.viewOf(chat).webContents;
    contents.commit(url);
    return contents;
  };
  const show = (chat = "chat", extra = {}) =>
    manager.setViewport({
      chatId: chat,
      owner: "user",
      rect: PANE,
      visible: true,
      still: false,
      ...extra,
    });
  /** A page's dialog: returns where its answer is recorded. */
  const ask = (contents, type = "confirm", extra = {}) => {
    const slot = { answers: [] };
    answers.push(slot);
    manager.pageDialog(contents, raw(type, extra), (...args) => slot.answers.push(args));
    return slot;
  };
  const sent = () => events.filter((event) => event.type === "dialog").map((event) => event.dialog);
  const closed = () => events.filter((event) => event.type === "dialog-closed").map((e) => e.id);
  return { ...t, window, keyboard, tab, show, ask, sent, closed };
}

test("a dialog in a tab the person is not looking at is answered at once, and nothing is sent to the pane", () => {
  const r = dialogRig();
  const contents = r.tab();
  const alert = r.ask(contents, "alert");
  const confirm = r.ask(contents, "confirm");
  assert.deepEqual(alert.answers, [[true, ""]], "an alert returns");
  assert.deepEqual(confirm.answers, [[false, ""]], "a confirm is false");
  assert.deepEqual(r.sent(), []);
  assert.deepEqual(r.keyboard, []);
});

test("a dialog in another chat's tab, or while the pane shows an agent's tab, is answered quietly", () => {
  const r = dialogRig();
  const mine = r.tab("a");
  r.tab("b");
  r.show("b");
  assert.deepEqual(r.ask(mine).answers, [[false, ""]], "the pane shows chat b");
  r.manager.setViewport({
    chatId: "a",
    owner: "agent",
    rect: PANE,
    visible: true,
    still: false,
  });
  assert.deepEqual(r.ask(mine).answers, [[false, ""]], "the pane shows an agent's tab of chat a");
  assert.deepEqual(r.sent(), []);
});

test("with the window minimized or hidden a dialog is answered quietly, whatever the pane last said", () => {
  const r = dialogRig();
  const contents = r.tab();
  r.show();
  r.window.on = false;
  assert.deepEqual(r.ask(contents).answers, [[false, ""]]);
  assert.deepEqual(r.sent(), []);
  r.window.on = true;
  assert.equal(r.ask(contents).answers.length, 0, "back on screen: held for the person");
});

test("a window that cannot be asked counts as not on screen", () => {
  const r = dialogRig({
    windowShown: () => {
      throw new Error("Object has been destroyed");
    },
  });
  const contents = r.tab();
  r.show();
  assert.deepEqual(r.ask(contents).answers, [[false, ""]]);
});

test("while an agent's call runs in a tab, and for contents the manager does not know, a dialog is answered quietly; between calls it is asked like any tab's", async () => {
  const r = dialogRig();
  r.show("agent-chat");
  r.manager.openUrl("agent-chat", "https://ferries.example/", "agent");
  const agent = r.manager.viewOf("agent-chat", "agent").webContents;
  const call = new AbortController();
  // A call that waits in its driver (the fake has none: the real one waits for the page to answer).
  agent.debugger.sendCommand = () => new Promise(() => {});
  const running = r.manager.agent("agent-chat", call.signal).read({});
  running.catch(() => {});
  r.manager.setViewport({
    chatId: "agent-chat",
    owner: "agent",
    rect: PANE,
    visible: true,
    still: false,
  });
  assert.deepEqual(r.ask(agent, "confirm").answers, [[false, ""]], "even while the pane shows it");
  assert.deepEqual(r.ask(agent, "alert").answers, [[true, ""]]);
  const stranger = r.ask({}, "alert");
  assert.deepEqual(stranger.answers, [[true, ""]]);
  assert.deepEqual(r.sent(), []);
  call.abort();
  await running.catch(() => {});
  const asked = r.ask(agent, "confirm");
  assert.deepEqual(asked.answers, [], "between calls the page waits for the person");
  // While it waits an agent's call there sends nothing, and the card is not answered for it.
  const commands = agent.debugger.commands.length;
  assert.deepEqual(await r.manager.agent("agent-chat", new AbortController().signal).read({}), {
    outcome: "the user is answering a dialog from this page; wait, or ask them",
    isError: true,
  });
  assert.equal(agent.debugger.commands.length, commands);
  assert.deepEqual(asked.answers, []);
});

test("a shown tab sends the dialog to the pane, holds the page, and the person's answer goes back once", () => {
  const r = dialogRig();
  const contents = r.tab();
  r.show();
  const confirm = r.ask(contents, "confirm");
  assert.deepEqual(confirm.answers, [], "the page waits");
  const [dialog] = r.sent();
  assert.deepEqual(
    r.events.find((event) => event.type === "dialog"),
    { type: "dialog", chatId: "chat", owner: "user", dialog },
  );
  assert.deepEqual(dialog.source, { host: "ferries.example" });
  assert.equal(dialog.type, "confirm");
  assert.equal(dialog.repeat, false);
  assert.equal(r.manager.answerDialog("chat", dialog.id, true, false), true);
  assert.deepEqual(confirm.answers, [[true, ""]]);
  assert.equal(r.manager.answerDialog("chat", dialog.id, false, false), false, "once");
  assert.deepEqual(confirm.answers, [[true, ""]]);
});

test("Cancel answers false, an alert is OK either way, and an answer for another chat or an unknown id does nothing", () => {
  const r = dialogRig();
  const contents = r.tab();
  r.show();
  const cancel = r.ask(contents, "confirm");
  const alert = r.ask(contents, "alert");
  const [one, two] = r.sent();
  assert.equal(r.manager.answerDialog("other", one.id, true, false), false);
  assert.equal(r.manager.answerDialog("chat", "d0", true, false), false);
  assert.equal(r.manager.answerDialog("chat", one.id, false, false), true);
  assert.equal(r.manager.answerDialog("chat", two.id, false, false), true);
  assert.deepEqual(cancel.answers, [[false, ""]]);
  assert.deepEqual(alert.answers, [[true, ""]]);
});

test("an http page that is not on this Mac is Not Secure on the card, a page on this Mac is not", () => {
  const r = dialogRig();
  const contents = r.tab();
  r.show();
  r.ask(contents, "alert", { origin: "http://ferries.example" });
  r.ask(contents, "alert", { origin: "http://localhost:3000" });
  r.ask(contents, "alert", { origin: "https://ferries.example" });
  assert.deepEqual(
    r.sent().map((dialog) => dialog.source),
    [
      { host: "ferries.example", insecure: true },
      { host: "localhost:3000" },
      { host: "ferries.example" },
    ],
  );
});

test("the pane closing, another chat or an agent's tab being shown, or the window hiding answers the page quietly and closes the card", () => {
  const cases = {
    "the pane is closed": (r) =>
      r.manager.setViewport({ chatId: null, rect: null, visible: false, still: false }),
    "the pane's page went (hideViews)": (r) => r.manager.hideViews(),
    "the pane has no room": (r) => r.show("chat", { rect: { x: 0, y: 0, width: 0, height: 300 } }),
    "another chat is shown": (r) => r.show("other"),
    "an agent's tab is shown": (r) =>
      r.manager.setViewport({
        chatId: "chat",
        owner: "agent",
        rect: PANE,
        visible: true,
        still: false,
      }),
    "the window is minimized or hidden": (r) => {
      r.window.on = false;
      r.manager.windowChanged();
    },
  };
  for (const [name, hide] of Object.entries(cases)) {
    const r = dialogRig();
    const contents = r.tab();
    r.show();
    const confirm = r.ask(contents, "confirm");
    const alert = r.ask(contents, "alert");
    hide(r);
    assert.deepEqual(confirm.answers, [[false, ""]], name);
    assert.deepEqual(alert.answers, [[true, ""]], name);
    assert.deepEqual(
      r.closed(),
      r.sent().map((dialog) => dialog.id),
      name,
    );
    assert.equal(
      r.manager.answerDialog("chat", r.sent()[0].id, true, false),
      false,
      `${name}: the pane's late answer`,
    );
    assert.deepEqual(confirm.answers, [[false, ""]], name);
    assert.ok(
      !r.keyboard.includes("page"),
      `${name}: the keyboard is not moved after a quiet answer`,
    );
  }
});

test("a window that is shown again, or an event that changes nothing, leaves a dialog that is open alone", () => {
  const r = dialogRig();
  const contents = r.tab();
  r.show();
  const confirm = r.ask(contents);
  r.manager.windowChanged();
  r.show();
  assert.deepEqual(confirm.answers, []);
  assert.deepEqual(r.closed(), []);
});

test("after the dialog is shown, still, cover and a toast over the page change nothing", () => {
  const r = dialogRig();
  const contents = r.tab();
  r.show();
  const confirm = r.ask(contents);
  for (const extra of [
    { still: true },
    { still: true, cover: "page-dialog" },
    { still: true, cover: "modal" },
    { still: true, cover: "floating" },
    { still: false, cover: "none" },
  ]) {
    r.show("chat", extra);
    assert.deepEqual(confirm.answers, [], JSON.stringify(extra));
    assert.deepEqual(r.closed(), [], JSON.stringify(extra));
  }
  assert.equal(r.manager.answerDialog("chat", r.sent()[0].id, true, false), true);
  assert.deepEqual(confirm.answers, [[true, ""]]);
});

test("at raise time only an app modal over the page makes the dialog quiet: a toast, a menu, the card itself and no cover at all show it", () => {
  for (const [cover, quiet] of [
    ["modal", true],
    ["floating", false],
    ["page-dialog", false],
    ["none", false],
    [undefined, false],
    ["nonsense", false],
    [7, false],
  ]) {
    const r = dialogRig();
    const contents = r.tab();
    r.show("chat", { cover });
    const confirm = r.ask(contents);
    assert.deepEqual(confirm.answers, quiet ? [[false, ""]] : [], `cover ${cover}`);
    assert.equal(r.sent().length, quiet ? 0 : 1, `cover ${cover}`);
  }
});

test("a second dialog raised just after the first was answered, with the cover still the card, is shown and offers the checkbox", () => {
  const r = dialogRig();
  const contents = r.tab();
  r.show();
  r.ask(contents, "alert");
  // The renderer reports the card as the cover (and the swap to a still) one frame after the dialog.
  r.show("chat", { cover: "page-dialog", still: true });
  r.manager.answerDialog("chat", r.sent()[0].id, true, false);
  const second = r.ask(contents, "confirm");
  assert.deepEqual(second.answers, [], "shown, not answered quietly");
  assert.deepEqual(
    r.sent().map((dialog) => dialog.repeat),
    [false, true],
  );
});

test("Don't allow more dialogs answers the page's later dialogs quietly until its next page", () => {
  const r = dialogRig();
  const contents = r.tab();
  r.show();
  const first = r.ask(contents, "confirm");
  r.manager.answerDialog("chat", r.sent()[0].id, true, false);
  r.ask(contents, "confirm");
  r.manager.answerDialog("chat", r.sent()[1].id, true, true);
  const later = r.ask(contents, "confirm");
  assert.deepEqual(later.answers, [[false, ""]]);
  assert.equal(r.sent().length, 2);
  contents.commit("https://ferries.example/next");
  const next = r.ask(contents, "confirm");
  assert.deepEqual(next.answers, [], "the next page may ask");
  assert.equal(r.sent().at(-1).repeat, false);
  void first;
});

/* ---------- The Ending table ---------- */

const navigation = (contents, extra = {}) =>
  contents.emit("did-start-navigation", {
    url: "https://other.example/",
    isMainFrame: true,
    isSameDocument: false,
    ...extra,
  });

test("a main-frame navigation answers the held dialogs quietly, once, and closes the card", () => {
  const r = dialogRig();
  const contents = r.tab();
  r.show();
  const confirm = r.ask(contents, "confirm");
  const alert = r.ask(contents, "alert");
  navigation(contents);
  assert.deepEqual(confirm.answers, [[false, ""]]);
  assert.deepEqual(alert.answers, [[true, ""]]);
  assert.deepEqual(
    r.closed(),
    r.sent().map((dialog) => dialog.id),
  );
  assert.equal(
    r.manager.answerDialog("chat", r.sent()[0].id, true, false),
    false,
    "a late answer is ignored",
  );
  navigation(contents);
  contents.emit("-cancel-dialogs");
  assert.equal(confirm.answers.length, 1, "never twice");
  assert.ok(!r.keyboard.includes("page"));
});

test("a navigation inside the document, or of a frame, does not end a dialog", () => {
  const r = dialogRig();
  const contents = r.tab();
  r.show();
  const confirm = r.ask(contents);
  navigation(contents, { isSameDocument: true });
  navigation(contents, { isMainFrame: false });
  contents.emit("did-navigate-in-page", {}, "https://ferries.example/#x", true);
  assert.deepEqual(confirm.answers, []);
  assert.deepEqual(r.closed(), []);
  // Electron's older argument list: (event, url, isInPlace, isMainFrame).
  contents.emit("did-start-navigation", {}, "https://ferries.example/#x", true, true);
  assert.deepEqual(confirm.answers, [], "in place");
  contents.emit("did-start-navigation", {}, "https://other.example/", false, true);
  assert.deepEqual(confirm.answers, [[false, ""]], "a main frame that is not in place");
});

test("-cancel-dialogs and a crashed renderer answer quietly and close; a destroyed tab closes and answers nothing", () => {
  for (const [name, end, answered] of [
    ["-cancel-dialogs", (c) => c.emit("-cancel-dialogs"), [[false, ""]]],
    [
      "render-process-gone",
      (c) => c.emit("render-process-gone", {}, { reason: "killed" }),
      [[false, ""]],
    ],
    ["destroyed", (c) => c.emit("destroyed"), []],
  ]) {
    const r = dialogRig();
    const contents = r.tab();
    r.show();
    const confirm = r.ask(contents);
    end(contents);
    assert.deepEqual(confirm.answers, answered, name);
    assert.deepEqual(r.closed(), [r.sent()[0].id], name);
    assert.equal(r.manager.answerDialog("chat", r.sent()[0].id, true, false), false, name);
  }
});

test("closing the tab and quitting close the card and answer nothing: there is no page; the shown tab is not given up for room", () => {
  const closing = dialogRig();
  const contents = closing.tab();
  closing.show();
  const confirm = closing.ask(contents);
  closing.manager.close("chat");
  assert.deepEqual(confirm.answers, []);
  assert.deepEqual(closing.closed().length, 1);
  assert.ok(contents.closed);

  // The tab on show is never given up for room (the cap is exceeded for the moment), so its card stays and can be answered.
  const evicting = dialogRig({ maxViews: 1 });
  const old = evicting.tab("a");
  evicting.show("a");
  const held = evicting.ask(old);
  evicting.tab("b");
  assert.equal(evicting.manager.liveViews(), 2, "the shown tab stays, and the cap is exceeded");
  assert.deepEqual(held.answers, []);
  assert.deepEqual(evicting.closed(), []);
  assert.equal(evicting.manager.answerDialog("a", evicting.sent()[0].id, true, false), true);
  assert.deepEqual(held.answers, [[true, ""]]);

  const quitting = dialogRig();
  const page = quitting.tab();
  quitting.show();
  const waiting = quitting.ask(page);
  quitting.manager.dispose();
  assert.deepEqual(waiting.answers, []);
  assert.doesNotThrow(() => page.emit("destroyed"));
});

test("events of an old view, after its tab was given a new one, do not end the new view's dialog", () => {
  const r = dialogRig({ maxViews: 1 });
  const old = r.tab("a");
  r.tab("b");
  // "a" was given up for room, and Reload brings it back with a new view.
  r.manager.reload("a");
  const fresh = r.manager.viewOf("a").webContents;
  assert.notEqual(fresh, old);
  fresh.commit("https://ferries.example/");
  r.show("a");
  const confirm = r.ask(fresh);
  old.emit("destroyed");
  old.emit("-cancel-dialogs");
  old.emit("render-process-gone", {}, { reason: "killed" });
  navigation(old);
  assert.deepEqual(confirm.answers, []);
  assert.deepEqual(r.closed(), []);
  assert.equal(r.manager.answerDialog("a", r.sent()[0].id, true, false), true);
  assert.deepEqual(confirm.answers, [[true, ""]]);
});

test("a new committed page counts its dialogs afresh", () => {
  const r = dialogRig();
  const contents = r.tab();
  r.show();
  r.ask(contents, "alert");
  r.manager.answerDialog("chat", r.sent()[0].id, true, false);
  r.ask(contents, "alert");
  r.manager.answerDialog("chat", r.sent()[1].id, true, false);
  contents.commit("https://ferries.example/two");
  r.ask(contents, "alert");
  assert.deepEqual(
    r.sent().map((dialog) => dialog.repeat),
    [false, true, false],
  );
});

/* ---------- A link from the chat: the pane opens a moment after the page starts loading ---------- */

/** A tab opened by a link from the chat whose first page is loading, with the fake clock on. */
function linkRig(options) {
  mock.timers.enable({ apis: ["setTimeout"] });
  const r = dialogRig(options);
  r.manager.openUrl("chat", "https://ferries.example/");
  const contents = r.manager.viewOf("chat").webContents;
  contents.loading = true;
  return { ...r, contents };
}

test("a dialog of a chat link's first page is held for the pane and shown when the pane shows the tab within a second", (t) => {
  const r = linkRig();
  t.after(() => mock.timers.reset());
  r.contents.commit("https://ferries.example/");
  const confirm = r.ask(r.contents);
  assert.deepEqual(confirm.answers, [], "held, not answered");
  assert.deepEqual(r.sent(), [], "and not shown: the pane has not opened");
  mock.timers.tick(300);
  r.show();
  assert.equal(r.sent().length, 1, "shown once the pane shows the tab");
  assert.deepEqual(confirm.answers, []);
  mock.timers.tick(5000);
  assert.deepEqual(
    confirm.answers,
    [],
    "the wait is over: nothing is answered for a dialog the person has",
  );
  assert.deepEqual(r.closed(), []);
  assert.equal(r.manager.answerDialog("chat", r.sent()[0].id, true, false), true);
  assert.deepEqual(confirm.answers, [[true, ""]]);
});

test("the pane never arrives: the dialog is answered quietly at 1,000 ms and was never sent", (t) => {
  const r = linkRig();
  t.after(() => mock.timers.reset());
  r.contents.commit("https://ferries.example/");
  const confirm = r.ask(r.contents);
  mock.timers.tick(999);
  assert.deepEqual(confirm.answers, [], "not before the second is up");
  mock.timers.tick(1);
  assert.deepEqual(confirm.answers, [[false, ""]]);
  assert.deepEqual(r.sent(), []);
  assert.deepEqual(r.closed(), []);
  // A pane that opens too late finds nothing to show.
  r.show();
  assert.deepEqual(r.sent(), []);
});

test("the wait is counted from each dialog, and the pane closed (not yet open) does not end it", (t) => {
  const r = linkRig();
  t.after(() => mock.timers.reset());
  r.contents.commit("https://ferries.example/");
  const first = r.ask(r.contents, "alert");
  mock.timers.tick(600);
  r.manager.setViewport({ chatId: null, rect: null, visible: false, still: false });
  assert.deepEqual(first.answers, []);
  const second = r.ask(r.contents, "alert");
  mock.timers.tick(400);
  assert.deepEqual(first.answers, [[true, ""]]);
  assert.deepEqual(second.answers, [], "its own second is not up");
  mock.timers.tick(600);
  assert.deepEqual(second.answers, [[true, ""]]);
});

test("a viewport that shows another chat first answers the waiting dialog quietly at once", (t) => {
  const r = linkRig();
  t.after(() => mock.timers.reset());
  r.contents.commit("https://ferries.example/");
  const confirm = r.ask(r.contents);
  r.show("other");
  assert.deepEqual(confirm.answers, [[false, ""]]);
  r.show("chat");
  assert.deepEqual(r.sent(), []);
});

test("a window that is not on screen, or an app modal over the page, at raise time: quiet at once", (t) => {
  const off = linkRig();
  t.after(() => mock.timers.reset());
  off.window.on = false;
  assert.deepEqual(off.ask(off.contents).answers, [[false, ""]]);
  mock.timers.reset();
  const modal = linkRig();
  modal.show("chat", { cover: "modal", visible: false });
  modal.manager.setViewport({
    chatId: null,
    rect: null,
    visible: false,
    still: false,
    cover: "modal",
  });
  assert.deepEqual(modal.ask(modal.contents).answers, [[false, ""]]);
});

test("a pane that shows the tab under an app modal answers the waiting dialog quietly", (t) => {
  const r = linkRig();
  t.after(() => mock.timers.reset());
  const confirm = r.ask(r.contents);
  r.show("chat", { cover: "modal" });
  assert.deepEqual(confirm.answers, [[false, ""]]);
  assert.deepEqual(r.sent(), []);
});

test("the commit of the opened page itself does not end the wait: its scripts, and their alerts, run after it", (t) => {
  const r = linkRig();
  t.after(() => mock.timers.reset());
  // The usual order: start, commit, then the page's script runs and alerts.
  navigation(r.contents);
  r.contents.commit("https://ferries.example/");
  const early = r.ask(r.contents, "alert");
  assert.deepEqual(early.answers, [], "held for the pane after its own commit");
  mock.timers.tick(200);
  r.show();
  assert.equal(r.sent().length, 1);
  // The first-load rule is not used up by one dialog.
  r.manager.answerDialog("chat", r.sent()[0].id, true, false);
  const again = r.ask(r.contents, "alert");
  assert.deepEqual(again.answers, [], "shown: the pane is already open");
  assert.equal(r.sent().length, 2);
});

test("a later main-frame commit, a failed load and a load that stopped end the first-load rule", (t) => {
  t.after(() => mock.timers.reset());
  const ends = {
    "a later commit": (c) => c.commit("https://ferries.example/next"),
    "the load failed": (c) =>
      c.emit("did-fail-load", {}, -105, "name not resolved", "https://x/", true),
    "the load stopped": (c) => c.emit("did-stop-loading"),
  };
  for (const [name, end] of Object.entries(ends)) {
    mock.timers.reset();
    const r = linkRig();
    r.contents.commit("https://ferries.example/");
    end(r.contents);
    assert.deepEqual(
      r.ask(r.contents).answers,
      [[false, ""]],
      `${name}: the ordinary rule: nobody is looking, so quiet`,
    );
  }
  // A frame's failed load is not the page's.
  mock.timers.reset();
  const frame = linkRig();
  frame.contents.commit("https://ferries.example/");
  frame.contents.emit("did-fail-load", {}, -105, "x", "https://x/", false);
  assert.deepEqual(frame.ask(frame.contents).answers, []);
});

test("a page the person typed an address for has no first-load wait", () => {
  const r = dialogRig();
  const contents = r.tab();
  assert.deepEqual(
    r.ask(contents).answers,
    [[false, ""]],
    "the pane is not showing the tab: quiet at once",
  );
});

test("a chat link's wait is for a person's tab only, and a failed open starts none", () => {
  const r = dialogRig();
  assert.deepEqual(r.manager.openUrl("chat", "javascript:1"), { ok: false, reason: "not-web" });
  assert.equal(r.manager.viewOf("chat"), null);
  r.manager.openUrl("agent-chat", "https://ferries.example/", "agent");
  const contents = r.manager.viewOf("agent-chat", "agent").webContents;
  assert.deepEqual(r.ask(contents).answers, [[false, ""]], "an agent's tab: quiet");
});

/* ---------- The keyboard ---------- */

test("the app's page takes the keyboard when the card opens, and the person's page gets it back after their own answer only", () => {
  const r = dialogRig();
  const contents = r.tab();
  r.show();
  contents.focused = true;
  r.ask(contents, "confirm");
  assert.deepEqual(r.keyboard, ["give"]);
  contents.focused = false;
  r.manager.answerDialog("chat", r.sent()[0].id, true, false);
  assert.deepEqual(r.keyboard, ["give", "page"]);
});

test("the keyboard goes back after the last of several dialogs, and not to a page that never had it", () => {
  const r = dialogRig();
  const contents = r.tab();
  r.show();
  contents.focused = true;
  r.ask(contents, "alert");
  contents.focused = false;
  r.ask(contents, "alert");
  r.manager.answerDialog("chat", r.sent()[0].id, true, false);
  assert.deepEqual(r.keyboard, ["give", "give"], "one is still held");
  r.manager.answerDialog("chat", r.sent()[1].id, true, false);
  assert.deepEqual(r.keyboard, ["give", "give", "page"]);

  const idle = dialogRig();
  const page = idle.tab();
  idle.show();
  idle.ask(page, "alert");
  idle.manager.answerDialog("chat", idle.sent()[0].id, true, false);
  assert.deepEqual(
    idle.keyboard,
    ["give"],
    "the page did not have the keyboard when the card opened",
  );
});

test("a quiet answer never moves the keyboard back, and the next dialog does not inherit it", () => {
  const ways = {
    "the page navigates": (r, contents) => navigation(contents),
    "the pane closes": (r) => r.manager.hideViews(),
    "the window hides": (r) => {
      r.window.on = false;
      r.manager.windowChanged();
      r.window.on = true;
    },
  };
  for (const [name, quietly] of Object.entries(ways)) {
    const r = dialogRig();
    const contents = r.tab();
    r.show();
    contents.focused = true;
    r.ask(contents, "confirm");
    quietly(r, contents);
    assert.deepEqual(r.keyboard, ["give"], name);
    contents.focused = false;
    r.show();
    r.ask(contents, "confirm");
    r.manager.answerDialog("chat", r.sent().at(-1).id, true, false);
    assert.deepEqual(
      r.keyboard,
      ["give", "give"],
      `${name}: the page's keyboard of the first dialog is not remembered`,
    );
  }
});

test("the pane's own quiet answer (an app modal is over the page) never gives the keyboard to the page behind it, and the next dialog is the page's first", () => {
  const r = dialogRig();
  const contents = r.tab();
  r.show();
  // The person was typing in the page when it raised its confirm: the app's page took the keyboard for the card.
  contents.focused = true;
  const confirm = r.ask(contents, "confirm");
  contents.focused = false;
  const [dialog] = r.sent();
  assert.deepEqual(r.keyboard, ["give"]);
  assert.equal(r.manager.answerDialogQuietly("chat", dialog.id), true);
  assert.deepEqual(confirm.answers, [[false, ""]], "answered as a hidden tab is");
  assert.deepEqual(r.keyboard, ["give"], "the keyboard stays where the app's page has it");
  assert.deepEqual(r.closed(), [], "the pane dropped the card itself");
  assert.equal(r.manager.answerDialogQuietly("chat", dialog.id), false, "once");
  assert.equal(
    r.manager.answerDialog("chat", dialog.id, true, false),
    false,
    "and no later answer",
  );
  assert.deepEqual(confirm.answers, [[false, ""]]);
  // Nothing is over the page now: the page's next dialog is the first the person is asked, so it offers no checkbox, and the person's
  // answer to it is the person's (the page had not the keyboard this time, so none is handed back).
  r.ask(contents, "confirm");
  assert.equal(r.sent().at(-1).repeat, false);
  r.manager.answerDialog("chat", r.sent().at(-1).id, true, false);
  assert.deepEqual(r.keyboard, ["give", "give"], "the first dialog's keyboard is not remembered");
});

test("the pane is told that the page had the keyboard as it asked, for that dialog and not a later one", () => {
  const r = dialogRig();
  const contents = r.tab();
  r.show();
  r.ask(contents, "confirm");
  contents.focused = true;
  r.ask(contents, "alert");
  contents.focused = false;
  r.ask(contents, "confirm");
  const sent = r.events.filter((event) => event.type === "dialog");
  assert.deepEqual(
    sent.map((event) => event.pageKeys),
    [undefined, true, undefined],
  );
});

test("the pane's own quiet answer to one of several dialogs leaves the others, and the person's answer to the last still hands the keyboard back", () => {
  const r = dialogRig();
  const contents = r.tab();
  r.show();
  contents.focused = true;
  r.ask(contents, "confirm");
  contents.focused = false;
  r.ask(contents, "alert");
  const [one, two] = r.sent();
  assert.equal(r.manager.answerDialogQuietly("chat", one.id), true);
  assert.equal(
    r.manager.answerDialogQuietly("other", two.id),
    false,
    "another chat's is not this tab's",
  );
  assert.deepEqual(r.keyboard, ["give", "give"], "one is still held");
  assert.equal(r.manager.answerDialog("chat", two.id, true, false), true);
  assert.deepEqual(r.keyboard, ["give", "give", "page"], "the page had the keyboard first");
});

test("two frames' dialogs are sent, the first is answered quietly by the pane: the second is told it is the page's first, and the keyboard stays", () => {
  const r = dialogRig();
  const contents = r.tab();
  r.show();
  contents.focused = true;
  const a = r.ask(contents, "confirm");
  contents.focused = false;
  const b = r.ask(contents, "confirm", { origin: "https://departures.example", embedded: true });
  const [one, two] = r.sent();
  assert.deepEqual([one.repeat, two.repeat], [false, true], "marked as sent");
  const marks = () => r.events.filter((event) => event.type === "dialog-repeat");
  assert.deepEqual(marks(), []);
  assert.equal(r.manager.answerDialogQuietly("chat", one.id), true);
  assert.deepEqual(marks(), [
    { type: "dialog-repeat", chatId: "chat", owner: "user", id: two.id, repeat: false },
  ]);
  assert.deepEqual(a.answers, [[false, ""]]);
  assert.deepEqual(r.closed(), [], "no card is taken down: the pane dropped the first itself");
  assert.deepEqual(
    r.keyboard,
    ["give", "give"],
    "the keyboard is not handed back, and the second held on",
  );
  // The person answers the second: it did not offer the checkbox, so ticking it stops nothing.
  assert.equal(r.manager.answerDialog("chat", two.id, true, true), true);
  assert.deepEqual(b.answers, [[true, ""]]);
  assert.deepEqual(r.keyboard, ["give", "give", "page"], "the page had the keyboard first");
  r.ask(contents, "confirm");
  assert.equal(r.sent().at(-1).repeat, true, "the second was asked, so the next offers it");
  assert.equal(r.events.filter((event) => event.type === "dialog").length, 3, "not stopped");
});

/* ---------- Through the view host, as the app does it ---------- */

test("a page's dialog reaches the manager through the host's listener; Electron's own listener is never run, and nothing is native", () => {
  const main = {
    isDestroyed: () => false,
    contentView: { addChildView() {}, removeChildView() {} },
  };
  let manager;
  let electronsOwnRan = 0;
  class HostedView extends FakeView {
    constructor(options) {
      super();
      this.options = options;
      this.webContents.removeAllListeners("-run-dialog");
      this.webContents.on("-run-dialog", () => electronsOwnRan++);
    }
  }
  const host = createViewHost({
    electron: { BrowserWindow: Object, WebContentsView: HostedView },
    window: () => main,
    onPageDialog: (event) => manager.pageDialog(event.contents, event.dialog, event.answer),
  });
  const t = setup({ createView: host.createView, windowShown: () => true });
  manager = t.manager;
  manager.go("chat", "ferries.example/");
  const contents = manager.viewOf("chat").webContents;
  contents.commit("https://ferries.example/");
  // Not looking: quiet, at once, through the real listener.
  assert.deepEqual(contents.dialog("confirm", "Hidden?"), [[false, ""]]);
  assert.deepEqual(contents.dialog("alert", "Hidden."), [[true, ""]]);
  manager.setViewport({ chatId: "chat", owner: "user", rect: PANE, visible: true, still: false });
  const held = contents.dialog("confirm", "Remove the <b>08:30</b> sailing?");
  assert.deepEqual(held, [], "held for the person");
  const [dialog] = t.events.filter((event) => event.type === "dialog").map((event) => event.dialog);
  assert.equal(dialog.message, "Remove the <b>08:30</b> sailing?");
  assert.equal(manager.answerDialog("chat", dialog.id, true, false), true);
  assert.deepEqual(held, [[true, ""]]);
  // A frame of another site names itself.
  contents.dialog("alert", "Frame", { origin: "https://departures.example" });
  assert.deepEqual(t.events.filter((event) => event.type === "dialog").at(-1).dialog.source, {
    host: "departures.example",
    embedded: true,
  });
  assert.equal(electronsOwnRan, 0);
  assert.equal(host.dialogMode(), "jai");
});

/* ---------- The lifecycle of the views: the cap, protection, sound, stills and the sweeps ---------- */

const flush = () => new Promise((resolve) => setImmediate(resolve));
const PANE_RECT = { x: 0, y: 0, width: 400, height: 300 };
/** The pane shows this chat's own tab. */
const show = (manager, chatId, extra = {}) =>
  manager.setViewport({ chatId, rect: PANE_RECT, visible: true, still: false, ...extra });
const open = (manager, ...chats) =>
  chats.forEach((chat) => manager.openUrl(chat, `https://${chat}.example/`));

test("five of a person's views are alive by default; the sixth takes the place of the one shown longest ago", () => {
  assert.equal(MAX_VIEWS, 5);
  const { manager } = setup();
  for (const chat of ["a", "b", "c", "d", "e"]) {
    open(manager, chat);
    show(manager, chat);
  }
  assert.equal(manager.liveViews(), 5);
  open(manager, "f");
  assert.equal(manager.liveViews(), 5, "the cap holds");
  assert.equal(manager.state("a").evicted, true, "the one shown longest ago");
  for (const chat of ["b", "c", "d", "e", "f"])
    assert.equal(manager.state(chat).evicted, undefined, chat);
});

test("a view that is not on show is muted and told it may throttle; no person's view is ever told to stay awake, shown, under an overlay or protected", () => {
  const protectedChats = new Set(["p"]);
  const { manager, views } = setup({ canEvict: (chat) => !protectedChats.has(chat) });
  open(manager, "a", "p");
  const [a, p] = views.map((view) => view.webContents);
  assert.deepEqual([a.muted, a.throttled], [true, true], "silent and allowed to slow down");
  assert.deepEqual(
    [p.muted, p.throttled],
    [true, undefined],
    "silent; the app protects it, so it is left as Electron has it, not told anything",
  );
  show(manager, "a");
  assert.equal(a.muted, false, "the shown tab is heard");
  // ⌘K or a menu covers the pane: the page behind it plays on.
  show(manager, "a", { still: true });
  assert.equal(a.muted, false);
  show(manager, "p");
  assert.equal(a.muted, true, "another chat's tab: a goes quiet");
  assert.equal(p.muted, false);
  manager.hideViews();
  assert.deepEqual([a.muted, p.muted], [true, true]);
  // Electron applies `setBackgroundThrottling(false)` to the whole window and to the Page Visibility API: nobody's view is told it.
  assert.deepEqual(a.throttleCalls, [true], "told once, when it first was not on show");
  assert.deepEqual(p.throttleCalls, [], "never, while the app protects it");
  protectedChats.clear();
  manager.hideViews();
  assert.deepEqual(p.throttleCalls, [true], "and once it may go it is told it may throttle");
  const calls = a.throttleCalls.length;
  manager.hideViews();
  assert.equal(a.throttleCalls.length, calls, "told once per change, not on every layout");
});

test("an agent's view is never told to throttle: its driver needs frames whether or not it is in the pane", async () => {
  const env = agentSetup();
  env.manager.openUrl("chat", "https://example.com/");
  await env.open("chat");
  show(env.manager, "chat", { owner: "agent" });
  show(env.manager, "other");
  env.manager.hideViews();
  const [mine, agents] = env.views.map((view) => view.webContents);
  assert.deepEqual(agents.throttleCalls, []);
  assert.equal(mine.throttleCalls.length > 0, true, "a person's view was");
});

test("the cap never gives up the shown tab or one the app protects; when nothing can go it is exceeded, and the next sweep trims it back", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const keep = new Set(["a", "b"]);
  const { manager } = setup({ maxViews: 2, canEvict: (chat) => !keep.has(chat), sweepMs: 1000 });
  open(manager, "a", "b", "c");
  assert.equal(manager.liveViews(), 3, "a and b are protected: the cap is exceeded for the moment");
  for (const chat of ["a", "b", "c"]) assert.equal(manager.state(chat).evicted, undefined, chat);
  // Nothing is protected now, but `a` is on show.
  keep.clear();
  show(manager, "a");
  t.mock.timers.tick(1000);
  assert.equal(manager.liveViews(), 2);
  assert.equal(manager.state("a").evicted, undefined, "the shown tab stays");
  assert.equal(
    manager.state("b").evicted,
    true,
    "the one shown longest ago, of those that could go",
  );
  assert.equal(manager.state("c").evicted, undefined);
  manager.dispose();
});

test("an agent's tab the app protects stays past the cap: the next one is given up instead", async () => {
  const env = agentSetup({ canEvict: (chat) => chat !== "a" });
  for (const chat of ["a", "b", "c"]) await env.open(chat, `https://${chat}.example/`);
  await env.open("d", "https://d.example/");
  assert.equal(env.manager.agentViews(), 3);
  assert.equal(env.manager.state("a", "agent").page, "page", "the oldest, but protected");
  assert.equal(env.manager.state("b", "agent").evicted, true);
  assert.deepEqual(env.drivers[1].gone, ["evicted"], "its driver heard why");
});

test("a view destroyed from outside is cleaned up before it is replaced, and is not counted", () => {
  const { manager, views, removed } = setup({ maxViews: 2 });
  open(manager, "a", "b");
  show(manager, "b");
  show(manager, "a");
  manager.hideViews();
  views[0].webContents.destroyed = true;
  assert.equal(manager.liveViews(), 1, "a destroyed view is not alive");
  open(manager, "c");
  assert.equal(removed.includes(views[0]), true, "it left its window");
  assert.equal(
    manager.state("b").evicted,
    undefined,
    "b was not given up for a place that was free",
  );
  assert.equal(manager.liveViews(), 2);
  // The tab of the destroyed view opens again with a view of its own.
  open(manager, "a");
  assert.equal(manager.viewOf("a") !== views[0], true);
  assert.equal(manager.viewOf("a")?.webContents.destroyed, false);
});

test("the still is renewed while the page is on screen: when a load ends, on an in-page navigation, and every 15 seconds; not while hidden", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let clock = 1_000_000;
  const { manager, views } = setup({ now: () => clock });
  open(manager, "c");
  const contents = views[0].webContents;
  let captures = 0;
  contents.capturePage = async () => {
    captures++;
    return { isEmpty: () => false, toJPEG: () => new Uint8Array([captures]) };
  };
  contents.emit("did-stop-loading");
  await flush();
  assert.equal(captures, 0, "a page that is not on screen cannot be captured");
  show(manager, "c");
  contents.emit("did-stop-loading");
  await flush();
  assert.equal(captures, 1);
  // Page events are spaced out: a second one a moment later takes nothing.
  contents.emit("did-navigate-in-page", {}, "https://c.example/#a", true);
  await flush();
  assert.equal(captures, 1);
  clock += 2000;
  contents.emit("did-navigate-in-page", {}, "https://c.example/#b", false);
  await flush();
  assert.equal(captures, 1, "a frame's own navigation is not the page's");
  contents.emit("did-navigate-in-page", {}, "https://c.example/#c", true);
  await flush();
  assert.equal(captures, 2);
  t.mock.timers.tick(15_000);
  await flush();
  assert.equal(captures, 3, "the timer renews it");
  manager.hideViews();
  t.mock.timers.tick(60_000);
  await flush();
  assert.equal(captures, 3, "the timer ended with the view's place on screen");
  show(manager, "c");
  t.mock.timers.tick(15_000);
  await flush();
  assert.equal(captures, 4, "and starts again when it is shown");
  manager.dispose();
  t.mock.timers.tick(60_000);
  await flush();
  assert.equal(captures, 4, "dispose ends it");
});

test("a page that loaded behind a held view gets its first still a second after it is shown, so closing it again soon after still leaves its last view", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const { manager, views } = setup({ maxViews: 1 });
  open(manager, "a");
  let captures = 0;
  const contents = views[0].webContents;
  contents.capturePage = async () => {
    captures++;
    return { isEmpty: () => false, toJPEG: () => new Uint8Array([captures]) };
  };
  // The pane holds the view back (`still: true`) while the page loads: the page loads, and nothing can be captured of it yet.
  show(manager, "a", { still: true });
  contents.commit("https://a.example/");
  contents.emit("did-stop-loading");
  await flush();
  assert.equal(captures, 0);
  // The hold goes: the page is shown, and a moment later its first still is taken, long before the timer's first tick.
  show(manager, "a");
  t.mock.timers.tick(999);
  await flush();
  assert.equal(captures, 0, "a view just shown paints a moment later");
  t.mock.timers.tick(1);
  await flush();
  assert.equal(captures, 1);
  // Shown for a few seconds only, then another chat's page takes its place.
  manager.hideViews();
  open(manager, "b");
  assert.equal(manager.state("a").evicted, true);
  assert.equal(await manager.still("a"), "data:image/jpeg;base64,AQ==");
  manager.dispose();
});

test("a page that already has a still gets no extra one when it is shown again", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const { manager, views } = setup();
  open(manager, "a");
  views[0].webContents.commit("https://a.example/");
  let captures = 0;
  views[0].webContents.capturePage = async () => {
    captures++;
    return { isEmpty: () => false, toJPEG: () => new Uint8Array([captures]) };
  };
  show(manager, "a");
  views[0].webContents.emit("did-stop-loading");
  await flush();
  assert.equal(captures, 1);
  manager.hideViews();
  show(manager, "a");
  t.mock.timers.tick(5_000);
  await flush();
  assert.equal(captures, 1, "it had one, so nothing is taken until the timer's turn");
  manager.dispose();
});

const STILL = "data:image/jpeg;base64,AQID";
/**
 * Page "a", titled and on screen long enough to have a still, then given up to the cap (one view alive, which is "b"). The reload of
 * it is `manager.reload("a")`, which gives up "b" for a view of its own.
 */
async function closedPage(options = {}) {
  const env = setup({ maxViews: 1, stillTimeoutMs: 20, ...options });
  const { manager, views } = env;
  open(manager, "a");
  show(manager, "a");
  // The page committed, so its view is of a page: the view that loads it again starts with nothing committed (see the aborted reload).
  views[0].webContents.commit("https://a.example/", "Timetable");
  views[0].webContents.emit("page-title-updated", {}, "Timetable");
  views[0].webContents.emit("did-stop-loading");
  await flush();
  manager.hideViews();
  open(manager, "b");
  assert.equal(manager.state("a").evicted, true);
  assert.equal(manager.viewOf("a"), null, "no view to capture");
  return env;
}
/** Reloads the closed page "a" the way the pane does, and gives back the view that loads it. The pane holds it back while it loads. */
function reloadHeld(manager) {
  show(manager, "a", { still: true });
  manager.reload("a");
  return manager.viewOf("a").webContents;
}

test("a page closed to save memory still has its last view; reloading it keeps that through its commit and until its document is ready, and another address drops it", async () => {
  const { manager } = await closedPage();
  assert.equal(await manager.still("a"), STILL, "the last one");
  assert.equal(manager.state("a").reviving, undefined);
  // Reload loads the same address: the view is made, the tab says the page is loading again, and the old page's last view is good.
  const again = reloadHeld(manager);
  // The hidden view has nothing of the page to capture yet (here it would answer with something else): the last view is the answer.
  again.capturePage = async () => ({
    isEmpty: () => false,
    toJPEG: () => new Uint8Array([7, 7, 7]),
  });
  assert.deepEqual(
    [manager.state("a").evicted, manager.state("a").reviving],
    [undefined, true],
    "the page is not closed any more, and the pane is told it is loading again",
  );
  assert.equal(
    await manager.still("a"),
    STILL,
    "answered with the last view, not with a capture of the hidden view",
  );
  // The page commits at its own address: it is the same page, and its last view stays good.
  again.commit("https://a.example/");
  assert.equal(
    await manager.still("a"),
    STILL,
    "the commit of the page itself does not take it away",
  );
  assert.equal(manager.state("a").reviving, true, "its document is not ready yet");
  // Its document is ready: the page is back (the pane may show its view). The last view stays until a fresh one is taken.
  again.capturePage = () => new Promise(() => {});
  again.emit("dom-ready");
  assert.equal(manager.state("a").reviving, undefined);
  assert.equal(
    await manager.still("a"),
    STILL,
    "the capture of the new view is slow: the last view is what there is",
  );
  // Given up again before a fresh still was taken of it (the cap, a sweep): the last view is still there.
  manager.hideViews();
  open(manager, "b");
  assert.equal(manager.state("a").evicted, true);
  assert.equal(
    await manager.still("a"),
    STILL,
    "closed again after a committed reload, it has its last view",
  );
  // Loaded again, and then it goes to another page: the old page's last view goes with the page.
  const second = reloadHeld(manager);
  second.commit("https://a.example/");
  second.emit("dom-ready");
  second.commit("https://a.example/next");
  second.capturePage = () => new Promise(() => {});
  assert.equal(await manager.still("a"), null, "another page committed: the old view is not of it");
  manager.hideViews();
  open(manager, "b");
  assert.equal(await manager.still("a"), null, "and nothing was kept for it");
});

test("a reload that commits at another address is another page: it is no longer the closed page, and its last view is gone", async () => {
  const { manager } = await closedPage();
  const again = reloadHeld(manager);
  again.commit("https://a.example/login");
  assert.equal(manager.state("a").reviving, undefined, "the pane stops holding its view back");
  again.capturePage = () => new Promise(() => {});
  assert.equal(await manager.still("a"), null);
  // Stop is an ordinary stop then.
  again.loading = true;
  manager.stop("a");
  assert.equal(again.stopped, true);
  assert.equal(manager.state("a").evicted, undefined);
});

test("Stop on the reload of a page closed to save memory puts it back as it was, still included, whether or not the page has committed; once its document is ready, Stop is an ordinary stop", async () => {
  const { manager } = await closedPage();
  // Before anything has committed.
  let loading = reloadHeld(manager);
  loading.loading = true;
  assert.equal(manager.state("a").evicted, undefined);
  manager.stop("a");
  assert.equal(loading.stopped, undefined, "the view was closed, not stopped");
  assert.equal(manager.viewOf("a"), null);
  let state = manager.state("a");
  assert.deepEqual(
    [state.evicted, state.reviving, state.url, state.title],
    [true, undefined, "https://a.example/", "Timetable"],
  );
  assert.equal(await manager.still("a"), STILL);
  // After the page committed, before its document is ready: the last view is still the only copy of the page.
  loading = reloadHeld(manager);
  loading.loading = true;
  loading.commit("https://a.example/");
  manager.stop("a");
  state = manager.state("a");
  assert.deepEqual(
    [state.evicted, state.url, state.title, manager.viewOf("a")],
    [true, "https://a.example/", "Timetable", null],
  );
  assert.equal(await manager.still("a"), STILL, "Stop after the commit keeps the last view");
  // Stop pressed before the view says it is loading (the load was only just asked for), and before it has any address of its own.
  loading = reloadHeld(manager);
  loading.loading = false;
  loading.url = "";
  manager.stop("a");
  state = manager.state("a");
  assert.deepEqual(
    [state.evicted, state.url, state.title, state.page, manager.viewOf("a")],
    [true, "https://a.example/", "Timetable", "empty", null],
    "a closed page with its address, not a blank tab",
  );
  assert.equal(await manager.still("a"), STILL);
  // Its document is ready: the page is back, and Stop stops the load and keeps what has loaded.
  loading = reloadHeld(manager);
  loading.commit("https://a.example/");
  loading.loading = true;
  loading.emit("dom-ready");
  manager.stop("a");
  assert.equal(loading.stopped, true);
  assert.equal(manager.viewOf("a") !== null, true);
  assert.deepEqual(
    [manager.state("a").evicted, manager.state("a").reviving],
    [undefined, undefined],
  );
  // Given up again before the view has an address of its own: the page it was asked for stays.
  manager.hideViews();
  open(manager, "b");
  const early = reloadHeld(manager);
  early.url = "";
  early.loading = true;
  manager.hideViews();
  open(manager, "b");
  assert.deepEqual(
    [manager.state("a").evicted, manager.state("a").url],
    [true, "https://a.example/"],
  );
});

test("a reload that fails stays the reload of the closed page: its last view and address stay for Try Again, whatever the error page's own document and the end of its load say", async () => {
  const { manager } = await closedPage();
  const again = reloadHeld(manager);
  again.loading = true;
  again.emit("did-fail-load", {}, -106, "", "https://a.example/", true);
  again.loading = false;
  // The error page's own document is ready, and its load stops: neither is the page.
  again.emit("dom-ready");
  again.emit("did-stop-loading");
  let state = manager.state("a");
  assert.deepEqual([state.page, state.reviving, state.evicted], ["offline", true, undefined]);
  assert.equal(await manager.still("a"), STILL, "the last view is the only copy of the page");
  // Try Again: it loads the page again, and the page is back when the load ends without failing.
  manager.reload("a");
  assert.equal(manager.state("a").reviving, true);
  again.commit("https://a.example/");
  again.emit("did-stop-loading");
  state = manager.state("a");
  assert.deepEqual([state.page, state.reviving], ["page", undefined]);
});

test("a reload that ends in a certificate error is an ordinary certificate page: not the closed page, with no last view, and an ordinary Stop", async () => {
  const { manager } = await closedPage();
  const again = reloadHeld(manager);
  again.loading = true;
  again.emit("did-fail-load", {}, -202, "", "https://a.example/", true);
  again.loading = false;
  const state = manager.state("a");
  assert.deepEqual(
    [state.page, state.reviving],
    ["certificate", undefined],
    "the pane has no notice for it",
  );
  again.capturePage = () => new Promise(() => {});
  assert.equal(await manager.still("a"), null, "and the last view is not kept for it");
  manager.stop("a");
  assert.equal(again.stopped, true, "Stop is an ordinary stop");
  assert.equal(manager.state("a").evicted, undefined);
});

test("Go Back from a failed reload of the closed page leaves nothing of it: the same link opened again is a page that loads, not the closed page", async () => {
  const { manager } = await closedPage();
  const again = reloadHeld(manager);
  again.loading = true;
  again.emit("did-fail-load", {}, -106, "", "https://a.example/", true);
  assert.equal(
    manager.state("a").reviving,
    true,
    "control: a failed load is still the closed page",
  );
  manager.dismiss("a");
  assert.equal(manager.viewOf("a"), null, "the view is gone");
  manager.openUrl("a", "https://a.example/");
  const state = manager.state("a");
  assert.deepEqual(
    [state.reviving, state.evicted, state.page],
    [undefined, undefined, "page"],
    "opened again, it is a page that loads, not the closed page with Reloading…",
  );
});

test("a page whose address failed to load, closed to save memory, has no last view: the one that was taken is of the page before it", async () => {
  const { manager, views } = setup({ maxViews: 1, stillTimeoutMs: 20 });
  open(manager, "a");
  show(manager, "a");
  const page = views[0].webContents;
  page.commit("https://a.example/", "A");
  page.emit("did-stop-loading");
  await flush();
  assert.equal(await manager.still("a"), STILL, "control: a view of A was taken");
  // The person types b.example, which does not resolve. Nothing committed: the tab shows the failure at B's address, and the still is A's.
  manager.go("a", "b.example");
  // A's page is still on screen while B loads, and a view of it is taken then: it is A's, though the view already says it is at B.
  assert.equal(page.getURL(), "https://b.example/");
  assert.equal(await manager.still("a"), STILL);
  page.emit("did-fail-load", {}, -105, "NAME_NOT_RESOLVED", "https://b.example/", true);
  page.emit("did-stop-loading");
  await flush();
  manager.hideViews();
  open(manager, "z");
  const state = manager.state("a");
  assert.deepEqual([state.evicted, state.url], [true, "https://b.example/"]);
  assert.equal(await manager.still("a"), null, "A's view is not of the page that never loaded");
  // And after Reload fails the same way, which is a reload of B: still no view of it.
  manager.reload("a");
  assert.equal(await manager.still("a"), null);
});

test("a page that moved on inside its document (a hash, pushState) and is closed afterwards still has its last view, at its new address", async () => {
  const { manager, views } = setup({ maxViews: 1, stillTimeoutMs: 20 });
  open(manager, "a");
  show(manager, "a");
  const page = views[0].webContents;
  page.commit("https://a.example/", "A");
  page.emit("did-stop-loading");
  await flush();
  page.url = "https://a.example/#later";
  page.emit("did-navigate-in-page", {}, page.url, true);
  await flush();
  manager.hideViews();
  open(manager, "z");
  assert.equal(manager.state("a").url, "https://a.example/#later");
  assert.equal(await manager.still("a"), STILL);
});

test("a page that moves to another route by itself while it is hidden, and is closed afterwards, has no last view for the new route", async () => {
  const { manager, views } = setup({ maxViews: 1, stillTimeoutMs: 20 });
  manager.openUrl("a", "https://a.example/inbox");
  show(manager, "a");
  const page = views[0].webContents;
  page.commit("https://a.example/inbox", "Inbox");
  page.emit("did-stop-loading");
  await flush();
  manager.hideViews();
  page.url = "https://a.example/settings";
  page.emit("did-navigate-in-page", {}, page.url, true);
  open(manager, "z");
  const state = manager.state("a");
  assert.deepEqual([state.evicted, state.url], [true, "https://a.example/settings"]);
  assert.equal(await manager.still("a"), null, "the inbox is not what the settings looked like");
});

test("what is on screen before anything has committed is not kept as the page's last view, whatever address it says it is at", async () => {
  const { manager, views } = setup({ maxViews: 1, stillTimeoutMs: 20 });
  manager.openUrl("a", "https://b.example/");
  show(manager, "a");
  const page = views[0].webContents;
  page.loading = true;
  assert.equal(
    await manager.still("a"),
    STILL,
    "the pane may still ask for an image to stand in for it",
  );
  // The address does not resolve: nothing ever committed, and the tab is closed at the address it was asked for.
  page.emit("did-fail-load", {}, -105, "NAME_NOT_RESOLVED", "https://b.example/", true);
  page.loading = false;
  page.emit("did-stop-loading");
  await flush();
  manager.hideViews();
  open(manager, "z");
  const state = manager.state("a");
  assert.deepEqual([state.evicted, state.url], [true, "https://b.example/"]);
  assert.equal(await manager.still("a"), null, "what was taken was of no page");
});

test("a reload of the closed page that ends before anything commits (aborted, a download) puts the page back as it was; one that committed is the page", async () => {
  // The page had committed before it was closed (see `closedPage`): the view that loads it again starts with nothing committed, and does
  // not take the old view's address for its own.
  const { manager } = await closedPage();
  let again = reloadHeld(manager);
  again.loading = true;
  again.emit("did-fail-load", {}, -3, "ERR_ABORTED", "https://a.example/", true);
  again.loading = false;
  again.url = "";
  again.emit("did-stop-loading");
  let state = manager.state("a");
  assert.deepEqual(
    [state.evicted, state.reviving, state.url, state.title, state.page, manager.viewOf("a")],
    [true, undefined, "https://a.example/", "Timetable", "empty", null],
    "a closed page with its address, not a blank tab",
  );
  assert.equal(await manager.still("a"), STILL);
  // A page that committed and never said its document was ready is the page when its load ends.
  again = reloadHeld(manager);
  again.commit("https://a.example/");
  again.emit("did-stop-loading");
  state = manager.state("a");
  assert.deepEqual(
    [state.evicted, state.reviving, state.page, manager.viewOf("a") !== null],
    [undefined, undefined, "page", true],
  );
});

test("another address typed while the closed page reloads makes it another page: the old page's last view is not kept for it", async () => {
  const { manager } = await closedPage();
  const again = reloadHeld(manager);
  manager.go("a", "other.example");
  assert.equal(manager.state("a").reviving, undefined);
  assert.equal(manager.viewOf("a").webContents === again, true, "the same view loads it");
  // Closed again before the new page committed: nothing of the old page is shown for it.
  manager.hideViews();
  open(manager, "b");
  assert.equal(manager.state("a").evicted, true);
  assert.equal(await manager.still("a"), null);
});

test("a capture of a page that finishes after the tab went to another address is dropped, whatever number the page has", async () => {
  const { manager, views } = setup({ maxViews: 1, stillTimeoutMs: 20 });
  open(manager, "a");
  show(manager, "a");
  const old = views[0].webContents;
  old.commit("https://a.example/");
  old.emit("did-stop-loading");
  await flush();
  // A capture of "a" is under way, and does not finish: the pane's own still falls back to the last one.
  let finish;
  old.capturePage = () =>
    new Promise((resolve) => {
      finish = () => resolve({ isEmpty: () => false, toJPEG: () => new Uint8Array([9, 9, 9]) });
    });
  assert.equal(await manager.still("a"), STILL);
  // The page is given up, and its tab goes to another address (a view of its own, and none of the old page's still).
  manager.hideViews();
  open(manager, "b");
  assert.equal(manager.state("a").evicted, true);
  manager.go("a", "other.example");
  const fresh = manager.viewOf("a").webContents;
  fresh.capturePage = () => new Promise(() => {});
  finish();
  await flush();
  assert.equal(
    await manager.still("a"),
    null,
    "the old page's capture did not arrive to take its place",
  );
});

const photo = (byte) => ({ isEmpty: () => false, toJPEG: () => new Uint8Array([byte]) });
/** The picture of a one-byte image, as the manager gives it. */
const picture = (byte) => `data:image/jpeg;base64,${Buffer.from([byte]).toString("base64")}`;
/** Makes `contents` take captures that wait: `calls` holds each one asked for, and `answer(n, byte)` gives the n-th (from 0) its image. */
function waitingCaptures(contents) {
  const calls = [];
  contents.capturePage = () => new Promise((resolve) => calls.push(resolve));
  return { calls, answer: (n, byte) => calls[n](photo(byte)) };
}
/** The tab "a" given up to the cap (one view alive: "b"), so its last view is what `still` answers. */
function closeA(manager) {
  manager.hideViews();
  open(manager, "b");
  assert.equal(manager.state("a").evicted, true);
}
/**
 * Page "a" on screen with a still, whose next capture never answers (`stuck`: it is answered by the test, if at all); then the page is
 * closed to save memory and loaded again, and its new view is on screen with captures of its own (`next`). The timers are never ticked, so
 * the limit on a capture never passes: only what the manager does with the closed view can free the tab for the new one. `time.now` is the
 * manager's clock.
 */
async function stuckThenReloaded(t) {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const time = { now: 1_000_000 };
  const { manager, views } = setup({ maxViews: 1, now: () => time.now });
  open(manager, "a");
  show(manager, "a");
  const old = views[0].webContents;
  old.commit("https://a.example/");
  old.emit("did-stop-loading");
  await flush();
  const stuck = waitingCaptures(old);
  time.now += 2_000;
  old.emit("did-stop-loading");
  await flush();
  assert.equal(stuck.calls.length, 1, "control: the old view's second capture is under way");
  closeA(manager);
  show(manager, "a", { still: true });
  manager.reload("a");
  const fresh = manager.viewOf("a").webContents;
  assert.notEqual(fresh, old);
  const next = waitingCaptures(fresh);
  fresh.commit("https://a.example/");
  fresh.emit("dom-ready");
  show(manager, "a");
  time.now += 2_000;
  return { manager, time, old, stuck, fresh, next };
}

test("a capture that never answers holds back the next one only for the limit: after it the same view is captured again", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  let clock = 1_000_000;
  const { manager, views } = setup({ now: () => clock });
  open(manager, "a");
  show(manager, "a");
  const contents = views[0].webContents;
  contents.commit("https://a.example/");
  const taken = waitingCaptures(contents);
  contents.emit("did-stop-loading");
  await flush();
  assert.equal(taken.calls.length, 1);
  // It never answers. A page event, long after the last one, finds the tab busy until the limit is up.
  clock += 10_000;
  t.mock.timers.tick(STILL_CAPTURE_LIMIT_MS - 1);
  contents.emit("did-navigate-in-page", {}, "https://a.example/#1", true);
  await flush();
  assert.equal(taken.calls.length, 1, "one at a time, while it may still answer");
  t.mock.timers.tick(1);
  await flush();
  contents.emit("did-stop-loading");
  await flush();
  assert.equal(
    taken.calls.length,
    1,
    "the one let go of counts as the last, for the spacing of page events",
  );
  clock += 2_000;
  contents.emit("did-navigate-in-page", {}, "https://a.example/#2", true);
  await flush();
  assert.equal(taken.calls.length, 2, "after the limit the page is captured again");
  assert.equal(manager.viewOf("a"), views[0], "on the same view");
  // The timer's own renewal is free again too, once that one has been let go of (at 10 s) and the 15 s tick comes.
  t.mock.timers.tick(STILL_CAPTURE_LIMIT_MS);
  await flush();
  t.mock.timers.tick(STILL_CAPTURE_LIMIT_MS);
  await flush();
  assert.equal(taken.calls.length, 3, "and the timer renews it");
  manager.dispose();
});

test("the view that takes the place of a closed one is captured at once, while the old view's capture is still open", async (t) => {
  const { manager, stuck, fresh, next } = await stuckThenReloaded(t);
  fresh.emit("did-stop-loading");
  await flush();
  assert.equal(next.calls.length, 1, "the old view's capture does not hold the new view's back");
  assert.equal(stuck.calls.length, 1, "and it is still open");
  next.answer(0, 9);
  await flush();
  closeA(manager);
  assert.equal(await manager.still("a"), picture(9), "the new view's capture is the last view");
});

test("a capture of the closed view that answers late neither ends the new view's capture nor changes the last view", async (t) => {
  const { manager, time, stuck, fresh, next } = await stuckThenReloaded(t);
  fresh.emit("did-stop-loading");
  await flush();
  assert.equal(next.calls.length, 1);
  // The old view's capture answers while the new view's is under way.
  stuck.answer(0, 5);
  await flush();
  time.now += 2_000;
  fresh.emit("did-stop-loading");
  await flush();
  assert.equal(next.calls.length, 1, "the new view's capture is still the one in flight");
  next.answer(0, 9);
  await flush();
  closeA(manager);
  assert.equal(await manager.still("a"), picture(9), "the old view's image is not the last view");
});

test("a capture of the closed view that answers late does not move the spacing of the new view's refreshes", async (t) => {
  const { manager, time, stuck, fresh, next } = await stuckThenReloaded(t);
  fresh.emit("did-stop-loading");
  await flush();
  next.answer(0, 9);
  await flush();
  assert.equal(next.calls.length, 1);
  // Long after the new view's own capture the old view's answers, and a page event follows at once: it is far enough from the last
  // capture of the new view (the old one's answer is not a capture of it).
  time.now += 5_000;
  stuck.answer(0, 5);
  await flush();
  fresh.emit("did-stop-loading");
  await flush();
  assert.equal(next.calls.length, 2);
  manager.dispose();
});

test("a capture that was let go of and answers after a newer one was kept does not bring the older image back", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  let clock = 1_000_000;
  const { manager, views } = setup({ maxViews: 1, now: () => clock });
  open(manager, "a");
  show(manager, "a");
  const contents = views[0].webContents;
  contents.commit("https://a.example/");
  const taken = waitingCaptures(contents);
  contents.emit("did-stop-loading");
  await flush();
  t.mock.timers.tick(STILL_CAPTURE_LIMIT_MS);
  await flush();
  clock += 2_000;
  contents.emit("did-stop-loading");
  await flush();
  assert.equal(taken.calls.length, 2, "control: the page was captured again, on the same view");
  taken.answer(1, 2);
  await flush();
  taken.answer(0, 1);
  await flush();
  closeA(manager);
  assert.equal(await manager.still("a"), picture(2), "the newer image is the last view");
});

test("the pane's own still is its own image, and is kept, even when an older capture of the page answers after it", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const { manager, views } = setup({ maxViews: 1, stillTimeoutMs: 1_000 });
  open(manager, "a");
  show(manager, "a");
  const contents = views[0].webContents;
  contents.commit("https://a.example/");
  const taken = waitingCaptures(contents);
  contents.emit("did-stop-loading");
  await flush();
  // The pane asks for its own while the renewal's is under way, and gets an image of its own that is kept.
  const asked = manager.still("a");
  await flush();
  assert.equal(taken.calls.length, 2);
  taken.answer(1, 3);
  assert.equal(await asked, picture(3), "the pane's still is its own capture");
  // The renewal's capture is the older one: it answers last, and gives it nothing back.
  taken.answer(0, 1);
  await flush();
  closeA(manager);
  assert.equal(await manager.still("a"), picture(3));
});

for (const [how, later] of Object.entries({
  "is empty": () => Promise.resolve({ isEmpty: () => true }),
  fails: () => Promise.reject(new Error("no")),
  "never answers": () => new Promise(() => {}),
})) {
  test(`the one capture of a page that answers well is kept, whatever a later one that ${how} and a move within the page between them`, async (t) => {
    t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
    const { manager, views } = setup({ maxViews: 1, stillTimeoutMs: 20 });
    open(manager, "a");
    show(manager, "a");
    const contents = views[0].webContents;
    contents.commit("https://a.example/");
    let answer;
    contents.capturePage = () => new Promise((resolve) => (answer = resolve));
    contents.emit("did-stop-loading");
    await flush();
    // The page moves within its document, and the pane asks for a still of its own: that is the later capture.
    contents.url = "https://a.example/#next";
    contents.emit("did-navigate-in-page", {}, "https://a.example/#next", true);
    contents.capturePage = later;
    const asked = manager.still("a");
    t.mock.timers.tick(20);
    await asked;
    answer(photo(6));
    await flush();
    closeA(manager);
    assert.equal(await manager.still("a"), picture(6));
  });
}

test("the latest capture of a page is kept for the address the page has when it answers, as it was before", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const { manager, views } = setup({ maxViews: 1 });
  open(manager, "a");
  show(manager, "a");
  const contents = views[0].webContents;
  contents.commit("https://a.example/");
  const taken = waitingCaptures(contents);
  contents.emit("did-stop-loading");
  await flush();
  contents.url = "https://a.example/#next";
  contents.emit("did-navigate-in-page", {}, "https://a.example/#next", true);
  taken.answer(0, 6);
  await flush();
  closeA(manager);
  assert.equal(await manager.still("a"), picture(6));
});

test("while a capture is waiting for an answer the page is not captured again: not on a page event, not on the timer", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  let clock = 1_000_000;
  const { manager, views } = setup({ now: () => clock, stillRefreshMs: 1_000 });
  open(manager, "a");
  show(manager, "a");
  const contents = views[0].webContents;
  contents.commit("https://a.example/");
  const taken = waitingCaptures(contents);
  contents.emit("did-stop-loading");
  await flush();
  clock += 10_000;
  contents.emit("did-navigate-in-page", {}, "https://a.example/#1", true);
  t.mock.timers.tick(3_000);
  await flush();
  assert.equal(taken.calls.length, 1);
  taken.answer(0, 1);
  await flush();
  clock += 10_000;
  t.mock.timers.tick(1_000);
  await flush();
  assert.equal(taken.calls.length, 2, "answered, so the next may start");
  manager.dispose();
});

/** A page whose captures never answer, after three have been let go of one after another. */
async function pileUp(t, stillRefreshMs = 1e9) {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const time = { now: 1_000_000 };
  const { manager, views } = setup({ maxViews: 1, now: () => time.now, stillRefreshMs });
  open(manager, "a");
  show(manager, "a");
  const contents = views[0].webContents;
  contents.commit("https://a.example/");
  const taken = waitingCaptures(contents);
  const event = async () => {
    time.now += 2_000;
    contents.emit("did-stop-loading");
    await flush();
  };
  for (let n = 0; n < 3; n++) {
    await event();
    t.mock.timers.tick(STILL_CAPTURE_LIMIT_MS);
    await flush();
  }
  assert.equal(taken.calls.length, 3, "control: three captures were let go of");
  return { manager, time, contents, taken, event };
}

test("a view whose captures never answer is not captured again after three, whatever the page does", async (t) => {
  const { time, contents, taken, event } = await pileUp(t);
  await event();
  contents.emit("did-navigate-in-page", {}, "https://a.example/#x", true);
  time.now += 60_000;
  await event();
  assert.equal(taken.calls.length, 3);
});

test("a page that commits on a view that was given up on is captured again", async (t) => {
  const { contents, taken, event } = await pileUp(t);
  contents.commit("https://a.example/next");
  await event();
  assert.equal(taken.calls.length, 4);
});

test("a view that was given up on is captured again once it is shown again, though its page never commits; while it stays shown, an hour of hanging takes nothing", async (t) => {
  const { manager, time, taken, event } = await pileUp(t, STILL_REFRESH_MS);
  t.mock.timers.tick(60 * 60_000);
  show(manager, "a"); // the pane lays the view out again: it is not shown again
  await event();
  assert.equal(taken.calls.length, 3, "shown for an hour with the timer running: nothing more");
  manager.hideViews();
  show(manager, "a");
  time.now += 2_000;
  await event();
  assert.equal(taken.calls.length, 4, "hidden and shown again: it is tried afresh");
});

test("a capture that is rejected is not a hung one: hanging and failing in turn is never given up on", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  let clock = 1_000_000;
  const { manager, views } = setup({ maxViews: 1, now: () => clock, stillRefreshMs: 1e9 });
  open(manager, "a");
  show(manager, "a");
  const contents = views[0].webContents;
  contents.commit("https://a.example/");
  let asked = 0;
  contents.capturePage = () =>
    asked++ % 2 === 0 ? new Promise(() => {}) : Promise.reject(new Error("no"));
  for (let n = 0; n < 10; n++) {
    clock += 2_000;
    contents.emit("did-stop-loading");
    await flush();
    t.mock.timers.tick(STILL_CAPTURE_LIMIT_MS);
    await flush();
  }
  assert.equal(asked, 10, "every renewal took a capture: the hung ones were never three in a row");
  manager.dispose();
});

test("an old view's capture that answers late does not clear what was let go of on the new view", async (t) => {
  const { manager, time, taken: old } = await pileUp(t);
  closeA(manager);
  show(manager, "a", { still: true });
  manager.reload("a");
  const fresh = manager.viewOf("a").webContents;
  const next = waitingCaptures(fresh);
  fresh.loading = true;
  fresh.emit("dom-ready");
  show(manager, "a");
  for (let n = 0; n < 3; n++) {
    time.now += 2_000;
    fresh.emit("did-stop-loading");
    await flush();
    t.mock.timers.tick(STILL_CAPTURE_LIMIT_MS);
    await flush();
  }
  assert.equal(next.calls.length, 3, "control: three captures of the new view were let go of");
  old.answer(0, 1);
  await flush();
  time.now += 2_000;
  fresh.emit("did-stop-loading");
  await flush();
  assert.equal(next.calls.length, 3, "the old view's answer is not the new view's");
});

test("a late answer from a view that was given up on makes it capturable again", async (t) => {
  const { taken, event } = await pileUp(t);
  taken.answer(0, 1);
  await flush();
  await event();
  assert.equal(taken.calls.length, 4);
});

test("a new view of a page whose captures never answered is captured at once", async (t) => {
  const { manager, time } = await pileUp(t);
  closeA(manager);
  show(manager, "a", { still: true });
  manager.reload("a");
  const fresh = manager.viewOf("a").webContents;
  const next = waitingCaptures(fresh);
  // Its document is ready, nothing has committed: only the new view tells it from the old one.
  fresh.loading = true;
  fresh.emit("dom-ready");
  show(manager, "a");
  time.now += 2_000;
  fresh.emit("did-stop-loading");
  await flush();
  assert.equal(next.calls.length, 1);
});

test("a page that commits on the view is captured at once, whatever became of the old page's capture, and that capture's end changes nothing", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  let clock = 1_000_000;
  const { manager, views } = setup({ maxViews: 1, now: () => clock });
  open(manager, "a");
  show(manager, "a");
  const contents = views[0].webContents;
  contents.commit("https://a.example/");
  const taken = waitingCaptures(contents);
  contents.emit("did-stop-loading");
  await flush();
  clock += 2_000;
  contents.commit("https://a.example/next");
  contents.emit("did-stop-loading");
  await flush();
  assert.equal(taken.calls.length, 2, "the new page does not wait behind the old page's capture");
  // The old page's capture answers while the new page's is under way.
  taken.answer(0, 5);
  await flush();
  clock += 2_000;
  contents.emit("did-stop-loading");
  await flush();
  assert.equal(taken.calls.length, 2, "the new page's capture is still the one in flight");
  taken.answer(1, 9);
  await flush();
  closeA(manager);
  assert.equal(await manager.still("a"), picture(9), "the old page's image is not kept");
});

test("the timer that lets go of a capture is gone once the capture has answered, its view is closed, or the manager is disposed", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const LIMIT = STILL_CAPTURE_LIMIT_MS;
  const live = new Map();
  const unreffed = new Set();
  const real = { set: globalThis.setTimeout, clear: globalThis.clearTimeout };
  globalThis.setTimeout = (fn, ms, ...rest) => {
    const id = real.set(fn, ms, ...rest);
    live.set(id, ms);
    const unref = id.unref?.bind(id);
    id.unref = () => (unreffed.add(id), unref?.());
    return id;
  };
  globalThis.clearTimeout = (id) => {
    live.delete(id);
    return real.clear(id);
  };
  const running = () => [...live.values()].filter((ms) => ms === LIMIT).length;
  try {
    let clock = 1_000_000;
    const { manager, views } = setup({ now: () => clock });
    open(manager, "a", "b");
    show(manager, "a");
    views[0].webContents.commit("https://a.example/");
    views[1].webContents.commit("https://b.example/");
    const a = waitingCaptures(views[0].webContents);
    views[0].webContents.emit("did-stop-loading");
    await flush();
    assert.equal(running(), 1, "a capture is waiting, and may be let go of");
    assert.equal(
      unreffed.has([...live.keys()].find((id) => live.get(id) === LIMIT)),
      true,
      "the timer does not keep the app running",
    );
    a.answer(0, 1);
    await flush();
    assert.equal(running(), 0, "it answered");
    clock += 2_000;
    views[0].webContents.emit("did-stop-loading");
    await flush();
    assert.equal(running(), 1);
    manager.close("a");
    assert.equal(running(), 0, "its view was closed with the capture still waiting");
    show(manager, "b");
    const b = waitingCaptures(views[1].webContents);
    views[1].webContents.emit("did-stop-loading");
    await flush();
    assert.equal(running(), 1);
    manager.dispose();
    assert.equal(running(), 0, "dispose closed the view with the capture still waiting");
    t.mock.timers.tick(LIMIT * 2);
    await flush();
    assert.equal(b.calls.length, 1, "and nothing is taken afterwards");
  } finally {
    globalThis.setTimeout = real.set;
    globalThis.clearTimeout = real.clear;
  }
});

test("the timers that renew a still end with the view: closing the shown tab and disposing leave none running", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const live = new Map();
  const real = { set: globalThis.setInterval, clear: globalThis.clearInterval };
  globalThis.setInterval = (fn, ms, ...rest) => {
    const id = real.set(fn, ms, ...rest);
    live.set(id, ms);
    return id;
  };
  globalThis.clearInterval = (id) => {
    live.delete(id);
    return real.clear(id);
  };
  const running = () => [...live.values()].filter((ms) => ms === 777).length;
  try {
    const { manager } = setup({ stillRefreshMs: 777, sweepMs: 999_999 });
    open(manager, "a", "b");
    show(manager, "a");
    assert.equal(running(), 1, "the shown page's still is renewed on a timer");
    manager.close("a");
    assert.equal(running(), 0, "its view went, and its timer with it");
    show(manager, "b");
    assert.equal(running(), 1);
    manager.dispose();
    assert.equal(running(), 0, "dispose ended it");
  } finally {
    globalThis.setInterval = real.set;
    globalThis.clearInterval = real.clear;
  }
});

test("a view hidden for ten minutes is closed by the sweep; the shown tab, a protected one and an agent's are not, and dispose ends the sweep", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let clock = 0;
  const keep = new Set(["c"]);
  const env = agentSetup({ now: () => clock, canEvict: (chat) => !keep.has(chat) });
  const { manager } = env;
  open(manager, "a", "b", "c", "d");
  await env.open("x", "https://x.example/");
  show(manager, "a");
  clock = 9 * 60_000 + 59_000;
  t.mock.timers.tick(30_000);
  for (const chat of ["a", "b", "c", "d"])
    assert.equal(manager.state(chat).evicted, undefined, chat);
  // `d` is shown and left again just before the ten minutes are up: its ten minutes start again.
  show(manager, "d");
  show(manager, "a");
  clock = 10 * 60_000;
  t.mock.timers.tick(30_000);
  assert.equal(manager.state("a").evicted, undefined, "on show");
  assert.equal(manager.state("b").evicted, true, "hidden for ten minutes");
  assert.equal(manager.state("c").evicted, undefined, "the app protects it");
  assert.equal(manager.state("d").evicted, undefined, "it was on show a moment ago");
  assert.equal(manager.state("x", "agent").page, "page", "an agent's tab has its own idle time");
  clock = 19 * 60_000 + 58_000;
  t.mock.timers.tick(30_000);
  assert.equal(manager.state("d").evicted, undefined);
  clock = 19 * 60_000 + 59_000;
  t.mock.timers.tick(30_000);
  assert.equal(manager.state("d").evicted, true);
  manager.dispose();
  clock += 60 * 60_000;
  keep.clear();
  t.mock.timers.tick(30_000 * 4);
  assert.equal(manager.liveViews(), 0, "dispose closed everything and nothing came back");
});

test("over the memory limit the sweep closes one view a time, the one used longest ago; the shown tab, a protected view and an agent's busy tab are not closed", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let held = 5;
  const asked = [];
  const keep = new Set(["p"]);
  const env = agentSetup({
    memoryBytes: (ids) => (asked.push([...ids].sort()), held),
    memoryLimitBytes: 4,
    canEvict: (chat) => !keep.has(chat),
  });
  const { manager, views, working } = env;
  open(manager, "p", "c", "d", "a", "b");
  await env.open("x", "https://x.example/");
  working.add("x");
  show(manager, "a");
  show(manager, "b");
  const ids = views.map((view) => view.webContents.getOSProcessId()).sort();
  t.mock.timers.tick(30_000);
  assert.deepEqual(asked[0], ids, "it asked about every web view's process");
  // `p` is protected, `b` is shown, `x` is busy: of the rest `c` and `d` were never shown, `a` was shown before `b`.
  const evicted = () =>
    ["p", "c", "d", "a", "b"].filter((chat) => manager.state(chat).evicted).join("");
  assert.equal(evicted(), "c", "one a sweep");
  t.mock.timers.tick(30_000);
  assert.equal(evicted(), "cd");
  t.mock.timers.tick(30_000);
  assert.equal(evicted(), "cda");
  t.mock.timers.tick(30_000 * 3);
  assert.equal(evicted(), "cda", "nothing else may go");
  assert.equal(manager.state("x", "agent").page, "page", "its chat is working");
  // The agent's chat stops working: now it may go, being the only one.
  working.delete("x");
  t.mock.timers.tick(30_000);
  assert.equal(manager.state("x", "agent").evicted, true);
  assert.deepEqual(env.drivers[0].gone, ["evicted"]);
  // Under the limit nothing more goes.
  held = 1;
  keep.clear();
  show(manager, "b");
  t.mock.timers.tick(30_000 * 3);
  assert.equal(manager.state("p").evicted, undefined);
  manager.dispose();
});

test("dispose ends the sweep and the stills' timers: nothing is read and nothing is taken afterwards", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let asked = 0;
  const { manager, views } = setup({
    memoryBytes: () => (asked++, 0),
    memoryLimitBytes: 1,
  });
  open(manager, "a");
  show(manager, "a");
  let captures = 0;
  views[0].webContents.capturePage = async () => (captures++, { isEmpty: () => true });
  t.mock.timers.tick(15_000);
  await flush();
  t.mock.timers.tick(15_000);
  await flush();
  assert.deepEqual(
    [asked, captures],
    [1, 2],
    "alive: the sweep looks, and the timer takes a still",
  );
  manager.dispose();
  t.mock.timers.tick(10 * 60_000);
  await flush();
  assert.deepEqual([asked, captures], [1, 2]);
});

test("the memory the web views may hold is a fifth of the Mac's, between 1.5 and 3 GiB", () => {
  const GiB = 1024 ** 3;
  assert.equal(viewMemoryLimit(4 * GiB), 1.5 * GiB);
  assert.equal(viewMemoryLimit(8 * GiB), 1.6 * GiB);
  assert.equal(viewMemoryLimit(12 * GiB), 2.4 * GiB);
  assert.equal(viewMemoryLimit(16 * GiB), 3 * GiB);
  assert.equal(viewMemoryLimit(128 * GiB), 3 * GiB);
});

/* ---------- A page's dialog and the lifecycle of the views (the cap, the sweeps, a page closed to save memory) ---------- */

/**
 * The closed page "a" loading again the way the pane does it (held back with `still: true`), committed at its own address, which is as far
 * as it gets before its scripts run: a dialog of its own raised now holds the page, so `dom-ready` cannot come. `win.on` is whether the
 * window is on screen.
 */
async function revivingRig(options = {}) {
  const win = { on: true };
  const env = await closedPage({ windowShown: () => win.on, ...options });
  const contents = reloadHeld(env.manager);
  contents.commit("https://a.example/", "Timetable");
  /** A dialog of the page. `answers` is what it was answered with, `destroyed` whether the page was already closed when it was. */
  const ask = (type = "confirm", extra = {}) => {
    const slot = { answers: [], destroyed: [] };
    env.manager.pageDialog(
      contents,
      raw(type, { origin: "https://a.example", ...extra }),
      (...args) => {
        slot.answers.push(args);
        slot.destroyed.push(contents.isDestroyed());
      },
    );
    return slot;
  };
  const sent = () => env.events.filter((event) => event.type === "dialog").map((e) => e.dialog);
  const closed = () =>
    env.events.filter((event) => event.type === "dialog-closed").map((e) => e.id);
  return { ...env, win, contents, ask, sent, closed };
}

test("a dialog of the closed page loading again behind its last view is shown (the tab is on show), holds the page, and answering lets the load go on to dom-ready", async () => {
  const r = await revivingRig();
  const { manager } = r;
  assert.equal(manager.state("a").reviving, true);
  const confirm = r.ask();
  assert.deepEqual(confirm.answers, [], "held for the person, not answered");
  assert.equal(r.sent().length, 1, "and the pane is sent the card");
  assert.equal(manager.state("a").reviving, true, "dom-ready cannot come while the page is held");
  // The pane holds the page's view back (`still`) and draws the card over the last view: neither is a reason to answer it.
  show(manager, "a", { still: true, cover: "page-dialog" });
  show(manager, "a", { still: true, cover: "floating" });
  show(manager, "a", { still: true, cover: "none" });
  assert.deepEqual(confirm.answers, []);
  assert.deepEqual(r.closed(), []);
  // A second dialog of the page, with the card up, is shown too and offers the checkbox.
  show(manager, "a", { still: true, cover: "page-dialog" });
  const second = r.ask("alert");
  assert.deepEqual(
    r.sent().map((dialog) => dialog.repeat),
    [false, true],
  );
  assert.equal(manager.answerDialog("a", r.sent()[0].id, true, false), true);
  assert.equal(manager.answerDialog("a", r.sent()[1].id, true, false), true);
  assert.deepEqual([confirm.answers, second.answers], [[[true, ""]], [[true, ""]]]);
  // The page is let go: its load goes on, and only its document being ready brings it back.
  assert.equal(manager.state("a").reviving, true);
  r.contents.emit("dom-ready");
  assert.equal(manager.state("a").reviving, undefined);
  assert.deepEqual(confirm.answers, [[true, ""]], "never answered twice");
});

test("the closed page's dialog is answered quietly, once, when the person is not looking at its tab: another chat shown, an app modal over the page, a window that is not on screen; the load goes on", async () => {
  for (const [name, away] of [
    ["another chat's tab is shown", (r) => show(r.manager, "b", { still: false })],
    ["an app modal is over the page", (r) => show(r.manager, "a", { still: true, cover: "modal" })],
    ["the window is minimized", (r) => (r.win.on = false)],
  ]) {
    const r = await revivingRig();
    away(r);
    const confirm = r.ask();
    assert.deepEqual(confirm.answers, [[false, ""]], name);
    assert.deepEqual(r.sent(), [], name);
    assert.deepEqual(r.closed(), [], name);
    r.contents.emit("dom-ready");
    assert.equal(r.manager.state("a").reviving, undefined, `${name}: the page is back`);
  }
});

test("Stop on the closed page's reload with its card up answers the page quietly before its view goes, once, takes the card away and puts the page back as it was", async () => {
  const r = await revivingRig();
  const confirm = r.ask();
  const [dialog] = r.sent();
  assert.deepEqual(confirm.answers, []);
  r.manager.stop("a");
  assert.deepEqual(confirm.answers, [[false, ""]], "once");
  assert.deepEqual(confirm.destroyed, [false], "answered while the page was still there");
  assert.deepEqual(r.closed(), [dialog.id]);
  assert.equal(r.manager.state("a").evicted, true);
  assert.equal(r.manager.viewOf("a"), null);
  assert.equal(
    r.manager.answerDialog("a", dialog.id, true, false),
    false,
    "a late answer is ignored",
  );
  assert.deepEqual(confirm.answers, [[false, ""]]);
});

test("Try Again on the closed page's failed reload takes whatever the page holds with it: one quiet answer, the card closed, and the page loads again", async () => {
  const r = await revivingRig();
  r.contents.loading = true;
  r.contents.emit("did-fail-load", {}, -106, "", "https://a.example/", true);
  r.contents.loading = false;
  assert.equal(r.manager.state("a").page, "offline");
  const confirm = r.ask();
  const [dialog] = r.sent();
  r.manager.reload("a");
  assert.equal(r.manager.state("a").reviving, true);
  navigation(r.contents, { url: "https://a.example/" });
  assert.deepEqual(confirm.answers, [[false, ""]], "once");
  assert.deepEqual(r.closed(), [dialog.id]);
  assert.equal(r.manager.answerDialog("a", dialog.id, true, false), false);
  assert.deepEqual(confirm.answers, [[false, ""]]);
});

/** A chat link's first page whose dialog waits for the pane (no viewport shows the tab), with the fake clock on and a long wait. */
function waitingRig(t, options = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const clock = { now: 0 };
  const r = dialogRig({ now: () => clock.now, dialogWaitMs: 60_000, ...options });
  r.manager.openUrl("a", "https://a.example/");
  const contents = r.manager.viewOf("a").webContents;
  contents.commit("https://a.example/");
  const held = r.ask(contents);
  assert.deepEqual(held.answers, [], "held for the pane");
  assert.deepEqual(r.sent(), [], "and not sent: the pane has not shown the tab");
  return { ...r, clock, contents, held };
}

test("a dialog that waits for the pane when the cap, the idle sweep or the memory sweep gives the view up is answered quietly once, never sent, and leaves no wait behind", async (t) => {
  for (const [name, options, give] of [
    ["the cap", { maxViews: 1 }, (r) => r.manager.openUrl("b", "https://b.example/")],
    [
      "the idle sweep",
      {},
      (r) => {
        r.clock.now = 10 * 60_000;
        t.mock.timers.tick(30_000);
      },
    ],
    [
      "the memory sweep",
      { memoryBytes: () => 5, memoryLimitBytes: 4 },
      () => t.mock.timers.tick(30_000),
    ],
  ]) {
    const r = waitingRig(t, options);
    give(r);
    assert.equal(r.manager.state("a").evicted, true, name);
    assert.deepEqual(r.held.answers, [[false, ""]], `${name}: answered, once`);
    assert.deepEqual(r.sent(), [], `${name}: the pane never heard of it`);
    assert.deepEqual(r.closed(), [], name);
    t.mock.timers.tick(120_000);
    assert.deepEqual(r.held.answers, [[false, ""]], `${name}: the wait ended with the view`);
    assert.equal(r.manager.answerDialog("a", "d1", true, false), false, name);
    r.manager.dispose();
    t.mock.timers.reset();
  }
});

test("the shown tab is not given up by the cap or the sweeps: its card stays, and its answer still works", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let clock = 0;
  const r = dialogRig({
    now: () => clock,
    maxViews: 1,
    memoryBytes: () => 5,
    memoryLimitBytes: 4,
  });
  const page = r.tab("a");
  r.show("a");
  const held = r.ask(page);
  r.tab("b");
  clock = 60 * 60_000;
  t.mock.timers.tick(30_000 * 3);
  assert.equal(r.manager.state("a").evicted, undefined);
  assert.deepEqual(held.answers, []);
  assert.deepEqual(r.closed(), []);
  assert.equal(r.manager.answerDialog("a", r.sent()[0].id, true, false), true);
  assert.deepEqual(held.answers, [[true, ""]]);
});

test("a view destroyed from outside while its page holds a dialog: the card closes with nothing answered (there is no page), and no wait is left", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const r = dialogRig();
  const shown = r.tab("a");
  r.show("a");
  const asked = r.ask(shown);
  const [dialog] = r.sent();
  // Not shown: another chat's tab, waiting for the pane.
  r.manager.openUrl("w", "https://w.example/");
  const waiting = r.manager.viewOf("w").webContents;
  waiting.commit("https://w.example/");
  const parked = r.ask(waiting);
  assert.deepEqual(parked.answers, []);
  // Electron destroys both views, and the manager finds out the next time it looks.
  shown.destroyed = true;
  waiting.destroyed = true;
  r.tab("c");
  assert.deepEqual(asked.answers, []);
  assert.deepEqual(parked.answers, []);
  assert.deepEqual(r.closed(), [dialog.id]);
  assert.equal(r.manager.answerDialog("a", dialog.id, true, false), false);
  t.mock.timers.tick(5_000);
  assert.deepEqual(
    [asked.answers, parked.answers],
    [[], []],
    "the wait of the one never sent ended too",
  );
});

test("sound and throttling do not depend on dialogs: a card up changes nothing for the shown page, and a hidden page is muted and throttled as it was", () => {
  const r = dialogRig();
  const page = r.tab("a");
  r.show("a");
  const before = [[...page.muteCalls], [...page.throttleCalls]];
  // (Made hidden, so it was told it may throttle at once; no person's view is ever told otherwise.)
  assert.deepEqual(before, [[true, false], [true]], "control: made muted, unmuted on show");
  const held = r.ask(page);
  r.show("a", { still: true, cover: "page-dialog" });
  assert.deepEqual([page.muteCalls, page.throttleCalls], before, "a card up");
  assert.equal(page.muted, false);
  r.manager.answerDialog("a", r.sent()[0].id, true, false);
  assert.deepEqual([page.muteCalls, page.throttleCalls], before, "answered");
  assert.deepEqual(held.answers, [[true, ""]]);
  // Another chat shown: this page is muted and may throttle, and its quiet dialog changes nothing on top of that.
  r.tab("b");
  r.show("b");
  const away = [[...page.muteCalls], [...page.throttleCalls]];
  assert.deepEqual(
    away,
    [[true, false, true], [true]],
    "muted again; already told it may throttle",
  );
  assert.deepEqual(r.ask(page).answers, [[false, ""]]);
  assert.deepEqual([page.muteCalls, page.throttleCalls], away, "a dialog it raised unseen");
});

test("a page held in a dialog is not captured by the 15-second timer or a page event, and the refresh goes on once it is answered", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let clock = 1_000_000;
  const r = dialogRig({ now: () => clock });
  const page = r.tab("a");
  let captures = 0;
  page.capturePage = async () => {
    captures++;
    return { isEmpty: () => false, toJPEG: () => new Uint8Array([captures]) };
  };
  r.show("a");
  page.emit("did-stop-loading");
  await flush();
  assert.equal(captures, 1, "control: on screen, a load that ended renews it");
  r.ask(page);
  clock += 5000;
  t.mock.timers.tick(15_000);
  page.emit("did-navigate-in-page", {}, "https://ferries.example/#a", true);
  page.emit("did-stop-loading");
  await flush();
  assert.equal(captures, 1, "nothing is taken of a page that is held");
  r.manager.answerDialog("a", r.sent()[0].id, true, false);
  clock += 5000;
  t.mock.timers.tick(15_000);
  await flush();
  assert.equal(captures, 2, "and the timer goes on after the answer");
});

test("the pane's ask for the still of a held page whose capture never answers is given the last view in time; the card was sent first, and its answer works", async () => {
  const r = dialogRig({ stillTimeoutMs: 20 });
  const page = r.tab("a");
  r.show("a");
  page.capturePage = async () => ({ isEmpty: () => false, toJPEG: () => new Uint8Array([9, 9]) });
  const last = await r.manager.still("a");
  assert.match(last, /^data:image\/jpeg;base64,/);
  // Now the page is frozen in its dialog, and nothing is answered to a capture.
  page.capturePage = () => new Promise(() => {});
  const held = r.ask(page);
  assert.equal(r.sent().length, 1, "the card did not wait for any image");
  const started = Date.now();
  assert.equal(await r.manager.still("a"), last, "the last view, when the capture does not come");
  assert.ok(Date.now() - started < 1000, "and not after a long wait");
  assert.equal(r.manager.answerDialog("a", r.sent()[0].id, true, false), true);
  assert.deepEqual(held.answers, [[true, ""]]);
  // A page that had no last view gives none, and does not hang either.
  const bare = r.tab("c");
  r.show("c");
  bare.capturePage = () => new Promise(() => {});
  bare.emit("did-navigate", {}, "https://ferries.example/next", 200);
  assert.equal(await r.manager.still("c"), null);
});

/* ---------- Links to other apps and certificates (2026-12-11) ---------- */

test("a link to another app is asked on JAI's card after the person's press; on its own it is refused", () => {
  const r = dialogRig({ appForLink: (link) => (link.startsWith("mailto:") ? "Mail" : "") });
  const contents = r.tab();
  r.show();
  const session = r.sessions.get("persist:jai-browser");
  const ask = (link) => {
    const slot = { granted: "unset" };
    session.handlers.request(contents, "openExternal", (value) => (slot.granted = value), {
      externalURL: link,
    });
    return slot;
  };
  // On its own: refused, and the person is told.
  const alone = ask("mailto:bookings@ferries.example");
  assert.equal(alone.granted, false);
  assert.equal(notices(r.events).at(-1).text, "ferries.example tried to open Mail on its own.");
  // After their press: JAI's card, naming the app and the link.
  contents.emit("before-mouse-event", { preventDefault() {} }, { type: "mouseDown", x: 1, y: 1 });
  const mail = ask("mailto:bookings@ferries.example");
  const card = r.sent().at(-1);
  assert.deepEqual(
    [card.type, card.app, card.message],
    ["app", "Mail", "mailto:bookings@ferries.example"],
  );
  assert.equal(card.repeat, false, "JAI's own question never offers the checkbox");
  assert.equal(mail.granted, "unset", "nothing opens before the answer");
  assert.equal(r.manager.answerDialog("chat", card.id, true, false), true);
  assert.equal(mail.granted, true);
  // A scheme that runs or reads things, or reaches into the Mac, is never handed on.
  for (const link of [
    "javascript:alert(1)",
    "file:///etc/passwd",
    "https://example.com/",
    "smb://server/share",
    "x-apple.systempreferences:com.apple.preference.security",
  ])
    assert.equal(ask(link).granted, false);
});

test("a site asking for a certificate gets the one the person chose on the card, and the same one again without asking", () => {
  const r = dialogRig();
  const contents = r.tab();
  r.show();
  const list = [
    {
      subjectName: "Nick · Acme Corp",
      issuerName: "Acme Device CA",
      validExpiry: 1804032000,
      fingerprint: "sha256/a",
    },
    {
      subjectName: "nick@acme.com",
      issuerName: "Acme User CA",
      validExpiry: 1786060800,
      fingerprint: "sha256/b",
    },
  ];
  const choose = () => {
    const slot = { given: "unset" };
    r.manager.chooseClientCertificate(
      { preventDefault() {} },
      contents,
      "https://vpn.acme.com/",
      list,
      (...args) => (slot.given = args),
    );
    return slot;
  };
  const first = choose();
  const card = r.sent().at(-1);
  assert.equal(card.type, "certificate");
  assert.deepEqual(
    card.certificates.map((c) => c.subject),
    ["Nick · Acme Corp", "nick@acme.com"],
  );
  assert.equal(card.source.host, "vpn.acme.com");
  r.manager.answerDialog("chat", card.id, true, false, 1);
  assert.deepEqual(first.given, [list[1]]);
  const again = choose();
  assert.deepEqual(again.given, [list[1]], "kept for the host");
  // Cancel gives none.
  const other = { given: "unset" };
  r.manager.chooseClientCertificate(
    { preventDefault() {} },
    contents,
    "https://mail.acme.com/",
    list,
    (...args) => (other.given = args),
  );
  r.manager.answerDialog("chat", r.sent().at(-1).id, false, false);
  assert.deepEqual(other.given, []);
});

test("Continue to the site accepts the page's invalid certificate for its host until JAI quits, and loads the page", () => {
  const r = dialogRig();
  const contents = r.tab("chat", "https://ferries.example/");
  const tabId = r.manager.shown?.()?.tabId ?? r.manager.tabs()[0].tabId;
  const answer = () => {
    let accepted = "unset";
    r.manager.answerCertificateError(
      { preventDefault() {} },
      contents,
      "https://intranet.example/",
      true,
      (value) => (accepted = value),
      { fingerprint: "sha256/x" },
    );
    return accepted;
  };
  assert.equal(answer(), false);
  contents.emit(
    "did-fail-load",
    {},
    -202,
    "ERR_CERT_AUTHORITY_INVALID",
    "https://intranet.example/",
    true,
  );
  assert.equal(r.manager.state("chat", tabId).page, "certificate");
  r.manager.proceed("chat", tabId);
  assert.equal(contents.loads.at(-1), "https://intranet.example/");
  assert.equal(answer(), true);
  // Another certificate for the host is not the one they went past.
  let other = "unset";
  r.manager.answerCertificateError(
    { preventDefault() {} },
    contents,
    "https://intranet.example/",
    true,
    (value) => (other = value),
    { fingerprint: "sha256/y" },
  );
  assert.equal(other, false);
});

test("a pop-up tab given up to save memory stays a tab with Reload, and the pane is not moved", async () => {
  const { manager, views, events } = setup({ byId: true, maxViews: 2 });
  manager.openUrl("c", "https://example.com/");
  const opener = manager.tabs()[0].tabId;
  press(views[0].webContents);
  views[0].webContents
    .openHandler({ url: "https://accounts.example.org/", disposition: "new-window" })
    .createWindow({});
  const popup = manager.tabs().find((state) => state.tabId !== opener).tabId;
  const shows = events.filter((event) => event.type === "show").length;
  // Two more pages of the person's: the cap gives a page up (the pop-up's, as its opener is kept for it).
  manager.go("c", "https://three.example/", null);
  manager.go("c", "https://four.example/", null);
  assert.ok(
    manager.tabs().some((state) => state.tabId === popup),
    "the pop-up's tab is still there",
  );
  assert.equal(
    events.filter((event) => event.type === "show").length,
    shows,
    "nothing moved the pane",
  );
  assert.equal(
    events.filter((event) => event.type === "closed" && event.tabId === popup).length,
    0,
  );
});

test("one press opens one pop-up: the next needs another press, and the pop-up starts with none of its own", async () => {
  const { manager, views } = setup({ byId: true });
  manager.openUrl("c", "https://example.com/");
  const contents = views[0].webContents;
  press(contents);
  assert.equal(
    contents.openHandler({ url: "https://a.example/", disposition: "new-window" }).action,
    "allow",
  );
  assert.equal(
    contents.openHandler({ url: "https://b.example/", disposition: "new-window" }).action,
    "deny",
  );
  press(contents);
  const made = contents.openHandler({ url: "https://c.example/", disposition: "new-window" });
  made.createWindow({});
  const child = views.at(-1).webContents;
  assert.equal(
    child.openHandler({ url: "https://d.example/", disposition: "new-window" }).action,
    "deny",
  );
});

test("the certificate card takes only a certificate it listed, and Cancel gives none", () => {
  const r = dialogRig();
  const contents = r.tab();
  r.show();
  const list = Array.from({ length: 22 }, (_, i) => ({
    subjectName: `c${i}`,
    fingerprint: `f${i}`,
  }));
  const ask = (url) => {
    const slot = { given: "unset" };
    r.manager.chooseClientCertificate(
      { preventDefault() {} },
      contents,
      url,
      list,
      (...args) => (slot.given = args),
    );
    return slot;
  };
  const far = ask("https://a.example/");
  assert.equal(r.sent().at(-1).certificates.length, 20);
  r.manager.answerDialog("chat", r.sent().at(-1).id, true, false, 21);
  assert.deepEqual(far.given, [], "one it never showed: none");
  const cancel = ask("https://b.example/");
  r.manager.answerDialog("chat", r.sent().at(-1).id, false, false);
  assert.deepEqual(cancel.given, [], "Cancel: none, and no undefined passed");
});

/* ---------- A tab drawn as a device ---------- */

const PANE_AREA = { x: 10, y: 20, width: 420, height: 800 };

const onShow = (manager, tabId, rect = PANE_AREA) =>
  manager.setViewport({
    chatId: "c",
    tabId,
    rect,
    radius: 12,
    ground: "#ffffff",
    hairline: "#eeeeee",
    visible: true,
    still: false,
  });

test("a tab drawn as a device has its view where the device fits in the pane, and gets the whole pane back", () => {
  const { manager, views, events } = setup({ byId: true });
  manager.openUrl("c", "https://example.com/");
  const tabId = manager.tabs()[0].tabId;
  onShow(manager, tabId);
  assert.deepEqual(views[0].bounds, PANE_AREA);
  // A phone smaller than the pane: centred, at actual size.
  assert.equal(manager.setDevice("c", tabId, { id: "iphone-18-pro" }), true);
  assert.deepEqual(views[0].bounds, { x: 19, y: 63, width: 402, height: 714 });
  assert.deepEqual(last(events).device, { id: "iphone-18-pro" });
  // A computer wider than the pane: its width decides.
  manager.setDevice("c", tabId, { id: "laptop" });
  assert.deepEqual(views[0].bounds, { x: 10, y: 288, width: 420, height: 263 });
  // A very tall size: scaled until the whole of it is in the pane.
  manager.setDevice("c", tabId, { width: 402, height: 8192 });
  assert.deepEqual(views[0].bounds, { x: 200, y: 20, width: 39, height: 800 });
  // The pane is resized: the view follows the fit, not the pane.
  onShow(manager, tabId, { x: 10, y: 20, width: 900, height: 800 });
  assert.deepEqual(views[0].bounds, { x: 440, y: 20, width: 39, height: 800 });
  assert.equal(manager.setDevice("c", tabId, null), true);
  assert.deepEqual(views[0].bounds, { x: 10, y: 20, width: 900, height: 800 });
  assert.equal("device" in last(events), false);
});

test("a row of the Device Size menu: a preset, the pane, and Custom from the size the tab has now", () => {
  const { manager, events } = setup({ byId: true });
  manager.openUrl("c", "https://example.com/");
  const tabId = manager.tabs()[0].tabId;
  onShow(manager, tabId);
  assert.equal(manager.device("c", tabId), null);
  assert.equal(manager.pickDevice("c", tabId, "custom"), true);
  assert.deepEqual(manager.device("c", tabId), {
    width: PANE_AREA.width,
    height: PANE_AREA.height,
  });
  assert.equal(manager.pickDevice("c", tabId, "iphone-18-pro"), true);
  assert.equal(manager.pickDevice("c", tabId, "custom"), true);
  assert.deepEqual(last(events).device, { width: 402, height: 714 });
  assert.equal(manager.pickShownDevice("ipad"), true);
  assert.deepEqual(manager.device("c", tabId), { id: "ipad" });
  assert.equal(manager.pickDevice("c", tabId, "pane"), true);
  assert.equal(manager.device("c", tabId), null);
  assert.equal(manager.pickDevice("c", tabId, "nokia"), false);
  assert.equal(manager.pickDevice("c", "t99", "ipad"), false);
  assert.equal(manager.device("c", "t99"), undefined);
});

test("a device that is not one, or a tab that is not there, changes nothing", () => {
  const { manager, views } = setup({ byId: true });
  manager.openUrl("c", "https://example.com/");
  const tabId = manager.tabs()[0].tabId;
  onShow(manager, tabId);
  for (const choice of [{ width: 50, height: 400 }, { id: "nokia" }, "iphone-18-pro", undefined])
    assert.equal(manager.setDevice("c", tabId, choice), false, JSON.stringify(choice));
  assert.equal(manager.setDevice("c", "t99", { id: "ipad" }), false);
  assert.equal(manager.setDevice("other", tabId, { id: "ipad" }), false);
  assert.deepEqual(views[0].bounds, PANE_AREA);
});

test("a device that leaves the pane's bottom corners uncovered has none drawn over it", () => {
  const asked = [];
  const { manager } = setup({ byId: true, corners: (wanted) => asked.push(wanted) });
  manager.openUrl("c", "https://example.com/");
  const tabId = manager.tabs()[0].tabId;
  onShow(manager, tabId);
  assert.ok(asked.at(-1), "the pane's own size covers them");
  manager.setDevice("c", tabId, { id: "iphone-18-pro" });
  assert.equal(asked.at(-1), null);
  // As wide as the pane and down to its bottom: covered again.
  manager.setDevice("c", tabId, { width: 420, height: 800 });
  assert.ok(asked.at(-1));
});

test("the pane is told where the device's view is in its own pixels, also under the app's zoom and behind a still", () => {
  const { manager, views, events } = setup({ byId: true, zoomFactor: () => 1.25 });
  manager.openUrl("c", "https://example.com/");
  const tabId = manager.tabs()[0].tabId;
  onShow(manager, tabId);
  manager.setDevice("c", tabId, { id: "iphone-18-pro" });
  assert.deepEqual(views[0].bounds, { x: 74, y: 168, width: 402, height: 714 });
  const box = {
    x: 74 / 1.25 - 10,
    y: 168 / 1.25 - 20,
    width: 402 / 1.25,
    height: 714 / 1.25,
    scale: 1,
  };
  assert.deepEqual(last(events).box, box);
  manager.setViewport({ chatId: "c", tabId, rect: PANE_AREA, visible: true, still: true });
  assert.deepEqual(last(events).box, box, "the still stands where the view was");
  manager.setDevice("c", tabId, null);
  assert.equal("box" in last(events), false);
});

/* ---------- The person's device, on the view's debugger ---------- */

const sent = (view, from = 0) =>
  view.webContents.debugger.commands.slice(from).map(([method, params]) => [method, params]);
const metrics = (view) =>
  sent(view).filter(([method]) => method === "Emulation.setDeviceMetricsOverride");
const commit = (view) => view.webContents.emit("did-navigate", {}, view.webContents.getURL(), 200);

function shownPage(options = {}) {
  const env = setup({ byId: true, ...options });
  env.manager.openUrl("c", "https://example.com/");
  const [tab] = env.manager.tabs();
  commit(env.views[0]);
  onShow(env.manager, tab.tabId);
  return { ...env, tabId: tab.tabId, view: env.views[0] };
}

test("a person's device is told to their page, at the scale it is shown, and taken off again", async () => {
  const { manager, view, tabId, events } = shownPage();
  assert.equal(view.webContents.debugger.isAttached(), false, "no device, no debugger");
  manager.setDevice("c", tabId, { id: "iphone-18-pro" });
  await flush();
  assert.equal(view.webContents.debugger.isAttached(), true);
  assert.deepEqual(
    sent(view).map(([method]) => method),
    [
      "Emulation.setDeviceMetricsOverride",
      "Emulation.setTouchEmulationEnabled",
      "Emulation.setUserAgentOverride",
    ],
  );
  assert.equal(metrics(view).at(-1)[1].scale, 1);
  assert.equal(last(events).reload, true, "the page was loaded as the Mac");
  commit(view);
  assert.equal("reload" in last(events), false);

  // A shorter pane: the same device at another scale.
  onShow(manager, tabId, { x: 10, y: 20, width: 420, height: 357 });
  await flush();
  assert.equal(metrics(view).at(-1)[1].scale, 0.5);
  const count = view.webContents.debugger.commands.length;
  onShow(manager, tabId, { x: 10, y: 20, width: 420, height: 357 });
  await flush();
  assert.equal(
    view.webContents.debugger.commands.length,
    count,
    "the same layout is not sent again",
  );

  manager.setDevice("c", tabId, null);
  await flush();
  assert.deepEqual(
    sent(view, count).map(([method]) => method),
    [
      "Emulation.clearDeviceMetricsOverride",
      "Emulation.setTouchEmulationEnabled",
      "Emulation.setUserAgentOverride",
    ],
  );
  assert.equal(view.webContents.debugger.isAttached(), false);
});

test("a device taken off while it is being told sends the page nothing more of it", async () => {
  const { manager, view, tabId } = shownPage();
  const debug = view.webContents.debugger;
  const send = debug.sendCommand.bind(debug);
  let answer;
  debug.sendCommand = (...args) => {
    debug.sendCommand = send;
    send(...args);
    return new Promise((resolve) => (answer = resolve));
  };
  manager.setDevice("c", tabId, { id: "iphone-18-pro" });
  await flush();
  manager.setDevice("c", tabId, null);
  answer({});
  await flush();
  assert.deepEqual(
    sent(view).map(([method]) => method),
    [
      "Emulation.setDeviceMetricsOverride",
      "Emulation.clearDeviceMetricsOverride",
      "Emulation.setTouchEmulationEnabled",
      "Emulation.setUserAgentOverride",
    ],
  );
  assert.deepEqual(sent(view)[2][1].enabled, false);
});

test("a debugger that was taken from outside is attached again, and the device told again", async () => {
  const { manager, view, tabId } = shownPage();
  manager.setDevice("c", tabId, { id: "ipad" });
  await flush();
  view.webContents.debugger.detach();
  view.webContents.debugger.emit("detach", {}, "target closed");
  const before = metrics(view).length;
  commit(view);
  await flush();
  assert.equal(view.webContents.debugger.isAttached(), true);
  assert.equal(metrics(view).length, before + 1);
});

test("a page closed to save memory comes back as its device: a blank page takes it before the page is asked for", async () => {
  const { manager, views, tabId } = shownPage();
  manager.setDevice("c", tabId, { id: "iphone-18-pro" });
  await flush();
  // Enough pages shown after it that this one is the one given up.
  for (let n = 0; n < MAX_VIEWS; n++) {
    const { tabId: next } = manager.openUrl("c", `https://example.com/${n}`);
    onShow(manager, next);
  }
  const made = views.length;
  assert.equal(manager.viewOf(tabId), null, "given up");
  manager.reload("c", tabId);
  const revived = views[made];
  // The blank page's end of loading is not the person's Stop: the tab stays as it is coming back.
  revived.webContents.emit("did-stop-loading");
  assert.equal(manager.viewOf(tabId), revived);
  await flush();
  await flush();
  assert.deepEqual(revived.webContents.loads, ["about:blank", "https://example.com/"]);
  assert.equal(metrics(revived).length, 1);
});

test("a page an agent brings back takes its device on a blank page before it is asked for", async () => {
  const env = agentSetup();
  await env.open("a", "https://a.example/");
  env.drivers[0].port.resize({ id: "iphone-18-pro" });
  for (const chat of ["b", "c", "d"]) await env.open(chat, `https://${chat}.example/`);
  assert.equal(env.manager.state("a", "agent").evicted, true);
  const made = env.views.length;
  // The seat and its driver stay; the real driver's next call asks for the page it had.
  await env.drivers[0].port.ready({ page: true });
  await flush();
  const contents = env.views[made].webContents;
  assert.deepEqual(contents.loads, ["about:blank", "https://a.example/"]);
  const agents = contents.debugger.commands.find(
    ([method]) => method === "Emulation.setUserAgentOverride",
  );
  assert.match(agents[1].userAgent, /iPhone/);
  assert.equal(
    contents.debugger.isAttached(),
    false,
    "the hold is let go once the page has loaded",
  );
});

test("a page brought back for an agent that leaves while it loads keeps the person's device on it", async (t) => {
  const env = agentSetup({
    byId: true,
    maxViews: 1,
    rootChatId: (id) => (id === "helper" ? "a" : id),
  });
  // The person's own tab, drawn as a phone, then given up for another page of theirs.
  env.manager.openUrl("a", "https://a.example/");
  const [{ tabId }] = env.manager.tabs();
  env.views[0].webContents.emit("did-navigate", {}, "https://a.example/", 200);
  env.manager.setDevice("a", tabId, { id: "iphone-18-pro" });
  await flush();
  env.manager.openUrl("b", "https://b.example/");
  assert.equal(env.manager.tabs()[0].evicted, true);
  // An agent brings it back, and the page's load stays under way.
  let loaded;
  let contents;
  const load = FakeContents.prototype.loadURL;
  t.mock.method(FakeContents.prototype, "loadURL", function (url) {
    const done = load.call(this, url);
    if (url !== "https://a.example/") return done;
    contents = this;
    return new Promise((resolve) => (loaded = resolve));
  });
  await env.manager.agent("helper", new AbortController().signal).read({ tab: tabId });
  const ready = env.drivers.at(-1).port.ready({ page: true });
  await flush();
  contents.emit("did-navigate", {}, "https://a.example/", 200);
  await ready;
  env.manager.releaseChats(["helper"]);
  await flush();
  assert.equal(contents.debugger.isAttached(), true, "the person's device holds it");
  loaded();
  await flush();
  assert.equal(contents.debugger.isAttached(), true, "and still does once the page has loaded");
});

test("a tab whose page is not asked for yet, while its device is told, says it is loading, and Stop keeps it from being asked for", async () => {
  for (const stopped of [false, true]) {
    const { manager, views } = setup({ byId: true });
    const { tabId } = manager.newTab("c");
    manager.setDevice("c", tabId, { id: "iphone-18-pro" });
    manager.load(tabId, "https://example.com/");
    const view = views.at(-1);
    // The blank page is done, and the device is being told: nothing is loading, and the page is not there either.
    assert.deepEqual(view.webContents.loads, ["about:blank"]);
    assert.equal(manager.state("c", tabId).page, "loading");
    if (stopped) {
      manager.stop("c", tabId);
      assert.notEqual(manager.state("c", tabId).page, "loading");
    }
    await flush();
    await flush();
    assert.deepEqual(
      view.webContents.loads,
      stopped ? ["about:blank"] : ["about:blank", "https://example.com/"],
    );
  }
});
