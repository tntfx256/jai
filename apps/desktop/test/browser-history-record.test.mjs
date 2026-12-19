import test from "node:test";
import assert from "node:assert/strict";
import { agentSetup } from "./fixtures/fake-drivers.mjs";

// What the browser manager tells the address list: the pages that were committed, and only those. The list itself is in
// browser-history.test.mjs; here it is a sink that records what it is told, and that knows nothing else (a read of it would throw).

function sink() {
  const told = [];
  const allowed = new Set(["visit", "retitle"]);
  const history = new Proxy(
    {
      visit: (...args) => void told.push(["visit", ...args]),
      retitle: (...args) => void told.push(["retitle", ...args]),
    },
    {
      get(target, name) {
        if (!allowed.has(name)) throw new Error(`the manager used history.${String(name)}`);
        return target[name];
      },
    },
  );
  return { history, told };
}
const visits = (told) => told.filter(([kind]) => kind === "visit").map(([, url]) => url);

for (const owner of ["user", "agent"]) {
  test(`${owner} tab: a committed page is told once, with its title when it is known, and the title that comes later`, () => {
    const { history, told } = sink();
    const { manager, views } = agentSetup({ history });
    assert.equal(manager.openUrl("c", "https://ferries.example/a", owner).ok, true);
    const page = views[0].webContents;
    page.commit("https://ferries.example/a", "Ferries");
    assert.deepEqual(told, [["visit", "https://ferries.example/a", "Ferries"]]);
    page.title = "Ferries · fares";
    page.emit("page-title-updated", {}, "Ferries · fares");
    assert.deepEqual(told.at(-1), ["retitle", "https://ferries.example/a", "Ferries · fares"]);
    // Another page of the tab is another visit; coming back to the first is one more.
    page.commit("https://ferries.example/b", "");
    page.commit("https://ferries.example/a", "Ferries");
    assert.deepEqual(visits(told), [
      "https://ferries.example/a",
      "https://ferries.example/b",
      "https://ferries.example/a",
    ]);
  });
}

test("a page on this Mac is a page like any other", () => {
  const { history, told } = sink();
  const { manager, views } = agentSetup({ history });
  manager.openUrl("c", "http://localhost:5173/app");
  views[0].webContents.commit("http://localhost:5173/app", "App");
  assert.deepEqual(visits(told), ["http://localhost:5173/app"]);
});

test("a page that did not load is not told: an error answer, no answer, a failure, a refused address", () => {
  const { history, told } = sink();
  const { manager, views } = agentSetup({ history });
  manager.openUrl("c", "https://a.example/");
  const page = views[0].webContents;
  for (const code of [400, 403, 404, 500, 503, 0, -1, undefined, Number.NaN, "200"]) {
    page.url = `https://a.example/${String(code)}`;
    page.emit("did-navigate", {}, `https://a.example/${String(code)}`, code);
  }
  page.emit("did-fail-load", {}, -102, "ERR_CONNECTION_REFUSED", "https://a.example/down", true);
  page.emit(
    "did-fail-load",
    {},
    -202,
    "ERR_CERT_AUTHORITY_INVALID",
    "https://a.example/cert",
    true,
  );
  // A refused address never commits; what the manager refuses is not told either.
  page.navigate("will-navigate", "file:///etc/hosts");
  page.emit("did-navigate", {}, "file:///etc/hosts", -1);
  page.emit("did-navigate", {}, "about:blank", -1);
  assert.deepEqual(told, []);
  // A page that did load after them is.
  page.commit("https://a.example/ok", "Fine");
  assert.deepEqual(visits(told), ["https://a.example/ok"]);
});

test("a redirect is one visit, to the page it ended at; a reload, a page changing its own address and a frame are none", () => {
  const { history, told } = sink();
  const { manager, views } = agentSetup({ history });
  manager.openUrl("c", "https://a.example/start");
  const page = views[0].webContents;
  // The hops are not committed: only the last page is.
  page.navigate("will-redirect", "https://a.example/hop");
  page.emit("did-redirect-navigation", { url: "https://a.example/hop", isMainFrame: true });
  page.commit("https://a.example/end", "End");
  assert.deepEqual(visits(told), ["https://a.example/end"]);
  // Reload, from the pane, from the menu bar, or the page's own: the same address again.
  manager.reload("c");
  page.commit("https://a.example/end", "End");
  page.commit("https://a.example/end", "End");
  assert.deepEqual(visits(told), ["https://a.example/end"]);
  // The page moved within itself.
  page.emit("did-navigate-in-page", {}, "https://a.example/end#top", true);
  page.emit("did-navigate-in-page", {}, "https://a.example/end/app-route", true);
  assert.deepEqual(visits(told), ["https://a.example/end"]);
  // A reload of where it moved to is a page that committed, and was never told: the address told last is another.
  page.commit("https://a.example/end/app-route", "Route");
  assert.deepEqual(visits(told), ["https://a.example/end", "https://a.example/end/app-route"]);
  // A frame's navigation is not a page: the main frame's commit is the only event the manager listens to.
  page.emit("did-frame-navigate", {}, "https://ads.example/x", 200, "OK", false);
  assert.deepEqual(visits(told), ["https://a.example/end", "https://a.example/end/app-route"]);
});

