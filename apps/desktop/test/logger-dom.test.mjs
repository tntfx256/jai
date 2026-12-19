// Settings > Plugins > Logger (docs/design/settings-logger.md): the row reads the main process's status when the section opens, saves
// a type as the `logger` setting, shows File's caps only for File, asks before a lower cap removes saved logs, and shows the saved logs,
// the launch switch, a folder that can't be written and a failed save.
import test, { after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { stop as stopEsbuild } from "esbuild";
import React from "react";
import dom from "./fixtures/dom.mjs";
import { load } from "./fixtures/renderer-load.mjs";
import {
  APP_LOGGER,
  LOG_DEFAULTS,
  LOG_PRESETS,
  loggers,
} from "../../../packages/plugins/logger/src/logging.ts";

const { SettingsDialog } = await load("SettingsDialog");
const { loggerChoices, fileOptions, fileDefaults } = await load("Logger");
await stopEsbuild();
after(() => dom.close());
afterEach(() => dom.document.body.replaceChildren());
const h = React.createElement;
const { settle, run } = dom;
const doc = dom.document;
const MB = 1024 * 1024;

const base = {
  value: "file@1",
  defaultTag: "file@1",
  caps: { keepDays: 14, fileMB: 64, totalMB: 1024 },
  saved: { bytes: 312 * MB, days: 9 },
};

function fakeApi(status, { failSave = false, over = { files: 0, bytes: 0, days: 0 } } = {}) {
  const calls = [];
  const api = {
    providerStatus: async () => [],
    getSettings: async () => ({}),
    routes: async () => [],
    instructionsStatus: async () => ({
      value: "jai@1",
      defaultTag: "jai@1",
      scope: "global",
      files: [],
      skipped: [],
    }),
    memoryStatus: async () => ({
      value: "learned@4",
      defaultTag: "learned@4",
      available: ["learned@1", "learned@2", "learned@3", "learned@4", "none@1"],
    }),
    skillsStatus: async () => ({
      value: "workspace@2",
      defaultTag: "workspace@2",
      available: ["none@1", "workspace@1", "workspace@2"],
    }),
    loggerStatus: async () => {
      calls.push(["status"]);
      return structuredClone(status);
    },
    logsOverCaps: async (caps) => {
      calls.push(["over", caps]);
      return over;
    },
    showLogs: async (chatId) => {
      calls.push(["show", chatId ?? null]);
      return true;
    },
    chatHasLogs: async () => false,
    setSetting: async (key, value) => {
      calls.push(["set", key, value]);
      if (failSave) throw new Error("secret text");
      if (key === "logger") status = { ...status, value };
      else {
        const cap = { logKeepDays: "keepDays", logFileMB: "fileMB", logTotalMB: "totalMB" }[key];
        status = { ...status, caps: { ...status.caps, [cap]: value } };
      }
      return {};
    },
    permissions: {},
  };
  return { api, calls };
}

// Rows are folded to a line: Logger is opened as a person would, by clicking its name, once the pane is drawn.
const row = () => doc.querySelector('[data-plugin="logger"]');
const open = async (api) => {
  const view = await dom.mount(
    h(SettingsDialog, { open: true, onClose() {}, api, preview: true, initialSection: "plugins" }),
  );
  const name = row().querySelector(".plugin-trigger");
  if (name.getAttribute("aria-expanded") === "false") await run(() => name.click());
  return view;
};
const select = (label) => doc.querySelector(`select[aria-label="${label}"]`);
const surfaceText = () => doc.querySelector(".settings-surface").textContent;
const choose = (label, value) =>
  run(() => {
    const el = select(label);
    Object.getOwnPropertyDescriptor(dom.win.HTMLSelectElement.prototype, "value").set.call(
      el,
      String(value),
    );
    el.dispatchEvent(new dom.win.Event("change", { bubbles: true }));
  });
const button = (name) => [...doc.querySelectorAll("button")].find((b) => b.textContent === name);
const dialog = () =>
  doc.querySelector('[role="alertdialog"], [role="dialog"]:not(.settings-window)');

test("the menus offer only loggers and caps the engine has, in Nick's order, with the app's defaults", () => {
  assert.deepEqual(
    loggerChoices.map((c) => c.tag),
    ["none@1", "console@1", "file@1"],
  );
  for (const { tag } of loggerChoices) assert.ok(Object.hasOwn(loggers, tag), tag);
  assert.ok(loggerChoices.some((c) => c.tag === APP_LOGGER));
  for (const key of ["keepDays", "fileMB", "totalMB"]) {
    assert.deepEqual([...fileOptions[key].values], [...LOG_PRESETS[key]], key);
    assert.equal(fileOptions[key].default, LOG_DEFAULTS[key], key);
  }
  assert.deepEqual(fileDefaults, { ...LOG_DEFAULTS });
});

test("File shows its caps and the saved logs; Console hides the caps and says how long logs are kept", async () => {
  const { api, calls } = fakeApi(base);
  const view = await open(api);
  await settle(20);
  assert.equal(select("Logger").value, "file@1");
  assert.deepEqual(
    [...select("Logger").options].map((o) => o.textContent),
    ["None", "Console", "File (default)"],
  );
  assert.equal(select("Keep logs for").value, "14");
  assert.deepEqual(
    [...select("Total size").options].map((o) => o.textContent),
    ["256 MB", "1 GB (default)", "5 GB"],
  );
  assert.match(surfaceText(), /Saved logs: 312 MB over 9 days/);
  assert.doesNotMatch(surfaceText(), /each kept/);
  await run(() => button("Show Logs in Finder").click());
  await choose("Logger", "console@1");
  await settle(20);
  assert.deepEqual(calls, [["status"], ["show", null], ["set", "logger", "console@1"], ["status"]]);
  assert.equal(select("Keep logs for"), null);
  assert.match(surfaceText(), /Saved logs: 312 MB over 9 days, each kept 14 days/);
  await view.unmount();
});

test("a lower cap that removes saved logs asks first; Cancel keeps them, Remove Older Logs saves", async () => {
  const { api, calls } = fakeApi(base, { over: { files: 6, bytes: 208 * MB, days: 6 } });
  const view = await open(api);
  await settle(20);
  await choose("Keep logs for", 3);
  await settle(30);
  assert.match(dialog().textContent, /Keep logs for 3 days\?/);
  assert.match(dialog().textContent, /Logs from 6 older days, 208 MB, are removed now\./);
  await run(() => button("Cancel").click());
  await settle(30);
  assert.ok(!calls.some(([kind]) => kind === "set"));
  await choose("Keep logs for", 3);
  await settle(30);
  await run(() => button("Remove Older Logs").click());
  await settle(30);
  assert.deepEqual(
    calls.filter(([k]) => k === "set"),
    [["set", "logKeepDays", 3]],
  );
  // A higher cap, or a smaller file cap, removes nothing now and saves at once.
  calls.length = 0;
  await choose("Total size", 5120);
  await choose("Largest file", 16);
  await settle(30);
  assert.deepEqual(
    calls.filter(([k]) => k !== "status"),
    [
      ["set", "logTotalMB", 5120],
      ["set", "logFileMB", 16],
    ],
  );
  await view.unmount();
});

test("a lower cap that removes nothing saves without asking", async () => {
  const { api, calls } = fakeApi(base);
  const view = await open(api);
  await settle(20);
  await choose("Total size", 256);
  await settle(30);
  assert.equal(dialog(), null);
  assert.deepEqual(
    calls.filter(([k]) => k !== "status"),
    [
      ["over", { totalMB: 256 }],
      ["set", "logTotalMB", 256],
    ],
  );
  await view.unmount();
});

test("a launch switch fixes the type only; nothing saved disables Show Logs in Finder", async () => {
  const { api } = fakeApi({ ...base, launchSwitch: "file@1", saved: { bytes: 0, days: 0 } });
  const view = await open(api);
  await settle(20);
  assert.equal(select("Logger").disabled, true);
  assert.equal(select("Keep logs for").disabled, false);
  assert.match(surfaceText(), /Set by --jai-log=file@1 for this launch\./);
  assert.match(surfaceText(), /No logs saved\./);
  assert.equal(button("Show Logs in Finder").disabled, true);
  await view.unmount();
});

test("a folder that can't be written, a saved logger this version lacks, and a failed save each say so", async () => {
  let { api } = fakeApi({ ...base, writeError: "the disk is full", unknownSaved: "file@2" });
  let view = await open(api);
  await settle(20);
  assert.match(
    surfaceText(),
    /Can’t write to the logs folder: the disk is full\. Nothing is recorded until it can\./,
  );
  assert.match(surfaceText(), /The saved logger file@2 isn’t in this version, so JAI uses File\./);
  await view.unmount();

  ({ api } = fakeApi(base, { failSave: true }));
  view = await open(api);
  await settle(20);
  await choose("Logger", "none@1");
  await settle(20);
  assert.match(surfaceText(), /Couldn’t save that choice\./);
  assert.doesNotMatch(surfaceText(), /secret text/);
  await view.unmount();
});
