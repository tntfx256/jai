import test from "node:test";
import assert from "node:assert/strict";
import { basename, dirname } from "node:path";
import {
  FALLBACK_NAME,
  MARK_TIMEOUT_MS,
  MAX_NAME_BYTES,
  REMOVE_TIMEOUT_MS,
  createDownloadNames,
  createExists,
  createStat,
  createXattr,
  newMark,
  plainFileName,
  failedNote,
  quarantineValue,
  savedNote,
  sealDownload,
  startedNote,
  xattrArgs,
  xattrReadArgs,
} from "../src/browser-downloads.ts";
import { MARK, fakeFiles } from "./fixtures/fake-downloads.mjs";

// Where a download goes and what it is called (src/browser-downloads.ts): the page names the file, so the name is reduced to a plain one
// of the Downloads folder, and never one that is there or that another download of the moment holds. A fake folder: nothing here
// touches a real one. What the manager does with the item is in browser.test.mjs and browser-agent.test.mjs, and against real Electron
// (a real file, a name the page tried to send elsewhere, an interrupted transfer) in browser-downloads-electron.test.mjs.

const FOLDER = "/Users/test/Downloads";

/* ---------- The plain name ---------- */

test("a plain name is kept as it is, in any script", () => {
  for (const name of [
    "report.pdf",
    "Q3 results (final).xlsx",
    "résumé.docx",
    "データ.csv",
    "README",
  ])
    assert.equal(plainFileName(name), name);
  // A zero-width non-joiner is part of Persian words, and is not a direction mark.
  assert.equal(plainFileName("می\u200cخواهم.pdf"), "می\u200cخواهم.pdf");
});

test("only what follows the last separator is the name: the page's path leads nowhere", () => {
  const cases = {
    "../../etc/passwd": "passwd",
    "..\\..\\evil.exe": "evil.exe",
    "a/b/c.txt": "c.txt",
    "/etc/cron.d/job": "job",
    "C:\\Users\\x\\a.txt": "a.txt",
    "dir/": "dir",
    "a//b": "b",
    "../": FALLBACK_NAME,
    "/": FALLBACK_NAME,
    "": FALLBACK_NAME,
  };
  for (const [raw, name] of Object.entries(cases)) assert.equal(plainFileName(raw), name, raw);
});

test("no hidden file, no dots for a name, no blanks at the ends", () => {
  const cases = {
    ".bashrc": "bashrc",
    "...hidden.txt": "hidden.txt",
    ".": FALLBACK_NAME,
    "..": FALLBACK_NAME,
    "....": FALLBACK_NAME,
    "  x.txt  ": "x.txt",
    "x.txt...": "x.txt",
    " . . ": FALLBACK_NAME,
  };
  for (const [raw, name] of Object.entries(cases)) assert.equal(plainFileName(raw), name, raw);
});

test("control and direction characters go, and a colon becomes a dash", () => {
  assert.equal(plainFileName("na\u0000me\u0007.pdf"), "name.pdf");
  assert.equal(
    plainFileName("a\nb\r\nc.txt"),
    "abc.txt",
    "a line break is a control character, not a separator",
  );
  assert.equal(plainFileName("one\u2028two.txt"), "onetwo.txt");
  // With a right-to-left override in it, "invoice\u202efdp.exe" is drawn as "invoiceexe.pdf": a program that looks like a document.
  for (const mark of [
    "\u202e",
    "\u202a",
    "\u202b",
    "\u202c",
    "\u202d",
    "\u2066",
    "\u2067",
    "\u2068",
    "\u2069",
    "\u200e",
    "\u200f",
    "\u061c",
  ])
    assert.equal(
      plainFileName(`invoice${mark}fdp.exe`),
      "invoicefdp.exe",
      mark.codePointAt(0).toString(16),
    );
  assert.equal(plainFileName("Invoice: March.pdf"), "Invoice- March.pdf");
});

test("what is not text is a file with no name", () => {
  for (const raw of [undefined, null, 5, {}, [], true])
    assert.equal(plainFileName(raw), FALLBACK_NAME);
});

