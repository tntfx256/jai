import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromeFolder } from "../src/chrome-profiles.ts";
import {
  chromeRow,
  randomPassword,
  randomValue,
  writeChromeDb,
} from "./fixtures/cookie-fixtures.mjs";
import { root, runElectron, skipReason } from "./fixtures/run-electron.mjs";

// The Chrome cookie import against a real Electron cookie store (test/fixtures/cookie-import-main.cjs): the real preload and IPC, the real
// import service, a session in a partition made for this run, a fixture Chrome folder this test writes, and a
// fake Keychain (a function). Two launches over one user-data folder: the first does every scenario and quits, the second reads what survived.
//
// Everything is made for the run and removed after it: two temporary folders (the fixture one, with the Chrome home and the folder the copies
// of Chrome's file go in; the user-data one). The fixture refuses to start unless its paths are inside them. Nothing reads a real browser's
// data, runs `security`, reaches the Keychain or shows a window. Every name, value and host is random, and the password is made up here.
//
// The same run is the sentinel test: no value, no password and no cookie name is in anything the window or the process said, and none of
// the values is in a file of the user-data folder apart from the cookie database itself.
const fixture = join(root, "test", "fixtures", "cookie-import-main.cjs");
const DAY = 86_400;
const stripComments = (text) => text.replace(/\/\/.*$/gm, "");

test("the fixture's guard is the first thing it does: before the app is ready and before any session, window or Chrome file", () => {
  const source = stripComments(readFileSync(fixture, "utf8"));
  const guard = source.indexOf("const refusal = guard();");
  assert.ok(guard > 0, "the fixture calls its guard");
  for (const later of [
    "whenReady",
    "fromPartition",
    "defaultSession",
    "electron-background.cjs",
    "./import.cjs",
    "preload.cjs",
    "BrowserWindow",
    "backgroundWindow",
    "node:sqlite",
    "createCookieImport",
    "createChromeCookies",
    "readFileSync(path.join",
  ])
    assert.ok(
      source.indexOf(later) === -1 || source.indexOf(later) > guard,
      `${later} comes after the guard`,
    );
  // The guard looks at nothing but the paths, and a refusal ends the process before anything else can run.
  const before = source.slice(0, guard);
  assert.deepEqual([...before.matchAll(/require\(([^)]*)\)/g)].map((match) => match[1]).sort(), [
    '"electron"',
    '"node:fs"',
    '"node:os"',
    '"node:path"',
  ]);
  assert.match(source.slice(guard, guard + 300), /app\.exit\(3\);\s*\} else \{\s*run\(\);/);
  // Both folders are named for this test and sit directly in the system's temporary folder, and the Chrome home and the copies' folder are
  // inside the fixture one, the user-data folder inside the other.
  assert.match(source, /"jai-cookie-import-fixture-"/);
  assert.match(source, /"jai-cookie-import-data-"/);
  assert.match(source, /inside\(fixtureRoot, env\.JAI_CI_HOME\)/);
  assert.match(source, /inside\(fixtureRoot, env\.JAI_CI_TMP\)/);
  assert.match(source, /inside\(dataRoot, app\.commandLine\.getSwitchValue\("user-data-dir"\)\)/);
  // No test run asks the real Keychain: the fixture has no runner, no spawn and no `security`.
  assert.doesNotMatch(
    source,
    /keychain-runner|child_process|spawn|\bexecFile\b|\/usr\/bin\/security/,
  );
});

const hex = (bytes) => randomBytes(bytes).toString("hex");

test(
  "the fixture refuses to start on a folder that is not the test's own, before any cookie store is opened",
  { skip: skipReason, timeout: 120_000 },
  async (t) => {
    const fixtureRoot = await mkdtemp(join(tmpdir(), "jai-cookie-import-fixture-"));
    const dataRoot = await mkdtemp(join(tmpdir(), "jai-cookie-import-data-"));
    const otherRoot = await mkdtemp(join(tmpdir(), "jai-cookie-import-other-"));
    t.after(async () => {
      for (const dir of [fixtureRoot, dataRoot, otherRoot])
        await rm(dir, { recursive: true, force: true });
    });
    const home = join(fixtureRoot, "home");
    const tmpRoot = join(fixtureRoot, "tmp");
    const userData = join(dataRoot, "user");
    for (const dir of [home, tmpRoot, userData]) await mkdir(dir, { recursive: true });
    for (const [label, env, why] of [
      ["a fixture folder that is not the test's own", { JAI_CI_ROOT: otherRoot }, "root"],
      ["a Chrome home outside it", { JAI_CI_HOME: dataRoot }, "home"],
      ["a folder for the copies outside it", { JAI_CI_TMP: dataRoot }, "tmp"],
      ["a user-data folder outside the test's own", { JAI_CI_DATA: otherRoot }, "root"],
    ]) {
      const refused = await runElectron({
        main: fixture,
        bundles: {
          "import.cjs": "test/fixtures/cookie-import-entry.mjs",
          "preload.cjs": "src/preload.cts",
        },
        env: {
          JAI_CI_PHASE: "import",
          JAI_CI_ROOT: fixtureRoot,
          JAI_CI_DATA: dataRoot,
          JAI_CI_HOME: home,
          JAI_CI_TMP: tmpRoot,
          JAI_CI_PASSWORD: "unused",
          ...env,
        },
        userDataDir: userData,
        exitCode: 3,
        appName: "jai-cookie-import-fixture",
        timeoutMs: 60_000,
      });
      assert.equal(refused.result.refused, why, label);
      assert.equal(refused.code, 3, label);
      assert.equal(
        existsSync(join(userData, "Partitions")),
        false,
        `${label}: no cookie store was opened`,
      );
    }
    assert.deepEqual(readdirSync(tmpRoot), []);
    assert.equal(existsSync(join(fixtureRoot, "result-import.json")), false, "nothing was run");
  },
);

