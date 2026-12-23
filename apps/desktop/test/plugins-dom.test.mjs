// Settings > Plugins (docs/design/settings-plugins.md): the instructions row reads the main process's status when the section opens, saves a
// choice as the `instructions` setting and the scope as `instructionsScope`, reads the status again, and shows the files every chat gets,
// a launch switch, a skipped file and a failed save.
import test, { after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { stop as stopEsbuild } from "esbuild";
import React from "react";
import dom from "./fixtures/dom.mjs";
import { load } from "./fixtures/renderer-load.mjs";
import {
  APP_INSTRUCTIONS,
  instructionSets,
} from "../../../packages/plugins/instructions/src/instructions.ts";
import { skillSystems } from "../../../packages/plugins/skills/src/skills.ts";
import { APP_CONTEXT, contextSystems } from "../../../packages/plugins/context/src/slots.ts";

const { PluginsDialog } = await load("PluginsDialog");
const { instructionsChoices } = await load("Instructions");
const { skillChoices } = await load("Skills");
const { contextChoices } = await load("Context");
await stopEsbuild();
after(() => dom.close());
afterEach(() => dom.document.body.replaceChildren());
const h = React.createElement;
const { settle, run } = dom;
const doc = dom.document;

const jai = {
  value: "jai@1",
  defaultTag: "jai@1",
  scope: "global",
  files: [{ path: "~/.agents/AGENTS.md" }],
  skipped: [],
};

function fakeApi(status, { failSave = false } = {}) {
  const calls = [];
  const api = {
    providerStatus: async () => [],
    getSettings: async () => ({}),
    routes: async () => [],
    instructionsStatus: async () => {
      calls.push(["status"]);
      return { ...status };
    },
    setSetting: async (key, value) => {
      calls.push(["set", key, value]);
      if (failSave) throw new Error("secret text");
      status = key === "instructions" ? { ...status, value } : { ...status, scope: value };
      return {};
    },
    // The Logger row beside it (logger-dom.test.mjs tests it): the app's default, nothing saved.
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
    loggerStatus: async () => ({
      value: "file@1",
      defaultTag: "file@1",
      caps: { keepDays: 14, fileMB: 64, totalMB: 1024 },
      saved: { bytes: 0, days: 0 },
    }),
    logsOverCaps: async () => ({ files: 0, bytes: 0, days: 0 }),
    showLogs: async () => false,
    chatHasLogs: async () => false,
    permissions: {},
  };
  return { api, calls };
}

// Rows are folded to a line: the ones named are opened as a person would, by clicking their name, once the pane is drawn.
const rowOf = (id) => doc.querySelector(`[data-plugin="${id}"]`);
const folded = (id) =>
  rowOf(id).querySelector(".plugin-trigger").getAttribute("aria-expanded") === "false";
const unfold = (id) => run(() => rowOf(id).querySelector(".plugin-trigger").click());
const open = async (api, ...rows) => {
  const view = await dom.mount(
    h(PluginsDialog, { open: true, onClose() {}, api, preview: true, initialView: "plugins" }),
  );
  for (const id of rows) if (folded(id)) await unfold(id);
  return view;
};
const select = () => doc.querySelector('select[aria-label="Instructions"]');
const scopeSelect = () => doc.querySelector('select[aria-label="Scope"]');
const surfaceText = () => doc.querySelector(".settings-surface").textContent;
const choose = (value, el = select()) =>
  run(() => {
    Object.getOwnPropertyDescriptor(dom.win.HTMLSelectElement.prototype, "value").set.call(
      el,
      value,
    );
    el.dispatchEvent(new dom.win.Event("change", { bubbles: true }));
  });

test("the menu offers the three tools, then JAI, each a tag the engine has, with the app's default among them", () => {
  assert.deepEqual(
    instructionsChoices.map((c) => c.tag),
    ["claude-code@1", "codex@1", "gemini-cli@1", "jai@1"],
  );
  for (const { tag } of instructionsChoices) assert.ok(Object.hasOwn(instructionSets, tag), tag);
  assert.ok(instructionsChoices.some((c) => c.tag === APP_INSTRUCTIONS));
});

test("Plugins shows the choice, scope and files in use, saves a choice and reads the status again", async () => {
  const { api, calls } = fakeApi(jai);
  const view = await open(api, "instructions");
  await settle(20);
  assert.equal(doc.querySelector(".settings-surface").getAttribute("aria-label"), "Plugins");
  assert.equal(select().value, "jai@1");
  assert.equal(select().disabled, false);
  assert.deepEqual(
    [...select().options].map((o) => o.textContent),
    ["Claude Code", "Codex", "Gemini CLI", "JAI (default)"],
  );
  assert.equal(scopeSelect().value, "global");
  assert.deepEqual(
    [...scopeSelect().options].map((o) => o.textContent),
    ["Global (default)", "Local"],
  );
  assert.match(
    surfaceText(),
    /Every chat gets these, then its folder’s own:~\/\.agents\/AGENTS\.md/,
  );
  api.instructionsStatus = async () => {
    calls.push(["status"]);
    return {
      ...jai,
      value: "claude-code@1",
      files: [{ path: "~/.claude/CLAUDE.md" }, { path: "~/.agents/AGENTS.md", note: "imported" }],
    };
  };
  await choose("claude-code@1");
  await settle(20);
  assert.deepEqual(calls, [["status"], ["set", "instructions", "claude-code@1"], ["status"]]);
  assert.equal(select().value, "claude-code@1");
  assert.match(surfaceText(), /CLAUDE\.md files, \.claude\/rules and @ imports/);
  assert.match(surfaceText(), /~\/\.claude\/CLAUDE\.md~\/\.agents\/AGENTS\.md · imported/);
  await view.unmount();
});

test("Scope is saved as instructionsScope; under Local no home files are listed", async () => {
  const { api, calls } = fakeApi(jai);
  const first = api.instructionsStatus;
  const view = await open(api, "instructions");
  await settle(20);
  api.instructionsStatus = async () => ({ ...(await first()), files: [] });
  await choose("local", scopeSelect());
  await settle(20);
  assert.deepEqual(calls.slice(1), [["set", "instructionsScope", "local"], ["status"]]);
  assert.equal(scopeSelect().value, "local");
  assert.match(surfaceText(), /Only the chat’s folder and its subfolders\./);
  assert.match(surfaceText(), /Local: none of your home files\./);
  assert.equal(doc.querySelectorAll('[aria-label="Files every chat gets"] li').length, 0);
  await view.unmount();
});

test("a launch switch fixes the choice but not the scope", async () => {
  const { api } = fakeApi({ ...jai, value: "codex@1", launchSwitch: "codex@1" });
  const view = await open(api);
  await settle(20);
  assert.equal(select().value, "codex@1");
  assert.equal(select().disabled, true);
  assert.equal(scopeSelect().disabled, false);
  assert.match(surfaceText(), /Set by --jai-instructions=codex@1 for this launch\./);
  await view.unmount();
});

test("a choice the menu doesn't list (jai@3, or None) shows as its tag and not as another", async () => {
  let api, view;
  ({ api } = fakeApi({ ...jai, value: "jai@3", launchSwitch: "jai@3" }));
  view = await open(api);
  await settle(20);
  assert.equal(select().selectedOptions[0].textContent, "jai@3");
  assert.match(surfaceText(), /JAI’s files as one message in your role/);
  await view.unmount();

  ({ api } = fakeApi({ ...jai, value: "none@1" }));
  view = await open(api);
  await settle(20);
  assert.equal(select().selectedOptions[0].textContent, "none@1");
  await view.unmount();
});

test("no files, a skipped file, files that couldn't be looked for, a saved choice this version lacks, and a failed save each say so", async () => {
  let { api } = fakeApi({ ...jai, files: [] });
  let view = await open(api, "instructions");
  await settle(20);
  assert.match(surfaceText(), /No files of yours found\. Each chat gets its folder’s own\./);
  await view.unmount();

  ({ api } = fakeApi({
    ...jai,
    value: "gemini-cli@1",
    files: [],
    skipped: [{ path: "~/.gemini/GEMINI.md", reason: "a link out of its folder" }],
  }));
  view = await open(api, "instructions");
  await settle(20);
  assert.match(surfaceText(), /~\/\.gemini\/GEMINI\.md skipped: a link out of its folder/);
  await view.unmount();

  ({ api } = fakeApi({ ...jai, files: null }));
  view = await open(api, "instructions");
  await settle(20);
  assert.match(surfaceText(), /Couldn’t look for your files\./);
  await view.unmount();

  ({ api } = fakeApi({ ...jai, unknownSaved: "codex@3" }));
  view = await open(api, "instructions");
  await settle(20);
  assert.match(
    surfaceText(),
    /The saved choice codex@3 isn’t in this version, so the default, JAI, is used\./,
  );
  await view.unmount();

  ({ api } = fakeApi(jai, { failSave: true }));
  view = await open(api, "instructions");
  await settle(20);
  await choose("codex@1");
  await settle(20);
  assert.equal(
    doc.querySelector('.settings-surface [role="alert"]').textContent,
    "Couldn’t save that choice.",
  );
  assert.doesNotMatch(surfaceText(), /secret text/);
  await view.unmount();
});

test("a failed load says so; a save that worked shows what was saved even when reading the status again fails", async () => {
  let { api } = fakeApi(jai);
  api.instructionsStatus = async () => {
    throw new Error("secret text");
  };
  let view = await open(api);
  await settle(20);
  assert.equal(
    doc.querySelector('.settings-surface [role="alert"]').textContent,
    "Couldn’t load the instructions.",
  );
  assert.doesNotMatch(surfaceText(), /Checking…/);
  assert.equal(select().disabled, true);
  assert.equal(scopeSelect().disabled, true);
  await view.unmount();

  let reads = 0;
  ({ api } = fakeApi(jai));
  const first = api.instructionsStatus;
  api.instructionsStatus = async () => {
    if (++reads > 1) throw new Error("secret text");
    return first();
  };
  view = await open(api);
  await settle(20);
  await choose("codex@1");
  await settle(20);
  assert.equal(select().value, "codex@1");
  assert.equal(doc.querySelector('.settings-surface [role="alert"]'), null);
  // The files were for the old choice: they aren't shown as the new one's.
  assert.match(surfaceText(), /Couldn’t look for your files\./);
  await choose("local", scopeSelect());
  await settle(20);
  assert.equal(scopeSelect().value, "local");
  await view.unmount();
});

const skillsSelect = () => doc.querySelector('select[aria-label="Skills"]');
const skillsApi = (status, options) => {
  const fake = fakeApi(jai, options);
  let current = { defaultTag: "workspace@2", available: Object.keys(skillSystems), ...status };
  fake.api.skillsStatus = async () => ({ ...current });
  const set = fake.api.setSetting;
  fake.api.setSetting = async (key, value) => {
    const saved = await set(key, value);
    if (key === "skills") current = { ...current, value };
    return saved;
  };
  return fake;
};

test("Skills offers only the systems the engine has, each with its words, and saves a choice", async () => {
  for (const tag of Object.keys(skillSystems))
    assert.ok(
      skillChoices.some((c) => c.tag === tag),
      tag,
    );
  // The app's default, nothing saved.
  const { api, calls } = skillsApi({ value: "workspace@2" });
  const view = await open(api, "skills");
  await settle(20);
  assert.deepEqual(
    [...skillsSelect().options].map((o) => o.textContent),
    ["None", "Workspace 1", "Workspace 2 (default)"],
  );
  assert.match(surfaceText(), /Like 1, and it can search skills/);
  assert.equal(
    skillChoices.find((c) => c.tag === "workspace@1").hint,
    "Every skill found in .agents/skills is listed and can be read.",
  );
  assert.equal(
    skillChoices.find((c) => c.tag === "workspace@2").hint,
    "Like 1, and it can search skills, so the list given to the model can be cut short. A chat can propose a skill; you save it on a card.",
  );
  await choose("none@1", skillsSelect());
  await settle(20);
  assert.deepEqual(
    calls.filter(([kind]) => kind === "set"),
    [["set", "skills", "none@1"]],
  );
  assert.equal(skillsSelect().value, "none@1");
  assert.match(surfaceText(), /No skill is listed or read/);
  await view.unmount();
});

test("Skills says when a switch fixes it, when the saved choice is gone and when a save fails", async () => {
  let { api } = skillsApi({ value: "none@1", launchSwitch: "none@1" });
  let view = await open(api);
  await settle(20);
  assert.equal(skillsSelect().disabled, true);
  assert.match(surfaceText(), /Set by --jai-skills=none@1 for this launch\./);
  await view.unmount();

  ({ api } = skillsApi({ value: "workspace@1", unknownSaved: "workspace@9" }));
  view = await open(api);
  await settle(20);
  assert.match(surfaceText(), /The saved skill system workspace@9 isn’t in this version/);
  await view.unmount();

  ({ api } = skillsApi({ value: "workspace@1" }, { failSave: true }));
  view = await open(api);
  await settle(20);
  await choose("none@1", skillsSelect());
  await settle(20);
  assert.match(surfaceText(), /Couldn’t save that choice\./);
  assert.equal(skillsSelect().value, "workspace@1");
  await view.unmount();
});

const contextSelect = () => doc.querySelector('select[aria-label="Context"]');
const contextApi = (status, options) => {
  const fake = fakeApi(jai, options);
  let current = { defaultTag: APP_CONTEXT, available: Object.keys(contextSystems), ...status };
  fake.api.contextStatus = async () => ({ ...current });
  const set = fake.api.setSetting;
  fake.api.setSetting = async (key, value) => {
    const saved = await set(key, value);
    if (key === "context") current = { ...current, value };
    return saved;
  };
  return fake;
};

test("Context offers JAI, Claude Code and Codex, each a choice the engine has, after Memory, and saves a choice", async () => {
  assert.deepEqual(
    contextChoices.map((c) => c.tag),
    ["jai@1", "claude-code@1", "codex@1"],
  );
  for (const tag of Object.keys(contextSystems))
    assert.ok(
      contextChoices.some((c) => c.tag === tag),
      tag,
    );
  assert.equal(APP_CONTEXT, "jai@1");
  const { api, calls } = contextApi({ value: "jai@1" });
  const view = await open(api, "context");
  await settle(20);
  assert.deepEqual(
    [...contextSelect().options].map((o) => o.textContent),
    ["JAI (default)", "Claude Code", "Codex"],
  );
  // Second in Plugins: Memory, then Context.
  const labels = [...doc.querySelectorAll(".settings-surface select")].map((el) =>
    el.getAttribute("aria-label"),
  );
  assert.deepEqual(labels.slice(0, 2), ["Memory", "Context"]);
  assert.match(surfaceText(), /Compacts at 65% of the model’s window/);
  assert.doesNotMatch(surfaceText(), /doesn’t compact inside a reply/);
  await choose("codex@1", contextSelect());
  await settle(20);
  assert.deepEqual(
    calls.filter(([kind]) => kind === "set"),
    [["set", "context", "codex@1"]],
  );
  assert.equal(contextSelect().value, "codex@1");
  assert.match(
    surfaceText(),
    /With a ChatGPT sign-in, Codex compacts on OpenAI’s server instead\./,
  );
  assert.match(surfaceText(), /It doesn’t compact inside a reply/);
  await choose("claude-code@1", contextSelect());
  await settle(20);
  assert.match(
    surfaceText(),
    /As Claude Code does: compacts about 33,000 tokens before the window’s end/,
  );
  assert.match(surfaceText(), /It doesn’t compact inside a reply/);
  await view.unmount();
});

test("Context says when a switch fixes it, when the saved choice is gone, and when a load or a save fails", async () => {
  let { api } = contextApi({ value: "claude-code@1", launchSwitch: "claude-code@1" });
  let view = await open(api);
  await settle(20);
  assert.equal(contextSelect().disabled, true);
  assert.match(surfaceText(), /Set by --jai-context=claude-code@1 for this launch\./);
  await view.unmount();

  ({ api } = contextApi({ value: "jai@1", unknownSaved: "codex@9" }));
  view = await open(api);
  await settle(20);
  assert.match(surfaceText(), /The saved context codex@9 isn’t in this version, so JAI uses JAI\./);
  await view.unmount();

  ({ api } = contextApi({ value: "jai@1" }, { failSave: true }));
  view = await open(api);
  await settle(20);
  await choose("codex@1", contextSelect());
  await settle(20);
  assert.match(surfaceText(), /Couldn’t save that choice\./);
  assert.equal(contextSelect().value, "jai@1");
  await view.unmount();

  ({ api } = contextApi({ value: "jai@1" }));
  api.contextStatus = async () => {
    throw new Error("secret text");
  };
  view = await open(api);
  await settle(20);
  assert.match(surfaceText(), /Couldn’t load the context choice\./);
  assert.doesNotMatch(surfaceText(), /secret text/);
  assert.equal(contextSelect().disabled, true);
  await view.unmount();
});

const memorySelect = () => doc.querySelector('select[aria-label="Memory"]');
const memoryApi = (status, options) => {
  const fake = fakeApi(jai, options);
  let current = {
    defaultTag: "learned@4",
    available: ["learned@1", "learned@2", "learned@3", "learned@4", "none@1"],
    ...status,
  };
  fake.api.memoryStatus = async () => ({ ...current });
  const set = fake.api.setSetting;
  fake.api.setSetting = async (key, value) => {
    const saved = await set(key, value);
    if (key === "memory") current = { ...current, value };
    return saved;
  };
  return fake;
};

test("Memory comes first in Plugins, offers the five memories and saves a choice", async () => {
  const { api, calls } = memoryApi({ value: "learned@4" });
  const view = await open(api);
  await settle(20);
  assert.equal(doc.querySelector(".settings-pane select").getAttribute("aria-label"), "Memory");
  assert.deepEqual(
    [...memorySelect().options].map((o) => o.textContent),
    ["None", "Learned 1", "Learned 2", "Learned 3", "Learned 4 (default)"],
  );
  await choose("learned@3", memorySelect());
  await settle(20);
  assert.deepEqual(
    calls.filter(([kind]) => kind === "set"),
    [["set", "memory", "learned@3"]],
  );
  assert.equal(memorySelect().value, "learned@3");
  assert.match(surfaceText(), /Like 2, with fewer, closer lessons/);
  await view.unmount();
});

test("Memory says when a switch fixes it as typed, and when a save fails", async () => {
  let { api } = memoryApi({ value: "learned@3", launchSwitch: "learned-v3" });
  let view = await open(api);
  await settle(20);
  assert.equal(memorySelect().disabled, true);
  assert.match(surfaceText(), /Set by --jai-memory=learned-v3 for this launch\./);
  await view.unmount();

  ({ api } = memoryApi({ value: "learned@4" }, { failSave: true }));
  view = await open(api);
  await settle(20);
  await choose("none@1", memorySelect());
  await settle(20);
  assert.match(surfaceText(), /Couldn’t save that choice\./);
  assert.equal(memorySelect().value, "learned@4");
  await view.unmount();
});

const lessonSwitch = (name) =>
  doc.querySelector(`[role="group"][aria-label="Lessons"] [role="switch"][aria-label="${name}"]`);
const off = (el) => el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true";
const lessonsApi = (status, stored = {}, { failSave = false } = {}) => {
  const fake = memoryApi(status);
  let settings = { learnFromWork: false, useLessons: false, ...stored };
  fake.api.getSettings = async () => ({ ...settings });
  const set = fake.api.setSetting;
  fake.api.setSetting = async (key, value) => {
    if (key !== "learnFromWork" && key !== "useLessons") return set(key, value);
    fake.calls.push(["set", key, value]);
    if (failSave) throw new Error("secret text");
    settings = { ...settings, [key]: value };
    return { ...settings };
  };
  return fake;
};

test("a Learned memory shows the lessons switches under it, as saved, and saves each one", async () => {
  const { api, calls } = lessonsApi({ value: "learned@4" }, { useLessons: true });
  const view = await open(api, "memory");
  await settle(20);
  assert.equal(
    doc.querySelector('nav[aria-label="Plugins view"] [aria-current=page]').textContent.trim(),
    "Other plugins",
  );
  assert.equal(lessonSwitch("Learn from work").getAttribute("aria-checked"), "false");
  assert.equal(lessonSwitch("Use lessons").getAttribute("aria-checked"), "true");
  assert.match(surfaceText(), /in JAI’s test, lessons didn’t raise scores/);
  await run(() => lessonSwitch("Learn from work").click());
  await settle(20);
  await run(() => lessonSwitch("Use lessons").click());
  await settle(20);
  assert.deepEqual(
    calls.filter(([kind]) => kind === "set"),
    [
      ["set", "learnFromWork", true],
      ["set", "useLessons", false],
    ],
  );
  assert.equal(lessonSwitch("Learn from work").getAttribute("aria-checked"), "true");
  assert.equal(lessonSwitch("Use lessons").getAttribute("aria-checked"), "false");
  await view.unmount();
});

test("saves to both switches at once each answer for their own switch", async () => {
  const { api } = lessonsApi({ value: "learned@4" });
  const pending = [];
  api.setSetting = (key, value) =>
    new Promise((res, rej) => pending.push({ key, value, res, rej }));
  const view = await open(api, "memory");
  await settle(20);
  await run(() => lessonSwitch("Learn from work").click());
  await run(() => lessonSwitch("Use lessons").click());
  await settle(5);
  assert.deepEqual(
    pending.map(({ key, value }) => [key, value]),
    [
      ["learnFromWork", true],
      ["useLessons", true],
    ],
  );
  // The first save worked and the second failed: the first switch shows on, the second off, with the error.
  await run(() => pending[0].res({ learnFromWork: true, useLessons: false }));
  await run(() => pending[1].rej(new Error("secret text")));
  await settle(20);
  assert.equal(lessonSwitch("Learn from work").getAttribute("aria-checked"), "true");
  assert.equal(lessonSwitch("Use lessons").getAttribute("aria-checked"), "false");
  assert.match(surfaceText(), /Couldn’t save that choice\./);
  await view.unmount();
});

test("under None the lessons are hidden and kept; a switch fixing the memory leaves them editable", async () => {
  let { api, calls } = lessonsApi({ value: "none@1" }, { learnFromWork: true, useLessons: true });
  let view = await open(api);
  await settle(20);
  assert.equal(doc.querySelector('[role="group"][aria-label="Lessons"]'), null);
  await choose("learned@2", memorySelect());
  await settle(20);
  assert.equal(lessonSwitch("Learn from work").getAttribute("aria-checked"), "true");
  assert.equal(lessonSwitch("Use lessons").getAttribute("aria-checked"), "true");
  assert.deepEqual(
    calls.filter(([kind]) => kind === "set"),
    [["set", "memory", "learned@2"]],
  );
  await view.unmount();

  ({ api, calls } = lessonsApi({ value: "learned@3", launchSwitch: "learned-v3" }));
  view = await open(api);
  await settle(20);
  assert.equal(memorySelect().disabled, true);
  assert.equal(off(lessonSwitch("Use lessons")), false);
  await run(() => lessonSwitch("Use lessons").click());
  await settle(20);
  assert.deepEqual(
    calls.filter(([kind]) => kind === "set"),
    [["set", "useLessons", true]],
  );
  assert.equal(lessonSwitch("Use lessons").getAttribute("aria-checked"), "true");
  await view.unmount();
});

test("the lessons say when they can't load or save", async () => {
  let { api } = lessonsApi({ value: "learned@4" }, {}, { failSave: true });
  let view = await open(api, "memory");
  await settle(20);
  await run(() => lessonSwitch("Use lessons").click());
  await settle(20);
  assert.match(surfaceText(), /Couldn’t save that choice\./);
  assert.equal(lessonSwitch("Use lessons").getAttribute("aria-checked"), "false");
  assert.doesNotMatch(surfaceText(), /secret text/);
  await view.unmount();

  ({ api } = lessonsApi({ value: "learned@4" }));
  api.getSettings = async () => {
    throw new Error("secret text");
  };
  view = await open(api, "memory");
  await settle(20);
  assert.match(surfaceText(), /Couldn’t load the lessons settings\./);
  assert.equal(off(lessonSwitch("Learn from work")), true);
  await view.unmount();
});