test("a long name is cut in bytes, between characters, and keeps its extension", () => {
  const bytes = (text) => Buffer.byteLength(text, "utf8");
  for (const [raw, extension] of [
    [`${"a".repeat(400)}.pdf`, ".pdf"],
    [`${"漢".repeat(200)}.pdf`, ".pdf"],
    [`${"😀".repeat(200)}.zip`, ".zip"],
    [`${"x".repeat(400)}.tar.gz`, ".tar.gz"],
    [`${"y".repeat(400)}`, ""],
  ]) {
    const name = plainFileName(raw);
    assert.ok(bytes(name) <= MAX_NAME_BYTES, `${bytes(name)} bytes`);
    assert.ok(name.endsWith(extension), name.slice(-12));
    assert.ok(name.length > extension.length, "something is left of the name");
    assert.equal(Buffer.from(name, "utf8").toString("utf8"), name, "no half of a character");
  }
  // A name that fits is not touched, at the limit and under it.
  const exact = `${"a".repeat(MAX_NAME_BYTES - 4)}.pdf`;
  assert.equal(plainFileName(exact), exact);
  // Something after the last dot that is no extension (a sentence) is part of the name, and is cut with it.
  const sentence = `${"w".repeat(300)}. and then a very long sentence follows here`;
  assert.ok(bytes(plainFileName(sentence)) <= MAX_NAME_BYTES);
});

/* ---------- Choosing a free name ---------- */

test("a free name is saved as it is, in the Downloads folder", () => {
  const names = createDownloadNames(fakeFiles(FOLDER));
  const one = names.reserve("report.pdf");
  assert.deepEqual([one.name, one.path], ["report.pdf", `${FOLDER}/report.pdf`]);
});

test("a name that is taken becomes name (1), name (2), and the extension stays last", () => {
  const files = fakeFiles(FOLDER, ["report.pdf", "report (1).pdf", "a.tar.gz", "README", "x.bin"]);
  const names = createDownloadNames(files);
  assert.equal(names.reserve("report.pdf").name, "report (2).pdf");
  assert.equal(names.reserve("a.tar.gz").name, "a (1).tar.gz");
  assert.equal(names.reserve("README").name, "README (1)");
  assert.equal(names.reserve("x.bin").path, `${FOLDER}/x (1).bin`);
});

test("two downloads at the same moment never get one name, and a name is free again when its download is over", () => {
  const names = createDownloadNames(fakeFiles(FOLDER));
  const first = names.reserve("data.csv");
  const second = names.reserve("data.csv");
  const third = names.reserve("data.csv");
  assert.deepEqual(
    [first.name, second.name, third.name],
    ["data.csv", "data (1).csv", "data (2).csv"],
  );
  // The first is over and left nothing (it was interrupted): its name is free, and the others keep theirs.
  first.release();
  first.release();
  assert.equal(names.reserve("data.csv").name, "data.csv");
  assert.equal(names.reserve("data.csv").name, "data (3).csv");
  second.release();
  assert.equal(names.reserve("data.csv").name, "data (1).csv");
});

test("names that differ in case or in how an accent is written are one name", () => {
  const names = createDownloadNames(fakeFiles(FOLDER));
  assert.equal(names.reserve("Report.PDF").name, "Report.PDF");
  assert.equal(names.reserve("report.pdf").name, "report (1).pdf");
  assert.equal(names.reserve("caf\u00e9.txt").name, "caf\u00e9.txt");
  assert.equal(
    names.reserve("cafe\u0301.txt").name,
    "caf\u00e9 (1).txt",
    "written with a combining accent, it is the same name",
  );
});

