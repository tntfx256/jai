// The Terminal pane's renderer rules without xterm (it cannot lay out in a DOM that has no layout): the theme from the tokens, the tokens'
// contrast, and the registry that holds the shells, driven by a fake of the main process and a fake screen.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { stop as stopEsbuild } from "esbuild";
import "./fixtures/dom.mjs";
import { desktopRoot, load } from "./fixtures/renderer-load.mjs";

const {
  terminalTheme,
  parseColour,
  composite,
  contrast,
  toHex,
  ansiColours,
  createTerminalRegistry,
  MAX_SHELLS,
  WRITE_PIECE,
  NAME_MAX,
} = await load("terminalTheme", "terminalRegistry");
await stopEsbuild();
after(() => stopEsbuild());

const tokensCss = await readFile(
  join(desktopRoot, "..", "..", "packages", "ui", "src", "tokens.css"),
  "utf8",
);
/** The custom properties of one theme's block in tokens.css. */
function tokens(theme) {
  const block = new RegExp(`:root\\[data-theme="${theme}"\\]\\s*\\{([^}]*)\\}`).exec(
    tokensCss,
  )?.[1];
  assert.ok(block, `a block for ${theme}`);
  const out = {};
  for (const [, name, value] of block.matchAll(/(--[\w-]+):\s*([^;]+);/g)) out[name] = value.trim();
  return out;
}
const resolver = (theme) => {
  const all = tokens(theme);
  const read = (name) => {
    let value = all[name];
    for (let i = 0; value?.startsWith("var("); i++) value = all[value.slice(4, -1)];
    return value;
  };
  return read;
};

test("colours: hex and rgb forms parse, translucency composites over the ground, contrast follows WCAG", () => {
  assert.deepEqual(parseColour("#fff"), { r: 255, g: 255, b: 255, a: 1 });
  assert.deepEqual(parseColour("rgba(0, 0, 0, 0.86)"), { r: 0, g: 0, b: 0, a: 0.86 });
  assert.deepEqual(parseColour("rgb(10 20 30 / 50%)"), { r: 10, g: 20, b: 30, a: 0.5 });
  assert.equal(parseColour("blue"), null);
  assert.equal(
    toHex(composite({ r: 0, g: 0, b: 0, a: 0.5 }, { r: 255, g: 255, b: 255, a: 1 })),
    "#808080",
  );
  assert.ok(
    Math.abs(contrast({ r: 0, g: 0, b: 0, a: 1 }, { r: 255, g: 255, b: 255, a: 1 }) - 21) < 0.01,
  );
});

