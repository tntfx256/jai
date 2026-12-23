// Settings > Plugins as folded rows in group cards, with a search in the dialog's header (docs/design/settings-plugins.md, revision 8),
// from the real dialog over a fake api: which rows are open by themselves, picking opens a row, the groups and their cards, what the
// search finds, marks and opens, and how Escape, the clear button and ⌘F behave.
import test, { after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { stop as stopEsbuild } from "esbuild";
import React from "react";
import dom from "./fixtures/dom.mjs";
import { load } from "./fixtures/renderer-load.mjs";

// The Appearance section keeps its theme in localStorage, which this DOM does not have.
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: { getItem: () => null, setItem: () => {} },
});
const { PluginsDialog } = await load("PluginsDialog");
await stopEsbuild();
after(() => dom.close());
afterEach(() => dom.document.body.replaceChildren());
const h = React.createElement;
const { settle, run, click, key, type } = dom;
const doc = dom.document;

const tavily = (state) => ({
  key: "tavily@1",
  label: "Tavily",
  line: "Searches and reads pages",
  settings: [{ id: "tavily", label: "Tavily key", state }],
});
const mac = (tag, line) => ({ key: tag, label: "This Mac", line, settings: [] });
const family = (id, name, choices, extra = {}) => ({
  family: id,
  name,
  choices,
  value: choices[0]?.key ?? null,
  defaultKey: choices[0]?.key ?? null,
  uses: choices[0] ? [choices[0].key] : [],
  jobs: 0,
  ...extra,
});
const tools = (keyState = "set", extra = {}) => [
  family("web", "Web", [tavily(keyState)], extra.web),
  family("bash", "Bash", [mac("mac-bash@2", "Runs commands on this Mac")], extra.bash),
  family("files", "Files", [mac("mac-files@1", "Reads, edits and searches files")]),
  family("images", "Images", [mac("mac-images@1", "Looks at pictures")]),
  family("browser", "Browser", [
    { key: "jai-browser@1", label: "Browser pane", line: "Opens and uses pages", settings: [] },
  ]),
];

/** The pane's defaults: every row folded, Web's key set. `over` replaces any answer. */
function fakeApi(over = {}) {
  const calls = [];
  const api = {
    providerStatus: async () => [],
    getSettings: async () => ({}),
    routes: async () => [],
    setSetting: async (name, value) => {
      calls.push(["set", name, value]);
      return {};
    },
    instructionsStatus: async () => ({
      value: "jai@1",
      defaultTag: "jai@1",
      scope: "global",
      files: [{ path: "~/.agents/AGENTS.md" }],
      skipped: [],
    }),
    memoryStatus: async () => ({
      value: "learned@4",
      defaultTag: "learned@4",
      available: ["none@1", "learned@1", "learned@2", "learned@3", "learned@4"],
    }),
    contextStatus: async () => ({
      value: "jai@1",
      defaultTag: "jai@1",
      available: ["jai@1", "claude-code@1", "codex@1"],
    }),
    skillsStatus: async () => ({
      value: "workspace@2",
      defaultTag: "workspace@2",
      available: ["none@1", "workspace@1", "workspace@2"],
    }),
    routerStatus: async () => ({
      value: "cards@1",
      defaultTag: "cards@1",
      available: ["keywords@1", "cards@1"],
    }),
    loggerStatus: async () => ({
      value: "file@1",
      defaultTag: "file@1",
      caps: { keepDays: 14, fileMB: 64, totalMB: 1024 },
      saved: { bytes: 312 * 1024 * 1024, days: 9 },
    }),
    toolPlugins: async () => tools(),
    logsOverCaps: async () => ({ files: 0, bytes: 0, days: 0 }),
    showLogs: async () => false,
    chatHasLogs: async () => false,
    permissions: {},
    ...over,
  };
  return { api, calls };
}

const dialog = (api, props = {}) =>
  h(PluginsDialog, {
    open: true,
    onClose() {},
    api,
    preview: true,
    initialView: "plugins",
    ...props,
  });