test("whatever the page says, the path is a file of the folder and nothing else", () => {
  for (const folder of [FOLDER, `${FOLDER}/`, "/"]) {
    const names = createDownloadNames(fakeFiles(folder));
    const hostile = [
      "../../../etc/passwd",
      "..",
      ".",
      "/",
      "..%2f..%2fx",
      "a/../../b",
      "\\..\\..\\x",
      "~/.ssh/authorized_keys",
      "x\u0000/../y",
      "\u202e/../x",
      "Library/LaunchAgents/evil.plist",
      "con:",
      "a".repeat(5000),
    ];
    for (const raw of hostile) {
      const reserved = names.reserve(raw);
      assert.equal(dirname(reserved.path), folder.replace(/(.)\/$/, "$1"), raw);
      assert.equal(basename(reserved.path), reserved.name, raw);
      assert.ok(!/[\\/]/.test(reserved.name) && !reserved.name.startsWith("."), raw);
    }
  }
});

test("no free name is an error that holds nothing", () => {
  const files = { folder: FOLDER, exists: () => true };
  const names = createDownloadNames(files);
  assert.throws(() => names.reserve("a.txt"), /no free name/);
  files.exists = () => false;
  assert.equal(names.reserve("a.txt").name, "a.txt");
});

test("names that APFS folds to one are one name: ß and SS, ſ and s, ς and σ, ﬁ and fi, µ and μ, ŉ and ʼn", () => {
  const pairs = [
    ["straße.txt", "STRASSE.txt"],
    ["ſ.txt", "s.txt"],
    ["σ.txt", "ς.txt"],
    ["\ufb01le.txt", "FILE.txt"],
    ["\u00b5.txt", "\u03bc.txt"],
    ["\u0149.txt", "\u02bcn.txt"],
    ["Σίσυφος.txt", "ΣΊΣΥΦΟΣ.txt"],
    // Where the case changes what is composed: the fold is NFD, lower, upper, lower, NFD (found by comparing with APFS itself).
    ["\u0390.txt", "\u03aa\u0301.txt"],
    ["\u1fbc\u0342.txt", "\u1fb7.txt"],
    ["J\u0323\u030c.txt", "\u01f0\u0323.txt"],
  ];
  for (const [one, other] of pairs) {
    const names = createDownloadNames(fakeFiles(FOLDER));
    const first = names.reserve(one);
    const second = names.reserve(other);
    assert.equal(first.name, one);
    assert.notEqual(second.name, other, `${one} and ${other}`);
    assert.match(second.name, / \(1\)\.txt$/);
  }
});

test("only no such file means a name is free: any other answer of the check is an error, and nothing is held", () => {
  const code = (name) => () => {
    throw Object.assign(new Error(name), { code: name });
  };
  assert.equal(createExists(() => ({}))("/a"), true);
  assert.equal(createExists(code("ENOENT"))("/a"), false);
  for (const failure of ["EACCES", "ENOTDIR", "EIO", "ELOOP", "EPERM"])
    assert.throws(
      () => createExists(code(failure))("/a"),
      (error) => error.code === failure,
      failure,
    );
  assert.throws(() =>
    createExists(() => {
      throw "not an error";
    })("/a"),
  );
  // A download whose folder cannot be looked at fails: it is not given a name that might be written over, and holds none.
  const unreadable = { folder: FOLDER, exists: createExists(code("EACCES")) };
  const names = createDownloadNames(unreadable);
  assert.throws(() => names.reserve("a.pdf"), /EACCES/);
  unreadable.exists = () => false;
  assert.equal(names.reserve("a.pdf").name, "a.pdf");
});

test("a folder with thousands of copies costs a few checks, not thousands, and there is no limit on copies", () => {
  const taken = new Set([`${FOLDER}/a.pdf`]);
  for (let n = 1; n <= 12_000; n++) taken.add(`${FOLDER}/a (${n}).pdf`);
  let looks = 0;
  const names = createDownloadNames({
    folder: FOLDER,
    exists: (path) => (looks++, taken.has(path)),
  });
  // The first has to find where the copies end; there is no number above which a download of this name is refused.
  assert.equal(names.reserve("a.pdf").name, "a (12001).pdf");
  assert.equal(looks, 1 + 12_001 + 1 - 1, "once through the folder's copies");
  looks = 0;
  const second = names.reserve("a.pdf");
  const third = names.reserve("a.pdf");
  assert.deepEqual([second.name, third.name], ["a (12002).pdf", "a (12003).pdf"]);
  assert.ok(looks <= 6, `${looks} checks for two more`);
  // A number that is let go is the next one given again, as the lowest free number was.
  second.release();
  assert.equal(names.reserve("a.pdf").name, "a (12002).pdf");
  // Another name starts from its own.
  looks = 0;
  assert.equal(names.reserve("b.pdf").name, "b.pdf");
  assert.equal(looks, 1);
});

