import test from "node:test";
import assert from "node:assert/strict";
import {
  AGENT_QUIET_MS,
  CHOOSER_PERSON_MS,
  acceptFilters,
  createChooser,
  openFilesSheet,
} from "../src/browser-chooser.ts";

// A file chooser the person causes in an agent's tab (src/browser-chooser.ts). The debugger keeps turning every chooser into an event, so no
// native panel can open from the page; this decides, from facts the main process holds, whether the person caused the one that came, and
// then has them choose in a sheet of the app's window and hands the files to the input. Nothing here opens a real panel: the sheet is a
// stand-in, and the DevTools commands are recorded.

const FILE = "/Users/me/Documents/cv.pdf";

/** A chooser over stand-ins. `state` is what the manager would answer; `answers` what the page's debugger answers. */
function rig({
  files = [FILE],
  attributes = ["type", "file", "id", "up"],
  hold = false,
  sheet = null,
  commandMs,
  second = null,
} = {}) {
  const state = { now: 1_000_000, idle: true, shown: true, page: 1 };
  const sent = [];
  const sheets = [];
  const refused = [];
  const occupied = [];
  const release = { sheet: null, describe: null };
  // What `DOM.describeNode` says of the node, by call: the first is when the event came, the second after the sheet.
  const described = [];
  const answers = {
    "DOM.resolveNode": async ({ backendNodeId }) => ({
      object: { objectId: `obj-${backendNodeId}` },
    }),
    "DOM.describeNode": async () => {
      described.push(true);
      return {
        node: {
          nodeName: "INPUT",
          attributes: described.length > 1 && second ? second : attributes,
        },
      };
    },
    "DOM.setFileInputFiles": async () => ({}),
    "Runtime.releaseObject": async () => ({}),
  };
  const chooser = createChooser({
    now: () => state.now,
    idle: () => state.idle,
    shown: () => state.shown,
    page: () => state.page,
    occupied: () => occupied.push(state.now),
    ...(commandMs ? { commandMs } : {}),
    send: async (method, params, sessionId) => {
      sent.push({ method, params, sessionId });
      if (method === "DOM.describeNode" && release.describe) await release.describe;
      return answers[method](params, sessionId);
    },
    chooseFiles: async (request) => {
      sheets.push(request);
      if (sheet) return sheet(request);
      if (hold) await new Promise((resolve) => (release.sheet = resolve));
      return typeof files === "function" ? files() : files;
    },
  });
  /** The person pressed, and the page asks for a chooser `after` ms later. */
  const ask = (event = { mode: "selectSingle", backendNodeId: 7 }, sessionId = undefined) =>
    chooser.offer(event, sessionId, (plain) => refused.push({ event, plain: plain === true }));
  const pressed = (after = 0) => {
    chooser.person();
    state.now += after;
  };
  return { chooser, state, sent, sheets, refused, occupied, answers, release, ask, pressed };
}

const settings = (r) => r.sent.filter((c) => c.method === "DOM.setFileInputFiles");

test("the person's press, then a chooser from the page: the sheet opens, and the files they choose go to the input", async () => {
  const r = rig();
  r.pressed(40);
  const taken = r.ask({ mode: "selectSingle", backendNodeId: 7 });
  assert.ok(taken, "the chooser is taken");
  await taken;
  assert.deepEqual(r.sheets, [{ multiple: false, accept: "" }]);
  // The node is held by the object the page's own session made of it, not by the number (a number means another node once the frame
  // holds another document); it is looked at again after the sheet, and only then are the files put in it.
  assert.deepEqual(r.sent, [
    { method: "DOM.resolveNode", params: { backendNodeId: 7 }, sessionId: undefined },
    { method: "DOM.describeNode", params: { objectId: "obj-7" }, sessionId: undefined },
    { method: "DOM.describeNode", params: { objectId: "obj-7" }, sessionId: undefined },
    {
      method: "DOM.setFileInputFiles",
      params: { files: [FILE], objectId: "obj-7" },
      sessionId: undefined,
    },
  ]);
  assert.deepEqual(r.refused, [], "the agent is told nothing: it was not asked for");
});