const show = async (api, props) => {
  const view = await dom.mount(dialog(api, props));
  await settle(30);
  return view;
};
const rows = () => [...doc.querySelectorAll(".settings-surface [data-plugin]")];
const row = (id) => doc.querySelector(`[data-plugin="${id}"]`);
const trigger = (id) => row(id).querySelector(".plugin-trigger");
const isOpen = (id) => trigger(id).getAttribute("aria-expanded") === "true";
const present = () => rows().map((el) => el.dataset.plugin);
const cards = () => [...doc.querySelectorAll('.settings-surface [role="group"][data-slot="card"]')];
const shownCards = () => cards().filter((card) => !card.hidden);
const field = () => doc.querySelector('input[aria-label="Search plugins"]');
const typeQuery = async (text) => {
  await type(field(), text);
  await settle(5);
};
const marked = (scope = doc.querySelector(".settings-surface")) =>
  [...scope.querySelectorAll("mark")].map((m) => m.textContent);
const choose = (el, value) =>
  run(() => {
    Object.getOwnPropertyDescriptor(dom.win.HTMLSelectElement.prototype, "value").set.call(
      el,
      value,
    );
    el.dispatchEvent(new dom.win.Event("change", { bubbles: true }));
  });
const pressEscape = (el) => key(el, "Escape");

