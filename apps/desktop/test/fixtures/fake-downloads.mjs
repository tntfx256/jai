// A fake Electron download item and a fake Downloads folder, for the tests of the manager's downloads (browser-downloads.test.mjs,
// browser.test.mjs, browser-agent.test.mjs). Nothing here touches a real folder: `files.there` is the set of paths that "exist".
import { EventEmitter } from "node:events";

/** The part of Electron's DownloadItem the manager uses. `end(state)` is what Electron says when the download is over. */
export class FakeItem extends EventEmitter {
  constructor(name = "report.pdf") {
    super();
    this.name = name;
    this.savePath = null;
    this.cancelled = false;
    /** Makes `setSavePath` fail, as an item that is already gone would. */
    this.failToSave = false;
  }
  getFilename() {
    if (this.name instanceof Error) throw this.name;
    return this.name;
  }
  setSavePath(path) {
    if (this.failToSave) throw new Error("Object has been destroyed");
    this.savePath = path;
  }
  cancel() {
    this.cancelled = true;
  }
  /** Progress, or `interrupted`: a transfer that broke and could be resumed, which Electron says here and not as `done`. */
  update(state = "progressing") {
    this.emit("updated", {}, state);
  }
  end(state = "completed") {
    this.emit("done", {}, state);
  }
}

/**
 * A Downloads folder: the paths in `there` are taken. Every file is the same regular file as far as `stat` is concerned, until a test says
 * otherwise (`statBehavior`). `mark` records what it is asked (`marks`: path, value and time limit) and answers as `markBehavior(path)`
 * says (it resolves, which puts the value in `attrs`; a test makes it reject or never answer); `read` answers from `attrs`;
 * `remove` records the paths it removed (`removed`) and takes them out of `there`. The clock and the id are fixed, so the value of a
 * mark is known: `MARK`.
 */
export function fakeFiles(folder = "/Users/test/Downloads", taken = []) {
  const there = new Set(taken.map((name) => `${folder}/${name}`));
  const files = {
    folder,
    there,
    attrs: new Map(),
    marks: [],
    removed: [],
    now: () => 1_700_000_000_000,
    uuid: () => "5b1f5d3e-0000-4000-8000-00000000000a",
    exists: (path) => there.has(path),
    statBehavior: () => ({ dev: 1, ino: 7, regular: true }),
    stat: (path) => files.statBehavior(path),
    markBehavior: () => Promise.resolve(),
    mark: async (path, value, timeoutMs) => {
      files.marks.push([path, value, timeoutMs]);
      await files.markBehavior(path);
      files.attrs.set(path, value);
    },
    readBehavior: (path) => Promise.resolve(files.attrs.get(path) ?? null),
    read: (path) => files.readBehavior(path),
    remove: async (path) => {
      files.removed.push(path);
      there.delete(path);
    },
  };
  return files;
}
/** The value of every mark `fakeFiles` makes (the second 1700000000 is 0x6553f100). */
export const MARK = "0081;6553f100;JAI;5B1F5D3E-0000-4000-8000-00000000000A";

/** Lets what a download's end sets going (the mark, and what follows it) run. */
export const tick = () => new Promise((resolve) => setImmediate(resolve));
/** Electron says the download is over, and the manager's work on it (the mark) is let run. */
export async function finish(item, state = "completed") {
  item.end(state);
  await tick();
}

/**
 * Has the session start a download from `contents`, as Electron does (`will-download`), and says whether the handler stopped it
 * (`event.preventDefault()`, which cancels the download in Electron).
 */
export function startDownload(session, item, contents) {
  const event = {
    prevented: false,
    preventDefault() {
      this.prevented = true;
    },
  };
  session.emit("will-download", event, item, contents);
  return event;
}
