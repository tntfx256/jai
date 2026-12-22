import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { refuseNewer } from "@jai/engine/schema";
import { DatabaseBackupError } from "../src/database-backup.ts";
import { preparePrivateProfile } from "../src/installed-profile.ts";
import { ownProfile } from "../src/profile-ownership.ts";
import { describeStartFailure, showStartFailure } from "../src/start-failure.ts";

const temporary = (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "jai-start-failure-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/** The error a real thrower raises, so a change of its words breaks this test. */
function thrown(work) {
  try {
    work();
  } catch (error) {
    return error;
  }
  assert.fail("nothing was thrown");
}

const untouched = /Your chats were not deleted|Nothing was changed/;

test("a newer database, a profile in use and an unsafe profile folder are named and say nothing was lost", (t) => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA user_version=999999");
  const newer = describeStartFailure(thrown(() => refuseNewer(db)));
  db.close();
  assert.match(newer.detail, /schema 999999/);
  assert.match(newer.detail, untouched);

  const profile = temporary(t);
  const release = ownProfile(profile);
  const inUse = describeStartFailure(thrown(() => ownProfile(profile)));
  release();
  assert.match(inUse.message, /already in use/);
  assert.match(inUse.detail, untouched);

  const open = path.join(temporary(t), "open");
  mkdirSync(open);
  chmodSync(open, 0o755);
  const unsafe = describeStartFailure(thrown(() => preparePrivateProfile(open)));
  assert.match(unsafe.message, /cannot use its data folder/);
  assert.match(unsafe.detail, untouched);
  assert.deepEqual(describeStartFailure(new Error("Unsafe installed Core profile")), unsafe);
});

test("a trust mismatch and an unknown error make no claim about the chats", () => {
  // Thrown by the plugin ledger, after the engine has already opened the database.
  const trust = describeStartFailure(new Error("Profile trust root mismatch"));
  assert.match(trust.message, /another JAI build/);
  for (const failure of [trust, describeStartFailure(new Error("boom")), describeStartFailure("x")])
    assert.doesNotMatch(failure.detail, untouched);
  assert.equal(describeStartFailure(undefined).message, "JAI could not start");
});

test("a failed backup names the space it needs, or says nothing was changed", () => {
  const space = describeStartFailure(new DatabaseBackupError("space", 250_000_000));
  assert.equal(
    space.detail,
    "JAI needs about 250 MB free to back up your chats before updating them. Nothing was changed. Free some space and open JAI again.",
  );
  assert.match(
    describeStartFailure(new DatabaseBackupError("space", 2_340_000_000)).detail,
    /2\.4 GB/,
  );
  assert.equal(
    describeStartFailure(new DatabaseBackupError("failed", 1, new Error("disk I/O error"))).detail,
    "JAI could not back up your chats, so it did not update them. Nothing was changed.",
  );
});

test("the start error is read out of the errors it is wrapped with", () => {
  const start = new Error("Profile trust root mismatch");
  const wrapped = new AggregateError(
    [new AggregateError([start, new Error("cleanup")]), new Error("cleanup")],
    "Installed Core startup and cleanup failed",
  );
  assert.deepEqual(describeStartFailure(wrapped), describeStartFailure(start));
  assert.equal(
    describeStartFailure(new AggregateError([], "empty")).message,
    "JAI could not start",
  );
});

function host(answers, extra = {}) {
  const seen = { focused: 0, boxes: [], opened: [], copied: [] };
  return {
    seen,
    suppressed: false,
    quitting: false,
    focus: () => seen.focused++,
    version: "1.2.3",
    dataFolder: "/fixture/profile",
    showMessageBox: async (options) => {
      seen.boxes.push(options);
      return { response: answers.shift() ?? 0 };
    },
    openPath: async (folder) => seen.opened.push(folder),
    writeClipboard: (text) => seen.copied.push(text),
    ...extra,
  };
}

test("the box stays until Quit, and the copied details add no path, key or stack", async () => {
  const fixture = host([1, 2, 0]);
  const error = new AggregateError([new TypeError("broken"), new Error("cleanup")]);
  await showStartFailure(error, fixture);
  assert.equal(fixture.seen.boxes.length, 3);
  // Once: a second time would take the front from the Finder window that Show Data Folder opened.
  assert.equal(fixture.seen.focused, 1);
  assert.deepEqual(fixture.seen.boxes[0].buttons, ["Quit", "Show Data Folder", "Copy Details"]);
  assert.equal(fixture.seen.boxes[0].defaultId, 0);
  assert.equal(fixture.seen.boxes[0].cancelId, 0);
  assert.deepEqual(fixture.seen.opened, ["/fixture/profile"]);
  assert.deepEqual(fixture.seen.copied, ["JAI 1.2.3\nTypeError: broken"]);
});

test("a hidden test run shows no box", async () => {
  const fixture = host([], { suppressed: true });
  await showStartFailure(new Error("broken"), fixture);
  assert.deepEqual(fixture.seen, { focused: 0, boxes: [], opened: [], copied: [] });
});

test("a quit while JAI is loading shows no box and takes no focus", async () => {
  const fixture = host([], { quitting: true });
  // What loadFile rejects with when the quit closes the window under it.
  await showStartFailure(new Error("ERR_FAILED (-2) loading 'file:///renderer.html'"), fixture);
  assert.deepEqual(fixture.seen, { focused: 0, boxes: [], opened: [], copied: [] });
  const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
  assert.match(main, /quitting: appQuitting,/);
  assert.equal(main.match(/appQuitting = true;/g)?.length, 1);
});