test("the sheet is told whether the input takes several files and what it accepts; the commands go to the frame's own session", async () => {
  const r = rig({
    attributes: ["type", "file", "multiple", "", "accept", "image/*,.pdf", "id", "up"],
    files: ["/a/1.png", "/a/2.png"],
  });
  r.pressed();
  await r.ask({ mode: "selectMultiple", backendNodeId: 9 }, "frame-session");
  assert.deepEqual(r.sheets, [{ multiple: true, accept: "image/*,.pdf" }]);
  assert.ok(
    r.sent.every((c) => c.sessionId === "frame-session"),
    "every command goes to the frame's own session",
  );
  assert.deepEqual(
    r.sent.map((c) => c.method),
    ["DOM.resolveNode", "DOM.describeNode", "DOM.describeNode", "DOM.setFileInputFiles"],
  );
  assert.deepEqual(settings(r)[0].params.files, ["/a/1.png", "/a/2.png"]);
});

test("the person's press counts for one second, and the chooser it opened is the only one", async () => {
  const r = rig();
  r.pressed(CHOOSER_PERSON_MS);
  const exact = r.ask();
  assert.ok(exact, "exactly a second after: still theirs");
  await exact;
  const late = rig();
  late.pressed(CHOOSER_PERSON_MS + 1);
  assert.equal(late.ask(), null, "a moment later: not");
  const never = rig();
  assert.equal(never.ask(), null, "no press of theirs at all: the page asked on its own");
  assert.deepEqual(late.sheets.concat(never.sheets), []);
});

test("the agent's input keeps a chooser from being the person's for as long as the page may still be activated by it", async () => {
  const r = rig();
  r.chooser.agent();
  r.state.now += AGENT_QUIET_MS - 1;
  r.pressed();
  // An agent click 5 s ago may still let a page script open a chooser: the pane is told, no sheet, and the agent hears nothing of it.
  await r.ask();
  assert.equal(r.occupied.length, 1);
  assert.deepEqual(r.sheets, []);
  assert.deepEqual(r.refused, []);
  const quiet = rig();
  quiet.chooser.agent();
  quiet.state.now += AGENT_QUIET_MS;
  quiet.pressed();
  const taken = quiet.ask();
  await taken;
  assert.equal(quiet.sheets.length, 1, "after that it cannot");
  assert.deepEqual(quiet.occupied, []);
  assert.ok(AGENT_QUIET_MS > 5_000, "Blink's transient activation lasts 5 s: more than that");
});

test("while a call runs or its input is on its way, and when the tab is not on show or the app is not the active window, the chooser is just passed on", async () => {
  const busy = rig();
  busy.pressed();
  busy.state.idle = false;
  assert.equal(busy.ask(), null);
  assert.deepEqual(busy.occupied, []);
  assert.deepEqual(busy.sheets, []);
  const away = rig();
  away.pressed();
  away.state.shown = false;
  assert.equal(away.ask(), null);
  assert.deepEqual(away.occupied, []);
  assert.deepEqual(away.sheets, []);
});

test("a chooser with no input behind it (a file picker of the page's script) is not opened for the person", () => {
  const r = rig();
  r.pressed();
  assert.equal(r.ask({ mode: "selectSingle" }), null);
  assert.deepEqual(r.sent, []);
});

test("a folder input stays refused, and the agent is told as before; so does a page the debugger cannot describe", async () => {
  const folder = rig({ attributes: ["type", "file", "webkitdirectory", "", "id", "up"] });
  folder.pressed();
  await folder.ask();
  assert.deepEqual(folder.sheets, []);
  assert.deepEqual(
    folder.refused.map((r) => r.plain),
    [true],
    "passed on, so the session notes it, and says plainly that it is not available",
  );
  assert.deepEqual(settings(folder), []);

  const broken = rig();
  broken.answers["DOM.describeNode"] = async () => {
    throw new Error("No node with given id found");
  };
  broken.pressed();
  await broken.ask();
  assert.deepEqual(
    broken.refused.map((r) => r.plain),
    [false],
    "an ordinary note: the person may press again",
  );
  assert.deepEqual(broken.sheets, []);
});

test("what changes while the node is described is looked at again: input of the agent's is told to the pane, a call that began keeps the agent's note, and the tab leaving the pane or the page being replaced is only refused", async () => {
  for (const [why, change, shown] of [
    ["a call began", (r) => (r.state.idle = false), "refused"],
    ["the agent sent input", (r) => r.chooser.agent(), "busy"],
    ["the tab left the pane", (r) => (r.state.shown = false), "refused"],
    ["the page was replaced", (r) => (r.state.page = 2), "refused"],
  ]) {
    const r = rig();
    let letGo;
    r.release.describe = new Promise((resolve) => (letGo = resolve));
    r.pressed();
    const taken = r.ask();
    change(r);
    letGo();
    await taken;
    assert.deepEqual(r.sheets, [], why);
    assert.equal(r.refused.length, shown === "refused" ? 1 : 0, `${why}: passed on or not`);
    assert.equal(r.occupied.length, shown === "busy" ? 1 : 0, `${why}: the pane is told or not`);
  }
});