test("every row is one folded line in its group's card: chevron, name, quiet status, picker", async () => {
  const { api } = fakeApi();
  const view = await show(api);
  assert.deepEqual(
    shownCards().map((card) => card.getAttribute("aria-label")),
    ["Chats", "Tools", "Logs"],
  );
  const inGroup = (name) =>
    [
      ...doc
        .querySelector(`[role="group"][aria-label="${name}"]`)
        .querySelectorAll("[data-plugin]"),
    ].map((el) => el.dataset.plugin);
  assert.deepEqual(inGroup("Chats"), ["memory", "context", "skills", "router", "instructions"]);
  assert.deepEqual(inGroup("Tools"), ["web", "bash", "files", "images", "browser"]);
  assert.deepEqual(inGroup("Logs"), ["logger"]);
  for (const card of cards()) {
    assert.equal(card.querySelector("h3").textContent, card.getAttribute("aria-label"));
    assert.match(card.className, /rounded-2xl/);
    assert.doesNotMatch(card.className, /rounded-\[min/);
  }
  const status = (id) => row(id).querySelector(".plugin-status")?.textContent;
  assert.equal(status("memory"), "Lessons off");
  assert.equal(status("instructions"), "Global · 1 file");
  assert.equal(status("logger"), "312 MB saved");
  assert.equal(status("web"), "Tavily key set");
  for (const id of present()) {
    assert.ok(row(id).querySelector("svg.plugin-chevron"), id);
    assert.ok(row(id).querySelector("select"), id);
    assert.equal(isOpen(id), false, `${id} is folded`);
    assert.equal(row(id).querySelector(".plugin-body")?.textContent ?? "", "", id);
  }
  // The rows' own picker stays on the line.
  assert.equal(row("memory").querySelector("select").value, "learned@4");
  await view.unmount();
});

test("clicking a row's name opens its own lines word for word, and again folds it", async () => {
  const { api } = fakeApi();
  const view = await show(api);
  await click(trigger("memory"));
  assert.equal(isOpen("memory"), true);
  const body = row("memory").textContent;
  assert.match(body, /Like 1, but a shared memory is recalled only when the chat names it\./);
  assert.match(body, /Learn from work/);
  assert.match(body, /Applies from each chat’s next message, agents’ too\./);
  // Open, the line no longer says its status: the lines under it do.
  assert.equal(row("memory").querySelector(".plugin-status"), null);
  await click(trigger("memory"));
  assert.equal(isOpen("memory"), false);
  assert.equal(row("memory").querySelector(".plugin-status").textContent, "Lessons off");
  await view.unmount();
});

test("a row that needs something opens by itself", async () => {
  const cases = {
    "a missing key": [{ toolPlugins: async () => tools("missing") }, "web", /No Tavily key yet/],
    "a key that can't be read": [
      { toolPlugins: async () => tools("unreadable") },
      "web",
      /Couldn’t read the Tavily key/,
    ],
    "running jobs": [
      { toolPlugins: async () => tools("set", { bash: { jobs: 2 } }) },
      "bash",
      /Runs commands on this Mac/,
    ],
    "a skipped file": [
      {
        instructionsStatus: async () => ({
          value: "gemini-cli@1",
          defaultTag: "jai@1",
          scope: "global",
          files: [],
          skipped: [{ path: "~/.gemini/GEMINI.md", reason: "a link" }],
        }),
      },
      "instructions",
      /GEMINI\.md skipped: a link/,
    ],
    "a logs folder that can't be written": [
      {
        loggerStatus: async () => ({
          value: "file@1",
          defaultTag: "file@1",
          caps: { keepDays: 14, fileMB: 64, totalMB: 1024 },
          saved: { bytes: 0, days: 0 },
          writeError: "permission denied",
        }),
      },
      "logger",
      /Can’t write to the logs folder: permission denied/,
    ],
    "a launch switch": [
      {
        routerStatus: async () => ({
          value: "keywords@1",
          defaultTag: "cards@1",
          available: ["keywords@1", "cards@1"],
          launchSwitch: "keywords@1",
        }),
      },
      "router",
      /Set by --jai-router=keywords@1 for this launch\./,
    ],
    "a saved choice this version lacks": [
      {
        skillsStatus: async () => ({
          value: "workspace@2",
          defaultTag: "workspace@2",
          available: ["none@1", "workspace@1", "workspace@2"],
          unknownSaved: "workspace@9",
        }),
      },
      "skills",
      /The saved skill system workspace@9 isn’t in this version/,
    ],
    "a failed load": [
      {
        contextStatus: async () => {
          throw new Error("no");
        },
      },
      "context",
      /Couldn’t load the context choice\./,
    ],
  };
  for (const [what, [over, id, text]] of Object.entries(cases)) {
    const { api } = fakeApi(over);
    const view = await show(api);
    assert.equal(isOpen(id), true, `${what}: ${id} opens by itself`);
    assert.match(row(id).textContent, text, what);
    // Nothing else opens.
    assert.deepEqual(
      present().filter((other) => isOpen(other)),
      [id],
      what,
    );
    await view.unmount();
  }
});

test("removing a key opens its row, which then says the key is missing", async () => {
  let state = "set";
  const { api } = fakeApi({
    toolPlugins: async () => tools(state),
    saveToolSecret: async () => {
      state = "set";
    },
    removeToolSecret: async () => {
      state = "missing";
    },
  });
  const view = await show(api);
  assert.equal(isOpen("web"), false);
  await click(trigger("web"));
  const button = (label) =>
    [...row("web").querySelectorAll("button")].find((b) => b.textContent.trim() === label);
  await click(button("Remove key"));
  await settle(30);
  assert.match(row("web").textContent, /No Tavily key yet/);
  assert.equal(isOpen("web"), true);
  await view.unmount();
});

test("picking a new choice on a folded row opens it, so the new hint shows", async () => {
  let context = "jai@1";
  const calls = [];
  const { api } = fakeApi({
    contextStatus: async () => ({
      value: context,
      defaultTag: "jai@1",
      available: ["jai@1", "claude-code@1", "codex@1"],
    }),
    setSetting: async (name, value) => {
      calls.push(["set", name, value]);
      context = value;
      return {};
    },
  });
  const view = await show(api);
  assert.equal(isOpen("context"), false);
  await choose(row("context").querySelector("select"), "codex@1");
  await settle(20);
  assert.deepEqual(calls, [["set", "context", "codex@1"]]);
  assert.equal(isOpen("context"), true);
  assert.match(row("context").textContent, /As Codex does with providers other than OpenAI/);
  await view.unmount();
});

test("open state isn't saved: nothing is written, and the next time only rows that need something are open", async () => {
  const { api, calls } = fakeApi();
  let view = await show(api);
  await click(trigger("logger"));
  await click(trigger("memory"));
  assert.deepEqual(calls, []);
  await view.unmount();
  view = await show(api);
  assert.deepEqual(
    present().filter((id) => isOpen(id)),
    [],
  );
  await view.unmount();
});

test("rows the person opened stay open on the other view while the dialog is open, and fold when it closes", async () => {
  const { api } = fakeApi();
  const view = await dom.mount(dialog(api));
  await settle(30);
  await click(trigger("logger"));
  const section = (name) =>
    [...doc.querySelectorAll('nav[aria-label="Plugins view"] button')].find(
      (b) => b.textContent === name,
    );
  await click(section("Providers"));
  await click(section("Other plugins"));
  await settle(30);
  assert.equal(isOpen("logger"), true);
  await view.rerender(dialog(api, { open: false }));
  await settle(10);
  await view.rerender(dialog(api, { open: true }));
  await settle(30);
  assert.equal(isOpen("logger"), false);
  await view.unmount();
});

test("the header has the search only while the other plugins are shown, and opening the dialog doesn't focus it", async () => {
  const { api } = fakeApi();
  const view = await dom.mount(dialog(api, { preview: false }));
  await settle(30);
  assert.ok(field());
  assert.equal(doc.activeElement === field(), false);
  assert.equal(field().placeholder, "Search plugins");
  // Between the title and the close button.
  const header = doc.querySelector(".settings-toolbar");
  assert.ok(header.contains(field()));
  assert.equal(header.querySelector('button[aria-label="Clear search"]'), null);
  const section = (name) =>
    [...doc.querySelectorAll('nav[aria-label="Plugins view"] button')].find(
      (b) => b.textContent === name,
    );
  await click(section("Providers"));
  assert.equal(field(), null, "Providers has no search");
  await click(section("Other plugins"));
  assert.ok(field());
  await view.unmount();
});

test("typing filters on every keystroke: loose letters find Logger, Tavily's key and a label inside a row", async () => {
  const { api } = fakeApi();
  const view = await show(api);
  await typeQuery("l");
  await typeQuery("lg");
  await typeQuery("lgr");
  assert.deepEqual(present(), ["logger"]);
  assert.deepEqual(
    shownCards().map((card) => card.getAttribute("aria-label")),
    ["Logs"],
  );

  await typeQuery("tvly");
  assert.deepEqual(present(), ["web"]);
  assert.equal(isOpen("web"), true, "the key line is in the folded part, so Web opens");
  assert.match(row("web").textContent, /Tavily key set/);
  assert.deepEqual(
    shownCards().map((card) => card.getAttribute("aria-label")),
    ["Tools"],
  );

  await typeQuery("kep logs");
  assert.deepEqual(present(), ["logger"]);
  assert.equal(isOpen("logger"), true);
  assert.match(row("logger").textContent, /Keep logs for/);

  await typeQuery("scpoe");
  assert.deepEqual(present(), ["instructions"]);
  assert.equal(isOpen("instructions"), true, "one typo is forgiven");
  assert.match(row("instructions").textContent, /Scope/);
  await view.unmount();
});

test("loose matches are dropped, and a hint matches at word starts only", async () => {
  const { api } = fakeApi();
  const view = await show(api);
  // `sdp` is in Searches and reads pages, scattered; no row has it as words.
  await typeQuery("sdp");
  assert.deepEqual(present(), []);
  // Word starts of a sentence: "pull" isn't there, "reads pag" is in Web's hint.
  await typeQuery("reads pag");
  assert.deepEqual(present(), ["web"]);
  assert.equal(isOpen("web"), true);
  await view.unmount();
});

test("nothing found says so, with the text typed, and no group is left alone", async () => {
  const { api } = fakeApi();
  const view = await show(api);
  assert.equal(doc.querySelector(".plugin-search-empty"), null);
  await typeQuery("zebra");
  assert.deepEqual(present(), []);
  assert.deepEqual(shownCards(), []);
  assert.equal(doc.querySelector(".plugin-search-empty").textContent, "No plugin matches “zebra”.");
  await typeQuery("lgr");
  assert.equal(doc.querySelector(".plugin-search-empty"), null);
  assert.deepEqual(present(), ["logger"]);
  await view.unmount();
});

test("the matched letters are marked where the row says them", async () => {
  const { api } = fakeApi();
  const view = await show(api);
  await typeQuery("lgr");
  // Logger's name, and Keep logs for inside it.
  assert.equal(row("logger").querySelector(".plugin-name").textContent, "Logger");
  assert.deepEqual(marked(row("logger").querySelector(".plugin-name")), ["L", "g", "r"]);
  const keep = [...row("logger").querySelectorAll("span")].find(
    (el) => el.textContent === "Keep logs for",
  );
  assert.deepEqual(marked(keep), ["l", "g", "r"]);
  await typeQuery("tvly");
  assert.deepEqual(marked(row("web")), ["T", "v", "ly"]);
  await view.unmount();
});

test("clearing restores each row's earlier open or closed state, and keeps what was opened by hand", async () => {
  const { api } = fakeApi();
  const view = await show(api);
  await click(trigger("memory"));
  await typeQuery("tvly");
  assert.equal(isOpen("web"), true);
  await click(field().closest(".plugin-search").querySelector('button[aria-label="Clear search"]'));
  assert.equal(field().value, "");
  assert.equal(doc.querySelector(".settings-surface mark"), null);
  assert.deepEqual(
    present().filter((id) => isOpen(id)),
    ["memory"],
  );
  assert.equal(present().length, 11);
  assert.equal(shownCards().length, 3);
  // The clear button goes once nothing is typed.
  assert.equal(doc.querySelector('button[aria-label="Clear search"]'), null);
  await view.unmount();
});

test("Escape clears the search first; a second Escape closes the dialog", async () => {
  const { api } = fakeApi();
  let closed = 0;
  const view = await dom.mount(dialog(api, { preview: false, onClose: () => closed++ }));
  await settle(30);
  await typeQuery("lgr");
  await run(() => field().focus());
  await pressEscape(field());
  await settle(10);
  assert.equal(field().value, "");
  assert.equal(closed, 0, "the first Escape only clears");
  assert.equal(present().length, 11);
  await pressEscape(field());
  await settle(10);
  assert.equal(closed, 1, "the second Escape closes the dialog");
  await view.unmount();
});

test("Escape with nothing typed closes the dialog", async () => {
  const { api } = fakeApi();
  let closed = 0;
  const view = await dom.mount(dialog(api, { preview: false, onClose: () => closed++ }));
  await settle(30);
  await run(() => field().focus());
  await pressEscape(field());
  await settle(10);
  assert.equal(closed, 1);
  await view.unmount();
});

test("⌘F focuses the search while the other plugins are shown, and only then", async () => {
  const { api } = fakeApi();
  const view = await dom.mount(dialog(api, { preview: false }));
  await settle(30);
  const find = (target) =>
    run(() =>
      target.dispatchEvent(
        new dom.win.KeyboardEvent("keydown", {
          key: "f",
          metaKey: true,
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
  const nav = [...doc.querySelectorAll('nav[aria-label="Plugins view"] button')];
  await run(() => nav.find((b) => b.textContent === "Other plugins").focus());
  await find(doc.activeElement);
  assert.equal(doc.activeElement === field(), true);
  // Another section has no search to find.
  await click(nav.find((b) => b.textContent === "Providers"));
  await run(() => nav.find((b) => b.textContent === "Providers").focus());
  await find(doc.activeElement);
  assert.equal(field(), null);
  assert.notEqual(doc.activeElement?.getAttribute?.("aria-label"), "Search plugins");
  await view.unmount();
});

test("a row opened by hand stays open when what needed attention ends: a key edit, an error", async () => {
  let fail = true;
  const { api } = fakeApi({
    saveToolSecret: async () => {
      if (fail) throw new Error("no");
    },
  });
  const view = await show(api);
  const button = (label) =>
    [...row("web").querySelectorAll("button")].find((b) => b.textContent.trim() === label);
  await click(trigger("web"));
  assert.equal(isOpen("web"), true);
  // Attention starts (a key being edited) and ends (Cancel): still open.
  await click(button("Replace key"));
  await settle(10);
  assert.ok(row("web").querySelector('input[aria-label="Tavily key"]'));
  await click(button("Cancel"));
  await settle(10);
  assert.equal(row("web").querySelector('input[aria-label="Tavily key"]'), null);
  assert.equal(isOpen("web"), true, "Cancel leaves the row open");
  // An error appears and clears: still open.
  await click(button("Replace key"));
  await type(row("web").querySelector('input[aria-label="Tavily key"]'), "tvly-x");
  await click(button("Save"));
  await settle(30);
  assert.equal(row("web").querySelector('[role="alert"]') !== null, true);
  await click(button("Cancel"));
  await settle(10);
  assert.equal(row("web").querySelector('[role="alert"]'), null);
  assert.equal(isOpen("web"), true, "the error went and the row stayed open");
  await view.unmount();
});

test("a row closed by hand that needs something again opens by itself", async () => {
  let state = "set";
  const { api } = fakeApi({ toolPlugins: async () => tools(state) });
  const view = await dom.mount(dialog(api));
  await settle(30);
  await click(trigger("web"));
  await click(trigger("web"));
  assert.equal(isOpen("web"), false);
  // The key goes missing while the row is closed by hand: it opens.
  state = "missing";
  await view.rerender(dialog({ ...api, toolPlugins: async () => tools(state) }));
  await settle(30);
  await choose(row("web").querySelector("select"), "tavily@1");
  await settle(30);
  assert.equal(isOpen("web"), true);
  await view.unmount();
});

test("a typed word of four letters isn't forgiven into a word of three: hand, then, form", async () => {
  const { api } = fakeApi();
  const view = await show(api);
  // Not "and": only Router's "when hard", a word of four letters one letter away.
  await typeQuery("hand");
  assert.deepEqual(present(), ["router"]);
  // Not "for": only Memory's "Learn from work", whose letters are in order.
  await typeQuery("form");
  assert.deepEqual(present(), ["memory"]);
  // "then" is a word of Instructions' hint; Memory's and Router's "when" is one letter away. Not "the" (in nearly every hint).
  await typeQuery("then");
  assert.deepEqual(present(), ["memory", "router", "instructions"]);
  await view.unmount();
});

test("a tool list that fails to load keeps its note while searching, and the search doesn't say nothing matches", async () => {
  const { api } = fakeApi({
    toolPlugins: async () => {
      throw new Error("no");
    },
  });
  const view = await show(api);
  const note = () => doc.querySelector('.settings-surface [role="alert"]');
  assert.equal(note().textContent, "Couldn’t load the tools.");
  await typeQuery("web");
  assert.equal(note()?.textContent, "Couldn’t load the tools.");
  assert.equal(doc.querySelector(".plugin-search-empty"), null);
  assert.deepEqual(
    shownCards().map((card) => card.getAttribute("aria-label")),
    ["Tools"],
  );
  assert.equal(note().closest('[role="group"]').getAttribute("aria-label"), "Tools");
  // No hairline under the label: the note is a line like a row's.
  assert.doesNotMatch(note().className, /border-t/);
  await view.unmount();
});

test("while the tool list is still loading, a search that finds nothing yet says nothing, then answers", async () => {
  let release;
  const loaded = new Promise((done) => (release = done));
  const { api } = fakeApi({
    toolPlugins: async () => {
      await loaded;
      return tools();
    },
  });
  const view = await show(api);
  await typeQuery("web");
  assert.deepEqual(present(), []);
  assert.equal(doc.querySelector(".plugin-search-empty"), null, "tool rows could still match");
  release();
  await settle(30);
  assert.deepEqual(present(), ["web"]);
  await typeQuery("zebra");
  assert.equal(doc.querySelector(".plugin-search-empty").textContent, "No plugin matches “zebra”.");
  await view.unmount();
});