test("the page that was closed to save memory and comes back is not a new visit", () => {
  const { history, told } = sink();
  const { manager, views } = agentSetup({ history, maxViews: 1 });
  manager.openUrl("a", "https://a.example/page");
  views[0].webContents.commit("https://a.example/page", "A");
  manager.openUrl("b", "https://b.example/page");
  views[1].webContents.commit("https://b.example/page", "B");
  assert.deepEqual(visits(told), ["https://a.example/page", "https://b.example/page"]);
  // Chat a's page was given up for b's; its Reload brings it back at its own address.
  manager.reload("a");
  const revived = views.at(-1).webContents;
  assert.notEqual(revived, views[0].webContents, "a new view");
  revived.commit("https://a.example/page", "A");
  assert.deepEqual(visits(told), ["https://a.example/page", "https://b.example/page"]);
});

test("a list that throws does not stop the page: its state is told as ever", () => {
  const { manager, views, events } = agentSetup({
    history: {
      visit() {
        throw new Error("SENTINEL");
      },
      retitle() {
        throw new Error("SENTINEL");
      },
    },
  });
  manager.openUrl("c", "https://a.example/");
  const page = views[0].webContents;
  assert.doesNotThrow(() => page.commit("https://a.example/", "A"));
  assert.doesNotThrow(() => page.emit("page-title-updated", {}, "B"));
  assert.equal(events.filter((event) => event.type === "state").at(-1).tab.page, "page");
});

test("with no list (the boards, the tests that never had one) nothing is asked", () => {
  const { manager, views } = agentSetup();
  manager.openUrl("c", "https://a.example/");
  assert.doesNotThrow(() => views[0].webContents.commit("https://a.example/", "A"));
});

test("a page that answered with an error and then loaded at the same address is a visit: a reload is only of what was told", () => {
  const { history, told } = sink();
  const { manager, views } = agentSetup({ history });
  manager.openUrl("c", "https://a.example/");
  const page = views[0].webContents;
  // A challenge, or a server that was down for a moment, and then the page.
  page.title = "Just a moment...";
  page.emit("did-navigate", {}, "https://a.example/", 403);
  page.emit("page-title-updated", {}, "Just a moment...");
  assert.deepEqual(told, [], "nothing of the 403: not as a visit, and its title is no page's");
  page.title = "Real";
  page.emit("did-navigate", {}, "https://a.example/", 200);
  page.emit("page-title-updated", {}, "Real");
  assert.deepEqual(told, [
    ["visit", "https://a.example/", "Real"],
    ["retitle", "https://a.example/", "Real"],
  ]);
  // And the same address again is a reload.
  page.emit("did-navigate", {}, "https://a.example/", 200);
  assert.deepEqual(visits(told), ["https://a.example/"]);
});

test("the title of an error page does not become the title of the page that was kept for that address", () => {
  const { history, told } = sink();
  const { manager, views } = agentSetup({ history });
  manager.openUrl("c", "https://a.example/");
  const page = views[0].webContents;
  page.commit("https://a.example/", "Dashboard");
  page.title = "502 Bad Gateway";
  page.emit("did-navigate", {}, "https://a.example/", 502);
  page.emit("page-title-updated", {}, "502 Bad Gateway");
  assert.deepEqual(told, [["visit", "https://a.example/", "Dashboard"]]);
  // It is the page again after that, and a reload of it can change its title.
  page.title = "Dashboard (3)";
  page.emit("did-navigate", {}, "https://a.example/", 200);
  page.emit("page-title-updated", {}, "Dashboard (3)");
  assert.deepEqual(told.at(-1), ["retitle", "https://a.example/", "Dashboard (3)"]);
  assert.deepEqual(
    visits(told),
    ["https://a.example/", "https://a.example/"],
    "a page that came after an error",
  );
});

test("a title is told only for the page that was told: a page that moves within itself, or one that was not told, has none", () => {
  const { history, told } = sink();
  const { manager, views } = agentSetup({ history });
  manager.openUrl("c", "https://a.example/");
  const page = views[0].webContents;
  page.commit("https://a.example/", "A");
  page.emit("did-navigate-in-page", {}, "https://a.example/route", true);
  page.emit("page-title-updated", {}, "Route title");
  assert.deepEqual(told, [["visit", "https://a.example/", "A"]]);
  // An address that was not kept (a failure) and its title.
  page.emit("did-navigate", {}, "https://b.example/", 404);
  page.emit("page-title-updated", {}, "Not here");
  assert.equal(told.length, 1);
  // Back at the first: it is a visit, since another page came between.
  page.commit("https://a.example/", "A");
  assert.deepEqual(visits(told), ["https://a.example/", "https://a.example/"]);
});

test("the address told last is compared without its fragment: the same page at another fragment is the same visit, and its title is still told", () => {
  const { history, told } = sink();
  const { manager, views } = agentSetup({ history });
  manager.openUrl("c", "https://a.example/x");
  const page = views[0].webContents;
  page.commit("https://a.example/x#one", "X");
  assert.deepEqual(told, [["visit", "https://a.example/x", "X"]], "told without the fragment");
  // A load of the same page at another fragment (a link from elsewhere, a reload of the address as it is) is no new visit.
  page.emit("did-navigate", {}, "https://a.example/x#two", 200);
  page.emit("did-navigate", {}, "https://a.example/x", 200);
  assert.deepEqual(visits(told), ["https://a.example/x"]);
  page.title = "X (2)";
  page.emit("page-title-updated", {}, "X (2)");
  assert.deepEqual(told.at(-1), ["retitle", "https://a.example/x", "X (2)"]);
  // Another page is a visit.
  page.commit("https://a.example/y#one", "Y");
  assert.deepEqual(visits(told), ["https://a.example/x", "https://a.example/y"]);
});