test("one sheet at a time: a second chooser while it is open is refused; after it closes the next one is taken", async () => {
  const r = rig({ hold: true });
  r.pressed();
  const first = r.ask({ mode: "selectSingle", backendNodeId: 1 });
  await new Promise((resolve) => setImmediate(resolve));
  r.pressed();
  assert.equal(r.ask({ mode: "selectSingle", backendNodeId: 2 }), null, "the sheet is open");
  r.release.sheet();
  await first;
  r.pressed();
  r.release.sheet = null;
  const next = r.ask({ mode: "selectSingle", backendNodeId: 3 });
  assert.ok(next, "free again");
  await new Promise((resolve) => setImmediate(resolve));
  r.release.sheet();
  await next;
  assert.deepEqual(
    settings(r).map((c) => c.params.objectId),
    ["obj-1", "obj-3"],
  );
});

test("cancelling the sheet sends nothing: the input keeps what it had; a page that is gone by then gets nothing", async () => {
  for (const files of [null, []]) {
    const r = rig({ files });
    r.pressed();
    await r.ask();
    assert.equal(r.sheets.length, 1);
    assert.deepEqual(settings(r), [], "cancelled");
    assert.deepEqual(r.refused, [], "and the agent is not told of it");
  }
  const gone = rig({ hold: true });
  gone.pressed();
  const taken = gone.ask();
  await new Promise((resolve) => setImmediate(resolve));
  gone.state.page = 2;
  gone.release.sheet();
  await taken;
  assert.deepEqual(settings(gone), [], "the person chose for a page that is not there any more");
});

test("a sheet or an input that fails is not an error that reaches anyone, and the next chooser is still taken", async () => {
  const unhandled = [];
  const hear = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", hear);
  try {
    const sheetFails = rig({
      sheet: async () => {
        throw new Error("no window");
      },
    });
    sheetFails.pressed();
    await sheetFails.ask();
    assert.deepEqual(settings(sheetFails), []);
    sheetFails.pressed();
    assert.ok(sheetFails.ask(), "the sheet is not left marked open");
    const setFails = rig();
    setFails.answers["DOM.setFileInputFiles"] = async () => {
      throw new Error("No node with given id found");
    };
    setFails.pressed();
    await setFails.ask();
    assert.deepEqual(
      setFails.refused,
      [],
      "the person's choice failed to land: not the agent's to hear",
    );
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off("unhandledRejection", hear);
  }
  assert.deepEqual(unhandled, []);
});

test("a frame that holds another document when the sheet closes gets no file: the node is looked at again by the object that was made of it, and nothing is sent if that fails", async () => {
  const r = rig({ hold: true });
  r.pressed();
  const taken = r.ask();
  await new Promise((resolve) => setImmediate(resolve));
  // The frame went to another site while the sheet was open: its objects (and the context they were made in) are gone.
  r.answers["DOM.describeNode"] = async () => {
    throw new Error("Cannot find context with specified id");
  };
  r.release.sheet();
  await taken;
  assert.deepEqual(settings(r), [], "no path is sent anywhere");
  assert.ok(
    !r.sent.some((c) => c.method === "Runtime.releaseObject"),
    "nothing is released: an object goes with its document",
  );
  assert.deepEqual(r.refused, [], "the person chose; the agent is not told");
});

test("an input that is not a file input any more, or has become a folder input, when the sheet closes gets no file", async () => {
  for (const second of [
    ["type", "text", "id", "up"],
    ["type", "file", "webkitdirectory", "", "id", "up"],
  ]) {
    const r = rig({ second });
    r.pressed();
    await r.ask();
    assert.equal(r.sheets.length, 1);
    assert.deepEqual(settings(r), [], second.join(" "));
  }
});