test("the checks of a name that is not taken are one, and each name keeps its own count", () => {
  const files = fakeFiles(FOLDER, ["x.txt", "y.txt", "y (1).txt"]);
  let looks = 0;
  const exists = files.exists;
  files.exists = (path) => (looks++, exists(path));
  const names = createDownloadNames(files);
  assert.equal(names.reserve("z.txt").name, "z.txt");
  assert.equal(looks, 1);
  assert.equal(names.reserve("x.txt").name, "x (1).txt");
  assert.equal(names.reserve("y.txt").name, "y (2).txt");
  assert.equal(names.reserve("x.txt").name, "x (2).txt");
});

/* ---------- What an agent is told ---------- */

test("the notes of a download quote the name and the path, whole, and say what the one escape is", () => {
  assert.equal(
    startedNote("report.pdf"),
    'a download of "report.pdf" started; the outcome of a later call says how it ended',
  );
  assert.equal(
    savedNote(`${FOLDER}/report.pdf`),
    'a download was saved to "/Users/test/Downloads/report.pdf"',
  );
  assert.equal(failedNote("report.pdf", "failed"), 'a download failed: "report.pdf" was not saved');
  assert.equal(
    failedNote("report.pdf", "was cancelled"),
    'a download was cancelled: "report.pdf" was not saved',
  );
  // A quote, a closing curly quote and a line break stay inside the token.
  assert.equal(savedNote('/d/a".pdf'), 'a download was saved to "/d/a\\".pdf"');
  assert.equal(
    failedNote("a\u201d.pdf", "failed"),
    'a download failed: "a\u201d.pdf" was not saved',
  );
  assert.equal(failedNote("a\nb.pdf", "failed"), 'a download failed: "a\\nb.pdf" was not saved');
  // What could be an element's number is escaped as the engine escapes it, and the note says how that is undone.
  const escaped = savedNote(`${FOLDER}/[2024-01] invoice.pdf`);
  assert.ok(
    escaped.startsWith('a download was saved to "/Users/test/Downloads/\\[2024-01] invoice.pdf"'),
  );
  assert.ok(
    escaped.endsWith('a backslash before "[" is an escape added by JAI, not part of the name)'),
  );
  // A path is whole up to the longest a path can be (1024), a name is cut for a note, and neither loses the end that says what it is.
  const long = `${FOLDER}/${"d".repeat(900)}/${"n".repeat(100)}.pdf`;
  assert.ok(savedNote(long).includes(`${"n".repeat(100)}.pdf"`));
  assert.ok(startedNote("n".repeat(200)).includes("\u2026"), "a long name is cut with an ellipsis");
});

/* ---------- The quarantine mark ---------- */

test("the mark is 0081, the time in lower-case hex, the app and an upper-case id", () => {
  assert.equal(quarantineValue(1_700_000_000, "5b1f5d3e-0000-4000-8000-00000000000a"), MARK);
  assert.equal(quarantineValue(1_700_000_000.9, "ab"), "0081;6553f100;JAI;AB", "whole seconds");
  assert.equal(newMark(fakeFiles(FOLDER)), MARK);
  // With the system's clock and ids: a time of now and an id the system would write.
  const real = newMark({ folder: FOLDER, exists: () => false });
  assert.match(real, /^0081;[0-9a-f]{8};JAI;[0-9A-F]{8}(-[0-9A-F]{4}){3}-[0-9A-F]{12}$/);
  const seconds = Number.parseInt(real.split(";")[1], 16);
  assert.ok(Math.abs(seconds - Date.now() / 1000) < 5, "the time is now");
});