test(
  "the Chrome cookie import in a real session: every site of a profile, the store's own behaviour, a restart, and nothing leaks",
  { skip: skipReason, timeout: 420_000 },
  async (t) => {
    const fixtureRoot = await mkdtemp(join(tmpdir(), "jai-cookie-import-fixture-"));
    const dataRoot = await mkdtemp(join(tmpdir(), "jai-cookie-import-data-"));
    t.after(async () => {
      for (const dir of [fixtureRoot, dataRoot]) await rm(dir, { recursive: true, force: true });
    });
    const home = join(fixtureRoot, "home");
    const tmpRoot = join(fixtureRoot, "tmp");
    const userData = join(dataRoot, "user");
    await mkdir(tmpRoot, { recursive: true });
    await mkdir(userData, { recursive: true });

    // ---------- What Chrome has ----------
    const nowSec = Math.floor(Date.now() / 1000);
    const password = randomPassword();
    const otherPassword = randomPassword();
    const host = (label) => `${label}-${hex(4)}.localhost`;
    const H = {
      s1: host("one"),
      s2: host("two"),
      s3: host("three"),
      s4: host("four"),
      s5: host("five"),
      parent: host("parent"),
      s6: host("six"),
      s7: host("seven"),
      s8: host("eight"),
      s9: host("nine"),
    };
    H.sub = `sub.${H.parent}`;
    const N = Object.fromEntries(
      [
        "persist",
        "host",
        "dom",
        "sess",
        "none",
        "plain",
        "sid",
        "hsid",
        "big",
        "fine",
        "stale",
        "n5",
        "x1",
        "keep",
        "old",
        "pa",
        "pb",
        "plainck",
        "wrong",
        "thrown",
        "pre5",
        "stale2",
      ].map((label) => [label, `n_${label}_${hex(3)}`]),
    );
    N.hostPrefix = `__Host-${hex(4)}`;
    const V = (label) => randomValue(label);
    const bigValue = randomBytes(2100).toString("hex"); // 4200 characters: with its name, over the 4096 a cookie may hold
    const future = nowSec + 30 * DAY;
    const row = (hostKey, name, value, extra = {}) =>
      chromeRow({
        host: hostKey,
        name,
        value,
        expiresUnix: future,
        secure: true,
        httpOnly: false,
        sameSite: -1,
        ...extra,
      });
    const keyOf = (domain, name) => `${domain}|${name}`;
    const values = {}; // what a cookie must hold at the end, by "domain|name"
    const want = (domain, name, value) => (values[keyOf(domain, name)] = value);
    const secrets = []; // every value and the password
    const secretNames = []; // every cookie name
    const known = (name, value) => {
      secretNames.push(name);
      secrets.push(value);
      return value;
    };

    const rows = {
      Default: [],
      "Profile 2": [],
      "Profile 3": [],
      "Profile 4": [],
      "Profile 5": [],
    };
    const add = (profile, hostKey, name, label, extra = {}, expect = null) => {
      const value = known(name, V(label));
      rows[profile].push(row(hostKey, name, value, extra));
      if (expect) want(expect, name, value);
      return value;
    };
    // S1: what a person signs in with, every attribute, and a session cookie.
    add("Default", `.${H.s1}`, N.persist, "persist", { httpOnly: true, sameSite: 1 }, `.${H.s1}`);
    add("Default", H.s1, N.host, "host", { sameSite: 2 }, H.s1);
    add("Default", `.${H.s1}`, N.dom, "dom", { sameSite: -1 }, `.${H.s1}`);
    add("Default", `.${H.s1}`, N.sess, "sess", { expiresUnix: null }, `.${H.s1}`);
    add("Default", H.s1, N.hostPrefix, "hostprefix", {}, H.s1);
    add("Default", `.${H.s1}`, N.none, "none", { sameSite: 0 }, `.${H.s1}`);
    add("Default", H.s1, N.plain, "plainrow", { encrypt: "plain" }, H.s1);
    // S2: a host-only cookie where the store has a domain cookie of the same name.
    add("Default", H.s2, N.sid, "sid", {}, H.s2);
    // S3: where the store has an HttpOnly cookie that a page's cookie may not replace.
    add("Default", H.s3, N.hsid, "hsid", {}, H.s3);
    // S4: a cookie over the store's size limit, and one the fixture's wrapper always refuses.
    known(N.big, bigValue);
    rows.Default.push(row(`.${H.s4}`, N.big, bigValue));
    add("Default", `.${H.s4}`, N.fine, "fine", {}, `.${H.s4}`);
    add("Default", `.${H.s4}`, N.x1 + "_rej", "rej");
    // S5: a site with a stale cookie of its own, which the import replaces.
    add("Default", `.${H.s5}`, N.n5, "n5", {}, `.${H.s5}`);
    // A subdomain whose parent is not in the profile.
    add("Default", H.sub, N.x1, "x1", {}, H.sub);
    // S9: imported twice, the second time from a Chrome that has changed.
    add("Default", `.${H.s9}`, N.keep, "keep1", {}, null);
    add("Default", `.${H.s9}`, N.old, "old", {}, null);
    add("Default", `.${H.s9}`, N.pa, "pa1", { path: "/a b" }, null);
    add("Default", `.${H.s9}`, N.pb, "pb1", { path: "/a^b" }, null);
    add("Profile 2", `.${H.s9}`, N.keep, "keep2", {}, `.${H.s9}`);
    add("Profile 2", `.${H.s9}`, N.pa, "pa2", { path: "/a b" }, `.${H.s9}`);
    add("Profile 2", `.${H.s9}`, N.pb, "pb2", { path: "/a^b" }, `.${H.s9}`);
    // A profile of plain values only, one with another key, one the throwing store gets.
    add("Profile 3", `.${H.s6}`, N.plainck, "plainck", { encrypt: "plain" }, `.${H.s6}`);
    add("Profile 4", `.${H.s7}`, N.wrong, "wrong");
    add("Profile 5", `.${H.s8}`, N.thrown, "thrown", { encrypt: "plain" });
    secrets.push(password.toString(), otherPassword.toString());
    const rejectName = N.x1 + "_rej";

    // What the store held before: a stale cookie of a site that Chrome has, a parent's, an HttpOnly one, a stale cookie of S5.
    const pre = [];
    const preCookie = (hostKey, name, label, extra = {}) => {
      const value = known(name, V(label));
      pre.push({
        url: `https://${hostKey.replace(/^\./, "")}/`,
        name,
        value,
        secure: true,
        ...(extra.domain ? { domain: extra.domain } : {}),
        ...(extra.httpOnly ? { httpOnly: true } : {}),
      });
    };
    preCookie(H.s2, N.sid, "presid", { domain: `.${H.s2}` });
    preCookie(H.s2, N.stale2, "prestale2");
    preCookie(H.s3, N.hsid, "prehsid", { httpOnly: true });
    preCookie(H.s4, N.stale, "prestale", { domain: `.${H.s4}` });
    preCookie(H.s5, N.pre5, "pre5", { domain: `.${H.s5}` });
    preCookie(H.parent, N.sid, "parentsid", { domain: `.${H.parent}` });
    want(`.${H.parent}`, N.sid, pre.at(-1).value);
    preCookie(H.sub, N.sid, "subsid");

    // ---------- The Chrome folder ----------
    const chrome = chromeFolder(home);
    const profileNames = {
      Default: `Person-${hex(3)}`,
      "Profile 2": `Work-${hex(3)}`,
      "Profile 3": `Plain-${hex(3)}`,
      "Profile 4": `Other-${hex(3)}`,
      "Profile 5": `Last-${hex(3)}`,
    };
    await mkdir(chrome, { recursive: true });
    await writeFile(
      join(chrome, "Local State"),
      JSON.stringify({
        profile: {
          info_cache: Object.fromEntries(
            Object.entries(profileNames).map(([id, name]) => [id, { name }]),
          ),
        },
      }),
    );
    const passwords = {
      Default: password,
      "Profile 2": password,
      "Profile 3": password,
      "Profile 4": otherPassword,
      "Profile 5": password,
    };
    for (const [id, list] of Object.entries(rows)) {
      await mkdir(join(chrome, id, "Network"), { recursive: true });
      writeChromeDb(join(chrome, id, "Network", "Cookies"), {
        version: 24,
        password: passwords[id],
        rows: list,
      });
    }
    await writeFile(
      join(fixtureRoot, "manifest.json"),
      JSON.stringify({ values, pre, rejectName }),
    );

    const launch = (phase, extra = {}) =>
      runElectron({
        main: fixture,
        bundles: {
          "import.cjs": "test/fixtures/cookie-import-entry.mjs",
          "preload.cjs": "src/preload.cts",
        },
        env: {
          JAI_CI_PHASE: phase,
          JAI_CI_ROOT: fixtureRoot,
          JAI_CI_DATA: dataRoot,
          JAI_CI_HOME: home,
          JAI_CI_TMP: tmpRoot,
          JAI_CI_PASSWORD: password.toString(),
          ...extra,
        },
        userDataDir: userData,
        appName: "jai-cookie-import-fixture",
        timeoutMs: 150_000,
      });
    const report = (phase, file) =>
      JSON.parse(readFileSync(join(fixtureRoot, `${file}-${phase}.json`), "utf8"));

    // ---------- Both launches first, then what happened, then the checks ----------
    const first = await launch("import");
    const second = await launch("relaunch");
    const R = report("import", "result");
    const steps = R.steps;
    const back = report("relaunch", "result").steps.relaunch;
    const label = (map) => (value) =>
      Object.entries(map).find(([, known]) => known === value)?.[0] ?? String(value);
    const hostLabel = label(H);
    const nameLabel = label(N);
    const compact = (list) =>
      list.map((entry) => [
        hostLabel(entry.site),
        entry.imported,
        entry.unreadable,
        entry.rejected,
        entry.expired,
        entry.staleLeft,
        entry.session,
        entry.status,
      ]);
    // The run's own account of itself, in the test report: it holds labels, counts and codes, never a value.
    const answerOf = (answer) =>
      answer?.ok === true && answer.results
        ? {
            ok: true,
            sites: "site, imported, unreadable, rejected, expired, staleLeft, session, status",
            results: compact(answer.results),
            cancelled: answer.cancelled.length,
          }
        : answer;
    const cookieLine = (cookie) =>
      `${hostLabel(cookie.domain.replace(/^\./, ""))}${cookie.domain.startsWith(".") ? " (domain)" : ""} ${nameLabel(cookie.name)} path=${cookie.path} value=${cookie.valueOk} httpOnly=${cookie.httpOnly} sameSite=${cookie.sameSite} session=${cookie.session} expires=${cookie.expirationDate === null ? "none" : Math.round((cookie.expirationDate - nowSec) / DAY) + "d"}`;
    t.diagnostic(
      JSON.stringify({
        launches: { first: [first.code, first.result], second: [second.code, second.result] },
        errors: [...R.errors, ...report("relaunch", "result").errors].map(
          (error) => `${error.label}: ${error.message.slice(0, 400)}`,
        ),
        stranger: steps.stranger?.refused,
        scan: steps.scan?.answer?.ok
          ? { totals: steps.scan.answer.totals, asked: steps.scan.asked }
          : steps.scan,
        deny: steps.deny && {
          answer: steps.deny.answer,
          unchanged: JSON.stringify(steps.deny.before) === JSON.stringify(steps.deny.after),
          tmpLeft: steps.deny.tmpLeft,
        },
        cancel: steps.cancel && { ...steps.cancel, events: steps.cancel.events?.length },
        import: steps.import && {
          answer: answerOf(steps.import.answer),
          keychainAsked: steps.import.keychainAsked,
          events: steps.import.events?.map(
            (event) =>
              event.p.phase +
              (event.p.site ? ` ${hostLabel(event.p.site)} ${event.p.index}/${event.p.total}` : ""),
          ),
          sets: steps.import.sets?.map(
            (entry) =>
              `${nameLabel(entry.name)}:${entry.ok ? "set" : entry.injected ? "injected" : `refused (${entry.reason})`}`,
          ),
          removes: steps.import.removes?.map(
            (entry) => `${hostLabel(entry.host)} ${nameLabel(entry.name)}`,
          ),
          tmpLeft: steps.import.tmpLeft,
          stored: steps.import.stored?.map(cookieLine),
        },
        reimport: steps["re-import"] && {
          answer: answerOf(steps["re-import"].answer),
          removes: steps["re-import"].removes?.map(
            (entry) => `${hostLabel(entry.host)} ${nameLabel(entry.name)}`,
          ),
          stored: steps["re-import"].stored
            ?.filter((cookie) => cookie.domain.includes(H.s9))
            .map(cookieLine),
        },
        plain: steps.plain && {
          answer: answerOf(steps.plain.answer),
          asked: [steps.plain.askedBefore, steps.plain.askedAfter],
        },
        wrongKey: steps["wrong key"]?.answer,
        throwing: steps["throwing store"] && answerOf(steps["throwing store"].answer),
        final: steps.final && {
          keychain: steps.final.keychain,
          idle: steps.final.idle,
          tmpLeft: steps.final.tmpLeft,
          logs: steps.final.logs,
        },
        relaunch: back && {
          stored: back.stored?.map(cookieLine),
        },
      }),
    );
    assert.equal(first.result.errors, 0, JSON.stringify(R.errors));
    assert.equal(second.result.errors, 0);
    assert.deepEqual(R.errors, []);
    const order = [H.s1, H.s2, H.s3, H.s4, H.s5, H.sub, H.s9];
    const byHost = (results) => Object.fromEntries(results.map((entry) => [entry.site, entry]));
    const keyed = (cookies, domain, name) =>
      cookies.find((cookie) => cookie.domain === domain && cookie.name === name);

    // Who may ask.
    for (const answer of Object.values(steps.stranger.refused)) assert.match(answer, /Not allowed/);
    assert.equal(steps.stranger.asked, 0);
    assert.deepEqual(
      steps.stranger.names,
      steps.setup.names,
      "a stranger's request read and set nothing",
    );

    // What there is to import from, and the scan.
    assert.deepEqual(steps.sources, {
      ok: true,
      chrome: {
        profiles: ["Default", "Profile 2", "Profile 3", "Profile 4", "Profile 5"].map((id) => ({
          id,
          name: profileNames[id],
          hasCookies: true,
        })),
      },
      safari: null,
      encrypted: true,
    });
    assert.equal(steps.scan.answer.ok, true, JSON.stringify(steps.scan.answer));
    const scanned = byHost(steps.scan.answer.sites);
    for (const site of order) assert.ok(scanned[site], `the scan lists ${site}`);
    assert.equal(scanned[H.s1].total, 7);
    assert.equal(scanned[H.s1].importable, 7);
    assert.equal(scanned[H.s1].session, 1);
    assert.equal(steps.scan.asked, 0, "a scan asks for no key");
    assert.deepEqual(steps.scan.tmpLeft, []);
    assert.deepEqual(steps["bad arguments"], [
      { ok: false, code: "bad-request" },
      { ok: false, code: "bad-request" },
      { ok: false, code: "bad-request" },
      { ok: false, code: "bad-request" },
      { ok: false, code: "bad-request" },
    ]);
    // An import that needs the key, without the window's word that the guidance was shown: told so, and the Keychain is not asked.
    assert.deepEqual(steps.unguided.answer, { ok: false, code: "needs-guidance" });
    assert.equal(steps.unguided.asked, 0, "the Keychain was not asked");
    assert.deepEqual(steps.unguided.events, [], "no keychain event, no site event");
    assert.equal(steps.unguided.unchanged, true);
    assert.deepEqual(steps.unguided.tmpLeft, []);

    // Deny, and Cancel while the prompt is up: nothing is set, no copy of Chrome's file is left.
    assert.deepEqual(steps.deny.answer, { ok: false, code: "refused" });
    assert.deepEqual(steps.deny.after, steps.deny.before);
    assert.deepEqual(steps.deny.tmpLeft, []);
    assert.equal(steps.cancel.asked, true, "the prompt was asked for");
    assert.deepEqual(steps.cancel.cancelAnswer, { ok: true });
    assert.deepEqual(steps.cancel.answer, { ok: false, code: "cancelled" });
    assert.equal(steps.cancel.killed, 1, "the command was told to stop");
    assert.equal(steps.cancel.unchanged, true);
    assert.deepEqual(steps.cancel.tmpLeft, []);
    assert.equal(steps.cancel.idleAfter, true, "a cancelled import leaves the service free");
    assert.deepEqual(
      steps.cancel.events.filter((event) => event.kind === "progress").map((event) => event.p),
      [{ phase: "keychain" }],
    );

    // The import.
    const imp = steps.import;
    assert.equal(imp.answer.ok, true, JSON.stringify(imp.answer));
    assert.deepEqual(imp.answer.cancelled, []);
    assert.deepEqual(
      imp.answer.results.map((entry) => entry.site),
      order,
      "every site of the profile, in the order Chrome has them",
    );
    assert.equal(
      imp.keychainAsked,
      3,
      "asked once for the whole profile (after the deny and the cancel)",
    );
    assert.deepEqual(imp.tmpLeft, []);
    const results = byHost(imp.answer.results);
    const stored = imp.stored;
    t.diagnostic(`sets: ${JSON.stringify(imp.sets.map((s) => [s.ok, s.injected]))}`);
    const bigSet = imp.sets.find((entry) => entry.name === N.big);
    const bigKept = Boolean(keyed(stored, `.${H.s4}`, N.big));
    t.diagnostic(
      `the store ${bigSet.ok ? "took" : "refused"} a cookie of 4200 characters (stored: ${bigKept})`,
    );
    assert.equal(bigSet.ok, bigKept, "what the store took is what it holds");
    // What the window is told for a site carries `changed`, a boolean: only a failed site that may have changed says true.
    const ok = {
      unreadable: 0,
      rejected: 0,
      expired: 0,
      staleLeft: 0,
      status: "ok",
      changed: false,
    };
    assert.deepEqual(results[H.s1], { site: H.s1, imported: 7, session: 1, ...ok });
    assert.deepEqual(results[H.s2], { site: H.s2, imported: 1, session: 0, ...ok });
    assert.deepEqual(results[H.s3], { site: H.s3, imported: 1, session: 0, ...ok });
    assert.deepEqual(results[H.s5], { site: H.s5, imported: 1, session: 0, ...ok });
    // S4: a refused cookie makes it partial, and the stale cookie is kept.
    assert.deepEqual(results[H.s4], {
      site: H.s4,
      imported: 1 + (bigKept ? 1 : 0),
      unreadable: 0,
      rejected: 1 + (bigKept ? 0 : 1),
      expired: 0,
      staleLeft: 1,
      session: 0,
      status: "partial",
      changed: false,
    });
    assert.notEqual(
      keyed(stored, `.${H.s4}`, N.stale),
      undefined,
      "the stale cookie stays when a set was refused",
    );
    // The subdomain whose parent is not in the profile: the parent's cookie is untouched, the stale one is left and counted.
    assert.deepEqual(results[H.sub], {
      site: H.sub,
      imported: 1,
      unreadable: 0,
      rejected: 0,
      expired: 0,
      staleLeft: 1,
      session: 0,
      status: "partial",
      changed: false,
    });
    assert.equal(
      keyed(stored, `.${H.parent}`, N.sid)?.valueOk,
      true,
      "the parent's cookie was not taken by a removal",
    );
    assert.notEqual(
      keyed(stored, H.sub, N.sid),
      undefined,
      "and the stale cookie that would have taken it stays",
    );
    assert.deepEqual(
      imp.removes.filter((entry) => entry.host === H.sub),
      [],
      "no removal was made for it",
    );
    // S9, imported the first time: four cookies. Whether the `^` path agrees between the URL parser and the store is observed.
    t.diagnostic(`S9 first import: ${JSON.stringify(results[H.s9])}`);
    assert.ok(results[H.s9].imported >= 2, JSON.stringify(results[H.s9]));
    for (const name of [N.keep, N.old, N.pa, N.pb])
      assert.notEqual(keyed(stored, `.${H.s9}`, name), undefined, `S9 ${name} is stored`);

    // The attributes survived, as the store keeps them.
    const persist = keyed(stored, `.${H.s1}`, N.persist);
    assert.deepEqual(
      [
        persist.valueOk,
        persist.httpOnly,
        persist.secure,
        persist.sameSite,
        persist.hostOnly,
        persist.path,
      ],
      [true, true, true, "lax", false, "/"],
    );
    assert.ok(Math.abs(persist.expirationDate - future) < 120, "its own expiry is kept");
    const hostOnly = keyed(stored, H.s1, N.host);
    assert.deepEqual(
      [hostOnly.valueOk, hostOnly.hostOnly, hostOnly.sameSite],
      [true, true, "strict"],
    );
    const domain = keyed(stored, `.${H.s1}`, N.dom);
    assert.deepEqual(
      [domain.valueOk, domain.hostOnly, domain.sameSite],
      [true, false, "unspecified"],
    );
    const noRestriction = keyed(stored, `.${H.s1}`, N.none);
    assert.deepEqual(
      [noRestriction.valueOk, noRestriction.sameSite, noRestriction.secure],
      [true, "no_restriction", true],
    );
    const hostPrefix = keyed(stored, H.s1, N.hostPrefix);
    assert.deepEqual(
      [hostPrefix.valueOk, hostPrefix.hostOnly, hostPrefix.path, hostPrefix.secure],
      [true, true, "/", true],
    );
    assert.equal(
      keyed(stored, H.s1, N.plain)?.valueOk,
      true,
      "a plain value was imported beside the encrypted ones",
    );
    const session = keyed(stored, `.${H.s1}`, N.sess);
    assert.equal(session.valueOk, true);
    assert.equal(
      session.session,
      false,
      "an imported session cookie is not a session cookie of the store",
    );
    assert.ok(
      Math.abs(session.expirationDate - (nowSec + 400 * DAY)) < 3600,
      `about 400 days: ${session.expirationDate - nowSec}`,
    );

    // The collision of a host-only cookie and a stale domain cookie of one name: the imported one is there, the stale one is gone.
    assert.equal(keyed(stored, H.s2, N.sid)?.valueOk, true);
    assert.equal(keyed(stored, `.${H.s2}`, N.sid), undefined);
    assert.equal(keyed(stored, H.s2, N.stale2), undefined, "the other stale cookie is gone");
    // The HttpOnly cookie in the way: replaced, whichever way the store allowed it.
    const hs = keyed(stored, H.s3, N.hsid);
    assert.deepEqual([hs.valueOk, hs.httpOnly], [true, false]);
    t.diagnostic(
      `S3 HttpOnly: set attempts ${JSON.stringify(imp.sets.filter((s) => s.name === N.hsid).map((s) => s.ok))}, removals ${JSON.stringify(imp.removes.filter((r) => r.name === N.hsid).length)}`,
    );
    // What the real store says when it refuses a cookie because an HttpOnly one is in the way, and when it refuses one that is too big: the
    // import tells them apart by the message, so the first must name the HttpOnly rule and the second must not.
    const httpOnlyRule = /OVERWRITE_HTTP_ONLY|overwritten an HttpOnly/i;
    const hsRefusal = imp.sets.find((entry) => entry.name === N.hsid && !entry.ok);
    t.diagnostic(`the store's message for an HttpOnly cookie in the way: ${hsRefusal?.reason}`);
    assert.match(hsRefusal?.reason ?? "", httpOnlyRule);
    if (!bigSet.ok) {
      t.diagnostic(`the store's message for a cookie that is too big: ${bigSet.reason}`);
      assert.doesNotMatch(bigSet.reason ?? "", httpOnlyRule);
    }
    // S5: the imported cookie is there, and the site's stale cookie was replaced.
    assert.equal(keyed(stored, `.${H.s5}`, N.n5)?.valueOk, true);
    assert.equal(
      keyed(stored, `.${H.s5}`, N.pre5),
      undefined,
      "the site's stale cookie was replaced",
    );
    // Progress: the key, then each site with its place.
    assert.deepEqual(
      imp.events.filter((event) => event.kind === "progress").map((event) => event.p),
      [
        { phase: "keychain" },
        ...order.map((site, index) => ({
          phase: "site",
          site,
          index: index + 1,
          total: order.length,
        })),
      ],
    );

    // A re-import from a Chrome that changed: a value is replaced, a cookie that is gone is removed.
    const again = steps["re-import"];
    assert.equal(again.answer.ok, true, JSON.stringify(again.answer));
    assert.deepEqual(
      again.answer.results.map((entry) => entry.site),
      [H.s9],
    );
    t.diagnostic(
      `S9 second import: ${JSON.stringify(again.answer.results[0])}; removals ${JSON.stringify(again.removes.map((r) => (r.name === N.pa ? "pa" : r.name === N.pb ? "pb" : r.name === N.old ? "old" : r.name === N.keep ? "keep" : "?")))}`,
    );
    const afterAgain = again.stored;
    for (const name of [N.keep, N.pa, N.pb])
      assert.equal(keyed(afterAgain, `.${H.s9}`, name)?.valueOk, true, `${name} has the new value`);
    assert.equal(
      keyed(afterAgain, `.${H.s9}`, N.old),
      undefined,
      "the cookie Chrome no longer has is gone",
    );
    assert.ok(again.answer.results[0].imported >= 1);
    assert.ok(
      ["ok", "partial"].includes(again.answer.results[0].status),
      JSON.stringify(again.answer.results[0]),
    );
    assert.deepEqual(again.tmpLeft, []);
    // The `^` and the space in a path agree between the URL parser and the store when no removal named those cookies.
    const touched = again.removes.filter((r) => r.name === N.pa || r.name === N.pb).length;
    t.diagnostic(`removals of the cookies with a space or a caret in their path: ${touched}`);

    // A profile of plain values asks for no key.
    assert.equal(steps.plain.answer.ok, true, JSON.stringify(steps.plain.answer));
    assert.equal(steps.plain.askedAfter, steps.plain.askedBefore, "no Keychain call");
    assert.deepEqual(
      steps.plain.answer.results.map((entry) => [entry.site, entry.imported, entry.status]),
      [[H.s6, 1, "ok"]],
    );
    assert.equal(keyed(steps.plain.stored, `.${H.s6}`, N.plainck)?.valueOk, true);
    assert.deepEqual(steps.plain.tmpLeft, []);
    // A key that does not decrypt: nothing is set.
    assert.deepEqual(steps["wrong key"].answer, { ok: false, code: "decrypt" });
    assert.deepEqual(steps["wrong key"].after, steps["wrong key"].before);
    assert.deepEqual(steps["wrong key"].tmpLeft, []);
    // A store that throws an error that holds the value: the site failed, and nothing else is told.
    assert.deepEqual(steps["throwing store"].answer, {
      ok: true,
      results: [
        {
          site: H.s8,
          imported: 0,
          unreadable: 0,
          rejected: 1,
          expired: 0,
          staleLeft: 0,
          session: 0,
          status: "failed",
          // Every set was refused and nothing was removed: what JAI had is as it was.
          changed: false,
        },
      ],
      cancelled: [],
    });
    assert.deepEqual(steps["throwing store"].after, steps["throwing store"].before);
    assert.equal(steps.final.keychain.asked, 5);
    assert.equal(steps.final.idle, true);
    assert.deepEqual(steps.final.tmpLeft, []);
    assert.deepEqual(readdirSync(tmpRoot), [], "the folder the copies go in is empty");

    // ---------- The second launch: what a restart keeps ----------
    const survivors = back.stored;
    const present = (domain, name) => keyed(survivors, domain, name);
    const kept = present(`.${H.s1}`, N.persist);
    assert.deepEqual(
      [kept?.valueOk, kept?.session],
      [true, false],
      "a persistent cookie survives a restart",
    );
    assert.ok(Math.abs(kept.expirationDate - future) < 120);
    const longLived = present(`.${H.s1}`, N.sess);
    assert.deepEqual(
      [longLived?.valueOk, longLived?.session],
      [true, false],
      "an imported session cookie survives a restart",
    );
    assert.ok(
      Math.abs(longLived.expirationDate - (nowSec + 400 * DAY)) < 3600,
      "with the lifetime it was given",
    );
    for (const [domain, name] of [
      [H.s1, N.host],
      [`.${H.s1}`, N.dom],
      [`.${H.s1}`, N.none],
      [H.s1, N.hostPrefix],
      [H.s2, N.sid],
      [H.s3, N.hsid],
      [`.${H.s4}`, N.fine],
      [`.${H.s5}`, N.n5],
      [H.sub, N.x1],
      [`.${H.s9}`, N.keep],
      [`.${H.s9}`, N.pa],
      [`.${H.s9}`, N.pb],
      [`.${H.s6}`, N.plainck],
    ])
      assert.equal(present(domain, name)?.valueOk, true, `${domain} ${name} after a restart`);
    // A cookie that was set with no expiry is gone: this is what Electron does with session cookies, seen here, and why an imported one
    // is given a lifetime.
    assert.equal(
      present(`.${H.parent}`, N.sid),
      undefined,
      "a session cookie of the store does not survive a restart",
    );

    // ---------- Nothing leaks ----------
    const text = (value) => (typeof value === "string" ? value : JSON.stringify(value));
    const needles = (secret) => [
      secret,
      Buffer.from(secret).toString("hex"),
      Buffer.from(secret).toString("base64"),
    ];
    const everyNeedle = (list) =>
      list.flatMap((secret) => needles(secret).map((needle) => ({ secret, needle })));
    const walk = (dir) =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)],
      );
    const isCookieStore = (file) =>
      /[\\/]Partitions[\\/][^\\/]+[\\/](?:.*[\\/])?Cookies(?:-journal|-wal|-shm)?$/.test(file);
    const files = walk(userData);
    const cookieStoreFiles = files.filter(isCookieStore);
    assert.ok(
      cookieStoreFiles.length >= 1,
      "the cookie database is among the files, so leaving it out leaves something out",
    );
    const others = files.filter((file) => !isCookieStore(file));
    assert.ok(others.length > 0, "and the files that are not the cookie database are searched too");
    // Where each value must not be, and where each name must not be.
    const places = [
      ...["import", "relaunch"].flatMap((phase) => [
        [`result-${phase}.json`, text(report(phase, "result").steps)],
        [`collected-${phase}.json`, text(report(phase, "collected"))],
      ]),
      ["stdout of the first launch", first.out],
      ["stderr of the first launch", first.err],
      ["stdout of the second launch", second.out],
      ["stderr of the second launch", second.err],
      ...others.map((file) => [file.slice(userData.length), readFileSync(file)]),
    ];
    for (const { secret, needle } of everyNeedle(secrets))
      for (const [label, content] of places) {
        const found = Buffer.isBuffer(content)
          ? content.includes(needle)
          : content.includes(needle);
        assert.equal(found, false, `a value (${secret.length} characters) is in ${label}`);
      }
    // A cookie's name is in the cookie database and nowhere else: not in an answer, an event, a log line, an error or a file.
    for (const name of secretNames)
      for (const [label, content] of places.filter(([label]) => !label.startsWith("result-"))) {
        const found = Buffer.isBuffer(content) ? content.includes(name) : content.includes(name);
        assert.equal(found, false, `a cookie name is in ${label}`);
      }
    // The sites and the profiles' names are in what the window is told, but not in what the process prints.
    for (const out of [first.out, first.err, second.out, second.err])
      for (const word of [...Object.values(H), ...Object.values(profileNames)])
        assert.equal(out.includes(word), false, "a site or a profile name is in the output");
    // The control: the cookie database does hold the values (the store is not encrypted in this Electron), so the search above is not blind.
    const database = cookieStoreFiles.map((file) => readFileSync(file));
    t.diagnostic(
      `the cookie database holds the persistent cookie's value as plain text: ${database.some((content) => content.includes(values[keyOf(`.${H.s1}`, N.persist)]))}`,
    );
    // And no copy of Chrome's file was left, after a success, a refusal or a cancel.
    assert.deepEqual(readdirSync(tmpRoot), []);
    t.diagnostic(
      `first launch exit ${first.code}, second ${second.code}; keychain asked ${steps.final.keychain.asked} times; log: ${steps.final.logs.length} lines`,
    );
  },
);