test("a command that is not answered ends after its time limit: the chooser is refused and the next one is taken", async () => {
  const r = rig({ commandMs: 20 });
  r.answers["DOM.resolveNode"] = () => new Promise(() => {});
  r.pressed();
  await r.ask();
  assert.equal(r.refused.length, 1, "a describe that timed out is refused");
  assert.deepEqual(r.sheets, []);
  r.answers["DOM.resolveNode"] = async ({ backendNodeId }) => ({
    object: { objectId: `obj-${backendNodeId}` },
  });
  r.pressed();
  const next = r.ask();
  assert.ok(next, "nothing is left marked open");
  await next;
  assert.equal(r.sheets.length, 1);
  assert.equal(settings(r).length, 1);
});

test("a frame that dies while the files are being put in leaves nothing waiting for ever, and the sheet is not what holds the next chooser", async () => {
  const r = rig({ commandMs: 20 });
  r.answers["DOM.setFileInputFiles"] = () => new Promise(() => {});
  r.pressed();
  await r.ask();
  r.answers["DOM.setFileInputFiles"] = async () => ({});
  r.pressed();
  await r.ask();
  assert.equal(r.sheets.length, 2);
  assert.equal(r.refused.length, 0);
});

test("a frame that goes away settles its commands at once, whatever the time limit", async () => {
  const r = rig({ commandMs: 60_000 });
  r.answers["DOM.describeNode"] = () => new Promise(() => {});
  r.pressed();
  const taken = r.ask({ mode: "selectSingle", backendNodeId: 7 }, "frame-session");
  await new Promise((resolve) => setImmediate(resolve));
  r.chooser.detached("another-session");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(r.refused.length, 0, "another frame's going changes nothing here");
  r.chooser.detached("frame-session");
  await taken;
  assert.equal(r.refused.length, 1);
});

test("a chooser refused only because of the agent's input a moment ago is told to the pane once, and is not passed on; while a call runs the agent keeps its note and the pane says nothing", async () => {
  const quiet = rig();
  quiet.pressed();
  quiet.chooser.agent();
  const taken = quiet.ask();
  assert.ok(taken, "taken, so that the agent is not given a note for it");
  await taken;
  assert.equal(quiet.occupied.length, 1);
  assert.deepEqual(quiet.refused, [], "the agent gets no note for it");
  assert.deepEqual(quiet.sheets, []);
  assert.deepEqual(quiet.sent, []);

  // A call is running: the chooser may well be the agent's own, and a key of the person's within a second must not take its note away.
  const running = rig();
  running.pressed();
  running.state.idle = false;
  assert.equal(running.ask(), null, "passed on");
  assert.deepEqual(running.occupied, [], "and no line for the pane");
  assert.deepEqual(running.sent, []);
});

test("every other refusal says nothing to the pane", async () => {
  const cases = [
    ["no press of theirs", (r) => r.ask({ mode: "selectSingle", backendNodeId: 7 }), false],
    ["too long after the press", (r) => (r.pressed(CHOOSER_PERSON_MS + 1), r.ask()), true],
    ["the tab is not on show", (r) => ((r.state.shown = false), r.ask()), true],
    ["no node", (r) => r.ask({ mode: "selectSingle" }), true],
  ];
  for (const [why, act, pressed] of cases) {
    const r = rig();
    if (pressed) r.pressed();
    r.chooser.agent();
    if (why === "too long after the press") r.state.now += 1;
    assert.equal(act(r), null, why);
    assert.deepEqual(r.occupied, [], why);
  }
  const folder = rig({ attributes: ["type", "file", "webkitdirectory", ""] });
  folder.pressed();
  await folder.ask();
  assert.deepEqual(folder.occupied, []);
});

test("no object is ever released (it goes with its document), and nothing is sent to a session that went", async () => {
  const later = () => new Promise((resolve) => setImmediate(resolve));
  const cases = {
    cancelled: rig({ files: null }),
    folder: rig({ attributes: ["type", "file", "webkitdirectory", ""] }),
    saved: rig(),
  };
  for (const [what, r] of Object.entries(cases)) {
    r.pressed();
    await r.ask();
    await later();
    assert.ok(!r.sent.some((c) => c.method === "Runtime.releaseObject"), what);
  }
  assert.deepEqual(
    cases.cancelled.sent.map((c) => c.method),
    ["DOM.resolveNode", "DOM.describeNode"],
    "a cancelled sheet sends nothing more",
  );
  // The frame went (its session was detached) while the sheet was open: nothing is asked of it after.
  const detached = rig({ hold: true });
  detached.pressed();
  const taken = detached.ask({ mode: "selectSingle", backendNodeId: 7 }, "frame-session");
  await new Promise((resolve) => setImmediate(resolve));
  detached.chooser.detached("frame-session");
  detached.release.sheet();
  await taken;
  await later();
  assert.deepEqual(
    detached.sent.map((c) => c.method),
    ["DOM.resolveNode", "DOM.describeNode"],
    "nothing is sent to a session that went",
  );
});