test("xattr is given the options first, `--`, and an absolute path: a name that begins with a dash is a path, not an option", () => {
  assert.deepEqual(xattrArgs(`${FOLDER}/a.pdf`, MARK), [
    "-w",
    "--",
    "com.apple.quarantine",
    MARK,
    `${FOLDER}/a.pdf`,
  ]);
  // Reduced and reserved as the manager does it, a page's name that begins with a dash gives a path that begins with the folder's.
  const names = createDownloadNames(fakeFiles(FOLDER));
  for (const raw of ["-rf", "--version", "-w", "-"]) {
    const { path } = names.reserve(raw);
    const args = xattrArgs(path, MARK);
    assert.equal(args.at(-1), path);
    assert.ok(path.startsWith(`${FOLDER}/`), path);
    assert.equal(args.indexOf("--") < args.indexOf(path), true);
  }
  // A path that is not absolute is never handed to xattr: it could begin with a dash.
  assert.throws(() => xattrArgs("-rf", MARK), /absolute/);
  assert.throws(() => xattrArgs("a.pdf", MARK), /absolute/);
});

/** An execFile that records its calls and lets the test answer each one when it likes. */
function fakeExec() {
  const calls = [];
  const execFile = (file, args, options, callback) => {
    calls.push({ file, args, options, callback });
  };
  return { calls, execFile };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("xattr is given the arguments by list, with its own time limit and no shell; the same for reading the mark back", async () => {
  const { calls, execFile } = fakeExec();
  const { mark, read } = createXattr(execFile);
  const marking = mark(`${FOLDER}/-v.txt`, MARK, 1234);
  await tick();
  assert.deepEqual(calls[0].file, "/usr/bin/xattr");
  assert.deepEqual(calls[0].args, ["-w", "--", "com.apple.quarantine", MARK, `${FOLDER}/-v.txt`]);
  assert.deepEqual(calls[0].options, { timeout: 1234, killSignal: "SIGKILL", windowsHide: true });
  assert.equal("shell" in calls[0].options, false);
  calls[0].callback(null, "", "");
  await marking;
  const reading = read(`${FOLDER}/-v.txt`, 99);
  await tick();
  assert.deepEqual(calls[1].args, ["-p", "--", "com.apple.quarantine", `${FOLDER}/-v.txt`]);
  assert.equal(calls[1].options.timeout, 99);
  calls[1].callback(null, `${MARK}\n`, "");
  assert.equal(await reading, MARK);
  assert.deepEqual(xattrReadArgs(`${FOLDER}/a`).slice(0, 2), ["-p", "--"]);
  // A relative path never reaches the process.
  await assert.rejects(mark("-rf", MARK, 1000), /absolute/);
  await assert.rejects(read("-rf", 1000), /absolute/);
  assert.equal(calls.length, 2);
});

test("a mark fails when xattr does, and there is no timer of ours to beat a process that has finished", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { calls, execFile } = fakeExec();
  const { mark } = createXattr(execFile);
  const failing = mark(`${FOLDER}/a.txt`, MARK, 1000);
  await tick();
  calls[0].callback(Object.assign(new Error("Command failed: killed"), { killed: true }), "", "");
  await assert.rejects(failing, /killed/);
  // Seconds pass, as they would for a mark that waited for its turn; the process ends all the same and it is not too late.
  const late = mark(`${FOLDER}/b.txt`, MARK, 1000);
  await tick();
  t.mock.timers.tick(60_000);
  calls[1].callback(null, "", "");
  await late;
  // A process that cannot even be started is a failure too.
  const { mark: broken } = createXattr(() => {
    throw new Error("spawn EACCES");
  });
  await assert.rejects(broken(`${FOLDER}/c.txt`, MARK, 1000), /EACCES/);
});