for (const theme of ["dark", "light"]) {
  test(`the ${theme} theme: opaque colours from the tokens, every one readable on the ground`, () => {
    const read = resolver(theme);
    const made = terminalTheme(read);
    assert.equal(made.background, toHex(parseColour(read("--card"))));
    assert.match(made.foreground, /^#[0-9a-f]{6}$/);
    for (const [key] of ansiColours) assert.match(made[key], /^#[0-9a-f]{6}$/, key);
    const ground = parseColour(made.background);
    for (const [key] of ansiColours) {
      const need = key === "black" || key === "brightBlack" ? 3 : 4.5;
      const got = contrast(parseColour(made[key]), ground);
      assert.ok(got >= need, `${theme} ${key} ${made[key]} is ${got.toFixed(2)}:1, needs ${need}`);
    }
    assert.ok(contrast(parseColour(made.foreground), ground) >= 7, "text");
    assert.ok(
      contrast(parseColour(made.foreground), parseColour(made.selectionBackground)) >= 4.5,
      "text on the selection",
    );
    assert.ok(contrast(parseColour(made.cursor), ground) >= 3, "the cursor");
    assert.notEqual(made.background, "#000000", "not xterm's own default");
  });
}

test("the two themes differ, and a token that is not a colour is an error that names it", () => {
  assert.notEqual(
    terminalTheme(resolver("dark")).background,
    terminalTheme(resolver("light")).background,
  );
  assert.throws(() => terminalTheme(() => "not a colour"), /--card is not a colour/);
});

/** A fake of the main process's side of the pane, and a screen that records what is done to it. */
function setup(extra = {}) {
  const calls = [];
  const listeners = { data: [], exit: [] };
  let n = 0;
  const api = {
    termOpen: async (chatId, size) => {
      calls.push(["open", chatId, size]);
      if (extra.fail) return { ok: false, code: "failed", message: extra.fail };
      return {
        ok: true,
        id: `t${++n}`,
        folder: extra.folder ?? "/work/jai",
        fellBack: Boolean(extra.fellBack),
        shell: "/bin/zsh",
      };
    },
    termWrite: async (id, data) => void calls.push(["write", id, data.length]),
    termResize: async (id, cols, rows) => void calls.push(["resize", id, cols, rows]),
    termAck: async (id, chars) => void calls.push(["ack", id, chars]),
    termRestart: async (id) => (
      calls.push(["restart", id]),
      { ok: true, folder: "/work/jai", fellBack: false }
    ),
    termClose: async (id) => void calls.push(["close", id]),
    onTermData: (fn) => (
      listeners.data.push(fn),
      () => listeners.data.splice(listeners.data.indexOf(fn), 1)
    ),
    onTermExit: (fn) => (
      listeners.exit.push(fn),
      () => listeners.exit.splice(listeners.exit.indexOf(fn), 1)
    ),
  };
  const views = [];
  const makeView = (element) => {
    const view = {
      element,
      written: [],
      themes: [],
      opens: 0,
      fits: 0,
      grid: { cols: 100, rows: 30 },
      input: () => {},
      title: () => {},
      open: () => void view.opens++,
      write: (data, done) => (view.written.push(data), done()),
      onInput: (fn) => (view.input = fn),
      onTitle: (fn) => (view.title = fn),
      fit: () => (view.fits++, view.grid),
      setTheme: (theme) => view.themes.push(theme),
      focus: () => {},
      refresh: () => {},
      dispose: () => (view.disposed = true),
    };
    views.push(view);
    return view;
  };
  const registry = createTerminalRegistry(
    api,
    extra.wrapView ? extra.wrapView(makeView) : makeView,
    () => ({ background: "#111111" }),
  );
  return { registry, calls, listeners, views, api };
}
const send = (listeners, event) => listeners.data.forEach((fn) => fn(event));

test("a chat's first shell: opened in the main process, its screen made, the tab named after the folder", async () => {
  const { registry, calls, views } = setup();
  await registry.open("chat");
  assert.deepEqual(calls[0], ["open", "chat", { cols: 80, rows: 24 }]);
  const state = registry.get("chat");
  assert.deepEqual(state.tabs, [{ id: "t1", title: "jai", ended: null }]);
  assert.equal(state.active, "t1");
  assert.equal(views.length, 1);
  assert.deepEqual(registry.get("other"), { tabs: [], active: null, notice: null, idle: false });
});

test("output is written to the screen of its tab and acknowledged once written, also while the tab is not on show", async () => {
  const { registry, calls, listeners, views } = setup();
  await registry.open("chat");
  await registry.open("chat");
  registry.select("chat", "t2");
  send(listeners, { id: "t1", data: "hidden output" });
  assert.deepEqual(views[0].written.at(-1), "hidden output");
  assert.deepEqual(calls.at(-1), ["ack", "t1", 13]);
  send(listeners, { id: "gone", data: "x" });
});

test("typing reaches the shell, and a large paste goes in pieces no bigger than the main process takes", async () => {
  const { registry, calls, views } = setup();
  await registry.open("chat");
  views[0].input("ls\r");
  views[0].input("x".repeat(WRITE_PIECE * 2 + 5));
  assert.deepEqual(
    calls.filter((c) => c[0] === "write"),
    [
      ["write", "t1", 3],
      ["write", "t1", WRITE_PIECE],
      ["write", "t1", WRITE_PIECE],
      ["write", "t1", 5],
    ],
  );
});

test("a tab's title follows the shell until the person names it; a name stays, and an empty one gives the shell's title back", async () => {
  const { registry, views } = setup();
  await registry.open("chat");
  const title = () => registry.get("chat").tabs[0];
  views[0].title("vim notes.md");
  assert.equal(title().title, "vim notes.md");
  registry.rename("t1", "tests");
  views[0].title("pnpm test");
  assert.equal(title().title, "tests");
  registry.rename("t1", null);
  assert.equal(title().title, "pnpm test");
  registry.rename("t1", "x".repeat(100));
  assert.equal(title().title.length, NAME_MAX);
});

test("a shell that ended says so, and Restart brings the same tab back", async () => {
  const { registry, calls, listeners, views } = setup();
  await registry.open("chat");
  listeners.exit.forEach((fn) => fn({ id: "t1", code: 3, signal: null }));
  assert.deepEqual(registry.get("chat").tabs[0].ended, { code: 3, signal: null });
  await registry.restart("t1");
  assert.deepEqual(calls.at(-1), ["restart", "t1"]);
  assert.equal(registry.get("chat").tabs[0].ended, null);
  assert.equal(registry.get("chat").tabs.length, 1);
  await registry.restart("t1");
  assert.equal(
    calls.filter((c) => c[0] === "restart").length,
    1,
    "a shell that is running is not restarted",
  );
  assert.ok(views[0].written.at(-1).includes("\r\n"));
});

test("eight shells is the most; the ninth says so and opens nothing", async () => {
  const { registry, calls } = setup();
  for (let i = 0; i < MAX_SHELLS; i++) await registry.open("chat");
  await registry.open("chat");
  assert.equal(registry.get("chat").tabs.length, MAX_SHELLS);
  assert.equal(calls.filter((c) => c[0] === "open").length, MAX_SHELLS);
  assert.match(registry.get("chat").notice, /8 shells is the most/);
});

test("a shell that cannot start says why and leaves no tab; closing the last tab is on purpose and opens nothing by itself", async () => {
  const failing = setup({ fail: "/bin/zsh could not be started: nope" });
  await failing.registry.open("chat");
  assert.deepEqual(
    [failing.registry.get("chat").tabs.length, failing.registry.get("chat").notice],
    [0, "/bin/zsh could not be started: nope"],
  );
  const { registry, calls } = setup();
  await registry.open("chat");
  await registry.close("chat", "t1");
  assert.deepEqual(
    [registry.get("chat").tabs.length, registry.get("chat").idle, calls.at(-1)],
    [0, true, ["close", "t1"]],
  );
  await registry.open("chat");
  assert.equal(registry.get("chat").idle, false);
});

test("a chat's folder that was gone is said on the screen's first line", async () => {
  const { registry, views } = setup({ fellBack: true });
  await registry.open("chat");
  assert.match(views[0].written[0], /home folder/);
});

test("a screen is opened once and moved in and out of the pane; it is fitted only where it has a size, and a resize is sent only when the size changed", async () => {
  const { registry, calls, views } = setup();
  await registry.open("chat");
  const pane = document.createElement("div");
  document.body.append(pane);
  const view = views[0];
  registry.attach("t1", pane);
  assert.equal(pane.firstChild, view.element);
  assert.deepEqual([view.opens, view.fits], [1, 0], "opened, not fitted: it has no size yet");
  Object.defineProperty(view.element, "clientWidth", { value: 600, configurable: true });
  Object.defineProperty(view.element, "clientHeight", { value: 400, configurable: true });
  registry.refit("t1");
  registry.refit("t1");
  assert.equal(view.fits, 2);
  assert.deepEqual(
    calls.filter((c) => c[0] === "resize"),
    [["resize", "t1", 100, 30]],
    "sent once for the same size",
  );
  view.grid = { cols: 90, rows: 30 };
  registry.refit("t1");
  assert.deepEqual(calls.filter((c) => c[0] === "resize").at(-1), ["resize", "t1", 90, 30]);
  registry.detach(pane);
  assert.equal(pane.childElementCount, 0);
  registry.refit("t1");
  assert.equal(view.fits, 3, "out of the page it is not fitted");
  registry.attach("t1", pane);
  registry.attach("t1", pane);
  assert.equal(pane.childElementCount, 1);
  assert.equal(view.opens, 1, "opened once, however often it is moved");
});

test("the theme changes every screen, and a new screen starts with the current one", async () => {
  const { registry, views } = setup();
  await registry.open("chat");
  registry.setTheme({ background: "#222222" });
  assert.deepEqual(views[0].themes.at(-1), { background: "#222222" });
  await registry.open("chat");
  assert.deepEqual(views[1].themes, [{ background: "#222222" }]);
});

test("a chat that is deleted for good loses its tabs and screens, and a shell that was starting is closed", async () => {
  const { registry, calls, views } = setup();
  await registry.open("chat");
  await registry.open("chat");
  await registry.open("other");
  let heard = 0;
  registry.subscribe(() => heard++);
  registry.forgetChat("chat");
  assert.deepEqual([registry.get("chat").tabs.length, registry.get("other").tabs.length], [0, 1]);
  assert.deepEqual(
    views.map((v) => Boolean(v.disposed)),
    [true, true, false],
  );
  assert.ok(heard >= 1);
  // A chat that never had a tab is a no-op, and a new chat of the same id (undo of a removal is not possible) starts clean.
  registry.forgetChat("never");
  const slow = setup();
  const pending = slow.registry.open("gone");
  slow.registry.forgetChat("gone");
  await pending;
  assert.equal(slow.registry.get("gone").tabs.length, 0);
  assert.deepEqual(slow.calls, [], "no PTY starts while the view is loading");
  assert.equal(slow.views[0].disposed, true);
  void calls;
});

test("a cold or failed screen load does not start a PTY; retry can open one", async () => {
  let finish;
  let fail = true;
  const { registry, calls, listeners, views } = setup({
    wrapView: (makeView) => async (element) => {
      if (fail)
        await new Promise((resolve, reject) => {
          finish = reject;
        });
      return makeView(element);
    },
  });
  const waiting = registry.open("chat");
  assert.deepEqual(calls, []);
  finish(new Error("chunk unavailable"));
  await waiting;
  assert.equal(registry.get("chat").tabs.length, 0);
  assert.match(registry.get("chat").notice, /Try again/);
  fail = false;
  await registry.open("chat");
  send(listeners, { id: "t1", data: "startup" });
  listeners.exit.forEach((fn) => fn({ id: "t1", code: 0, signal: null }));
  assert.equal(views[0].written.at(-1), "startup");
  assert.deepEqual(calls.at(-1), ["ack", "t1", 7]);
  assert.deepEqual(registry.get("chat").tabs[0].ended, { code: 0, signal: null });
});

test("disposing the registry while termOpen is pending disposes the view and closes the shell", async () => {
  const { registry, calls, api, views } = setup();
  const open = api.termOpen;
  let finish;
  let started;
  const opening = new Promise((resolve) => {
    started = resolve;
  });
  api.termOpen = async (...args) => {
    started();
    await new Promise((resolve) => {
      finish = resolve;
    });
    return open(...args);
  };
  const pending = registry.open("chat");
  await opening;
  registry.dispose();
  finish();
  await pending;
  assert.equal(views[0].disposed, true);
  assert.deepEqual(calls.at(-1), ["close", "t1"]);
  assert.deepEqual(registry.get("chat").tabs, []);
});