/* ---------- The sheet ---------- */

test("what a page accepts becomes the sheet's filters: extensions as they are, the common kinds of file for their MIME types, and every file as a second choice", () => {
  assert.deepEqual(acceptFilters(""), []);
  assert.deepEqual(acceptFilters(".PDF, .docx"), [
    { name: "Accepted files", extensions: ["pdf", "docx"] },
    { name: "All files", extensions: ["*"] },
  ]);
  const images = acceptFilters("image/*")[0].extensions;
  for (const kind of ["png", "jpg", "jpeg", "gif", "webp"]) assert.ok(images.includes(kind), kind);
  assert.deepEqual(acceptFilters("application/pdf")[0].extensions, ["pdf"]);
  assert.deepEqual(acceptFilters("image/jpeg,image/png")[0].extensions, ["jpg", "jpeg", "png"]);
  // A type the table does not know adds nothing; when nothing is known the sheet shows every file and says nothing about it.
  assert.deepEqual(acceptFilters("application/x-unknown-thing"), []);
  assert.deepEqual(acceptFilters("application/x-unknown-thing, .csv")[0].extensions, ["csv"]);
  // Nothing that is not a plain extension gets through to the panel.
  assert.deepEqual(acceptFilters(".a/b, ../x, .e;f, .ok"), [
    { name: "Accepted files", extensions: ["ok"] },
    { name: "All files", extensions: ["*"] },
  ]);
});

test("a name that is also a property of every object is not a MIME type, and an accept that is too long is cut at its last whole entry", async () => {
  for (const name of [
    "constructor",
    "__proto__",
    "toString",
    "hasOwnProperty",
    "image/png,constructor",
  ])
    assert.doesNotThrow(() => acceptFilters(name), name);
  assert.deepEqual(acceptFilters("constructor, __proto__"), []);
  assert.deepEqual(acceptFilters("image/png,constructor")[0].extensions, ["png"]);

  const long = ".abcdefgh,".repeat(200);
  const r = rig({ attributes: ["type", "file", "accept", long] });
  r.pressed();
  await r.ask();
  const accept = r.sheets[0].accept;
  assert.ok(accept.length <= 1_000);
  assert.ok(accept.length > 900, "as much as fits");
  assert.ok(
    accept
      .split(",")
      .filter(Boolean)
      .every((entry) => entry === ".abcdefgh"),
    "no entry is cut in the middle",
  );
  const noComma = rig({ attributes: ["type", "file", "accept", ".a".repeat(600)] });
  noComma.pressed();
  await noComma.ask();
  assert.equal(
    noComma.sheets[0].accept,
    "",
    "one long entry has no place to be cut: none is better than half of one",
  );
});

test("the sheet is a sheet of the app's window, for files only, and never opens without that window", async () => {
  const calls = [];
  const dialog = {
    showOpenDialog: async (...args) => {
      calls.push(args);
      return { canceled: false, filePaths: ["/a/b.txt"] };
    },
  };
  const window = { isDestroyed: () => false };
  assert.deepEqual(await openFilesSheet(dialog, window, { multiple: false, accept: "" }), [
    "/a/b.txt",
  ]);
  assert.equal(calls[0][0], window, "the window comes first: it is a sheet of it");
  assert.deepEqual(calls[0][1], { properties: ["openFile"] });

  await openFilesSheet(dialog, window, { multiple: true, accept: ".pdf" });
  assert.deepEqual(calls[1][1].properties, ["openFile", "multiSelections"]);
  assert.deepEqual(calls[1][1].filters, acceptFilters(".pdf"));
  for (const call of calls) assert.ok(!call[1].properties.includes("openDirectory"));

  const before = calls.length;
  assert.equal(await openFilesSheet(dialog, null, { multiple: false, accept: "" }), null);
  assert.equal(
    await openFilesSheet(dialog, { isDestroyed: () => true }, { multiple: false, accept: "" }),
    null,
  );
  assert.equal(calls.length, before, "with no window there is nothing to be a sheet of");

  const cancelling = { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) };
  assert.equal(await openFilesSheet(cancelling, window, { multiple: false, accept: "" }), null);
});