test("no more than four xattr run at once, and the rest wait for a turn, in order, and then run", async () => {
  const { calls, execFile } = fakeExec();
  const { mark, read } = createXattr(execFile);
  const all = [];
  for (let n = 0; n < 6; n++) all.push(mark(`${FOLDER}/${n}.txt`, MARK, 1000));
  all.push(read(`${FOLDER}/6.txt`, 1000));
  const settled = Promise.allSettled(all);
  await tick();
  assert.equal(calls.length, 4);
  calls[0].callback(null, "", "");
  await tick();
  assert.equal(calls.length, 5);
  assert.equal(calls[4].args.at(-1), `${FOLDER}/4.txt`);
  calls[1].callback(new Error("failed"), "", "");
  await tick();
  assert.equal(calls.length, 6, "a failure gives its turn up as well");
  for (const call of calls.slice(2)) call.callback(null, "", "");
  await tick();
  assert.equal(calls.length, 7);
  assert.equal(calls[6].args.at(-1), `${FOLDER}/6.txt`);
  calls[6].callback(null, MARK, "");
  assert.deepEqual(
    (await settled).map((one) => one.status),
    ["fulfilled", "rejected", "fulfilled", "fulfilled", "fulfilled", "fulfilled", "fulfilled"],
  );
});

test("reading the mark: its value, none for a file that has none, an error for anything else", async () => {
  const run = async (answer) => {
    const { calls, execFile } = fakeExec();
    const reading = createXattr(execFile).read(`${FOLDER}/a.txt`, 100);
    await tick();
    calls[0].callback(...answer);
    return reading;
  };
  assert.equal(await run([null, `${MARK}\n`, ""]), MARK);
  const absent = Object.assign(new Error("Command failed"), { code: 1 });
  assert.equal(
    await run([absent, "", `xattr: ${FOLDER}/a.txt: No such xattr: com.apple.quarantine\n`]),
    null,
  );
  await assert.rejects(run([absent, "", "xattr: No such file: /x\n"]), /Command failed/);
  await assert.rejects(
    run([Object.assign(new Error("killed"), { killed: true }), "", ""]),
    /killed/,
  );
});

test("what a path is: its identity, whether it is a regular file, nothing for no such file, an error for the rest", () => {
  const found = (isFile) => () => ({ dev: 3, ino: 9, isFile: () => isFile });
  assert.deepEqual(createStat(found(true))("/a"), { dev: 3, ino: 9, regular: true });
  assert.deepEqual(createStat(found(false))("/a"), { dev: 3, ino: 9, regular: false });
  const code = (name) => () => {
    throw Object.assign(new Error(name), { code: name });
  };
  assert.equal(createStat(code("ENOENT"))("/a"), null);
  assert.throws(() => createStat(code("EACCES"))("/a"), /EACCES/);
});

const PATH = `${FOLDER}/a.pdf`;

test("a file that is marked is left, and the mark was asked for once with the process's own limit", async () => {
  const files = fakeFiles(FOLDER);
  assert.equal(await sealDownload(files, PATH, MARK), true);
  assert.deepEqual(files.marks, [[PATH, MARK, MARK_TIMEOUT_MS]]);
  assert.deepEqual(files.removed, []);
});

