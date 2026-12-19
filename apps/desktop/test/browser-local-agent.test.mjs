import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./fixtures/fake-views.mjs";
import { agentSetup, signal } from "./fixtures/fake-drivers.mjs";

// An agent never reads a file on this Mac the person opened in the Browser (browser-local.ts): not in the person's tab, not in the agent's
// own tab after the person typed a file into it, and not after that page was closed to save memory. Over the manager with fake views.

const PAGE = "jai-file://tok/index.html";
const local = {
  partition: "persist:jai-browser-local",
  ready: async () => {},
  open: (text) => (text === "/x/index.html" ? { page: PAGE } : null),
  isPage: (url) => url.startsWith("jai-file://tok/"),
  sameFolder: (a, b) => a.startsWith("jai-file://tok/") && b.startsWith("jai-file://tok/"),
  shown: (url) => (url.startsWith("jai-file://tok/") ? "file:///x/" + url.slice(15) : url),
};
const flush = () => new Promise((resolve) => setTimeout(resolve, 20));
const refused = /a file on this Mac, which an agent can't read/;

test("a file the person types into the agent's tab: the agent's view goes, and it cannot have the page back", async () => {
  const env = setup({ local });
  const port = env.manager.agentPort("chat");
  const gone = [];
  port.on("gone", (event) => gone.push(event.reason));
  await port.ready();
  await port.navigate("https://a.example/");
  env.views.at(-1).webContents.commit("https://a.example/", "A");
  env.manager.go("chat", "/x/index.html", "agent");
  await flush();
  const view = env.views.at(-1);
  assert.equal(view.partition, local.partition);
  view.webContents.commit(PAGE, "");
  assert.deepEqual(gone, ["evicted"]);
  assert.equal(port.hasPage(), false);
  await assert.rejects(port.ready({ page: true }), refused);
  await assert.rejects(port.ready(), refused);
  assert.throws(() => port.debugger());
  // Its view is gone: going anywhere from here is refused too.
  assert.equal((await port.navigate("https://b.example/")).ok, false);
  // Its address reads as the file's, never the token.
  assert.equal(port.url(), "file:///x/index.html");
});

test("the person's local page, closed to save memory and named by the agent: not loaded again for it", async () => {
  let port;
  const env = setup({
    local,
    byId: true,
    maxViews: 1,
    createDriver: (options) => {
      port = options.port;
      return {
        forCall: () => ({ read: async () => ({ outcome: "read" }) }),
        setViewport: async () => {},
        dispose() {},
      };
    },
  });
  const go = env.manager.go("chat", "/x/index.html", null);
  await flush();
  env.views.at(-1).webContents.commit(PAGE, "");
  // Another chat's tab, shown, takes the one place: the local page is closed to save memory.
  const other = env.manager.go("other", "https://c.example/", null);
  await flush();
  env.views.at(-1).webContents.commit("https://c.example/", "C");
  env.manager.setViewport({
    chatId: "other",
    tabId: other.tabId,
    owner: "user",
    rect: { x: 0, y: 0, width: 400, height: 300 },
    visible: true,
    still: false,
  });
  await flush();
  assert.equal(env.manager.state("chat", go.tabId).evicted, true);
  await env.manager.agent("chat", signal()).read({ tab: go.tabId });
  assert.equal(port.hasPage(), false);
  const before = env.views.length;
  await assert.rejects(port.ready({ page: true }), refused);
  assert.equal(env.views.length, before, "no view is made for it");
});

test("an agent whose own tab the person gave a file to opens its web address in another tab", async () => {
  const env = agentSetup({ local });
  await env.open("chat", "https://a.example/");
  env.views.at(-1).webContents.commit("https://a.example/", "A");
  env.manager.go("chat", "/x/index.html", "agent");
  await flush();
  const localView = env.views.at(-1);
  localView.webContents.commit(PAGE, "");
  const before = env.views.length;
  const opened = await env.open("chat", "https://b.example/");
  assert.notEqual(opened.isError, true, JSON.stringify(opened));
  const made = env.views.slice(before);
  assert.equal(made.length, 1, "a view of its own");
  assert.notEqual(made[0].partition, local.partition);
  assert.equal(localView.webContents.destroyed, false, "the person's file stays where it is");
});

test("the person's own local tab, named by the agent: no page, no debugger", async () => {
  let port;
  const env = setup({
    local,
    byId: true,
    createDriver: (options) => {
      port = options.port;
      return {
        forCall: () => ({ read: async () => ({ outcome: "read" }) }),
        setViewport: async () => {},
        dispose() {},
      };
    },
  });
  const go = env.manager.go("chat", "/x/index.html", null);
  await flush();
  env.views.at(-1).webContents.commit(PAGE, "");
  await env.manager.agent("chat", new AbortController().signal).read({ tab: go.tabId });
  assert.equal(port.hasPage(), false);
  await assert.rejects(port.ready(), refused);
  assert.throws(() => port.debugger());
});

test("a local page with no title of its own is named by its file, never by its address", async () => {
  const env = setup({ local });
  env.manager.go("chat", "/x/index.html", null);
  await flush();
  // Chromium's title for a page with no <title> is its address.
  env.views.at(-1).webContents.commit(PAGE, PAGE);
  const state = env.manager.state("chat");
  assert.equal(state.url, "file:///x/index.html");
  assert.equal(state.title, "index.html");
});