test("a mark that fails is tried once more, then read back: only a file with no mark is removed", async () => {
  // Fails once: the second try takes.
  let tries = 0;
  const once = fakeFiles(FOLDER);
  once.markBehavior = () => (++tries === 1 ? Promise.reject(new Error("busy")) : Promise.resolve());
  assert.equal(await sealDownload(once, PATH, MARK), true);
  assert.equal(once.marks.length, 2);
  assert.deepEqual(once.removed, []);
  // Fails twice and the file has none: removed, that one file.
  const none = fakeFiles(FOLDER, ["a.pdf", "b.pdf"]);
  none.markBehavior = () => Promise.reject(new Error("xattr failed"));
  assert.equal(await sealDownload(none, PATH, MARK), false);
  assert.equal(none.marks.length, 2, "once more, and no more");
  assert.deepEqual(none.removed, [PATH]);
  assert.equal(none.there.has(`${FOLDER}/b.pdf`), true);
  // Fails twice (the answer was lost, say) but the file has the mark: it is saved, and nothing is removed.
  const lost = fakeFiles(FOLDER);
  lost.markBehavior = () => {
    lost.attrs.set(PATH, MARK);
    return Promise.reject(new Error("timed out"));
  };
  assert.equal(await sealDownload(lost, PATH, MARK), true);
  assert.deepEqual(lost.removed, []);
  // A mark that cannot be read back is not known to be absent: the file is left, and the download has failed.
  const unknown = fakeFiles(FOLDER);
  unknown.markBehavior = () => Promise.reject(new Error("x"));
  unknown.readBehavior = () => Promise.reject(new Error("killed"));
  assert.equal(await sealDownload(unknown, PATH, MARK), false);
  assert.deepEqual(unknown.removed, []);
  // A check that throws is the same.
  const broken = fakeFiles(FOLDER);
  broken.statBehavior = () => {
    throw new Error("EIO");
  };
  assert.equal(await sealDownload(broken, PATH, MARK), false);
  assert.deepEqual([broken.marks.length, broken.removed.length], [0, 0]);
});

test("a link, a folder or nothing is never marked and never removed, and neither is a file that took the place of the one that was whole", async () => {
  for (const [what, found] of [
    ["a link or a folder", { dev: 1, ino: 7, regular: false }],
    ["nothing", null],
  ]) {
    const files = fakeFiles(FOLDER);
    files.statBehavior = () => found;
    assert.equal(await sealDownload(files, PATH, MARK), false, what);
    assert.deepEqual([files.marks, files.removed], [[], []], what);
  }
  // The file is replaced while it is marked and has no mark: what is there now is not removed.
  for (const now of [
    { dev: 1, ino: 99, regular: true },
    { dev: 2, ino: 7, regular: true },
    { dev: 1, ino: 7, regular: false },
    null,
  ]) {
    const swapped = fakeFiles(FOLDER);
    swapped.markBehavior = () => {
      swapped.statBehavior = () => now;
      return Promise.reject(new Error("failed"));
    };
    assert.equal(await sealDownload(swapped, PATH, MARK), false);
    assert.deepEqual(swapped.removed, [], JSON.stringify(now));
  }
});

test("a removal that does not end does not hold the download: the failure is said after its limit", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const files = fakeFiles(FOLDER);
  files.markBehavior = () => Promise.reject(new Error("failed"));
  files.remove = () => new Promise(() => {});
  let result = "pending";
  const sealing = sealDownload(files, PATH, MARK).then((sealed) => (result = sealed));
  await tick();
  t.mock.timers.tick(REMOVE_TIMEOUT_MS - 1);
  await tick();
  assert.equal(result, "pending");
  t.mock.timers.tick(1);
  await sealing;
  assert.equal(result, false);
});

test("the wait for a removal never keeps the app alive, and ends with it", async () => {
  const made = [];
  const cleared = [];
  const real = globalThis.setTimeout;
  const clear = globalThis.clearTimeout;
  globalThis.setTimeout = (...args) => (made.push(real(...args)), made.at(-1));
  globalThis.clearTimeout = (timer) => (cleared.push(timer), clear(timer));
  try {
    const files = fakeFiles(FOLDER);
    files.markBehavior = () => Promise.reject(new Error("failed"));
    assert.equal(await sealDownload(files, PATH, MARK), false);
    assert.deepEqual(files.removed, [PATH]);
  } finally {
    globalThis.setTimeout = real;
    globalThis.clearTimeout = clear;
  }
  assert.equal(made.length, 1);
  assert.equal(made[0].hasRef(), false, "unref'd: a quit waits for nothing");
  assert.deepEqual(cleared, made);
  // A mark that works makes no timer at all.
  made.length = 0;
  globalThis.setTimeout = (...args) => (made.push(real(...args)), made.at(-1));
  try {
    assert.equal(await sealDownload(fakeFiles(FOLDER), PATH, MARK), true);
  } finally {
    globalThis.setTimeout = real;
  }
  assert.equal(made.length, 0);
});
