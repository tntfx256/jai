import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Window } from "happy-dom";

// Exercise the delivered offline document, not the application or viewer source.
const html = readFileSync(new URL("../index.dc.html", import.meta.url), "utf8");
const pinned = JSON.parse(
  readFileSync(new URL("./design-board-screens.json", import.meta.url), "utf8"),
);
function open(hash = "#desktop/planner/pane-day") {
  const win = new Window({ url: `https://design.invalid/${hash}`, width: 1200, height: 900 });
  // No layout pass or delayed frame callbacks are needed in this DOM.
  win.requestAnimationFrame = (cb) => {
    cb(0);
    return 1;
  };
  win.document.write(html.replace(/<style>[\s\S]*?<\/style>/, ""));
  // happy-dom does not execute scripts written by document.write by default.
  for (const script of win.document.querySelectorAll("script")) win.eval(script.textContent);
  return win;
}
const pick = (doc, label) => doc.querySelector(`select[aria-label="${label}"]`);
const button = (doc, group, text) =>
  [...doc.querySelectorAll(`[aria-label="${group}"] button`)].find((b) => b.textContent === text);
const values = (select) => [...select.options].map((o) => [o.value, o.textContent]);

test("the app, section and screen pickers match the pinned inventory and modes", async () => {
  const win = open();
  const doc = win.document;
  assert.equal(doc.querySelectorAll(".design-tools > *")[1].getAttribute("aria-label"), "App");
  assert.deepEqual(
    [...doc.querySelectorAll('[aria-label="App"] button')].map((b) => b.textContent),
    ["Desktop", "Mobile", "Web"],
  );
  assert.deepEqual(
    ["desktop", "mobile", "web"].map((a) => pinned.screens.filter((row) => row[0] === a).length),
    [224, 34, 29],
  );
  assert.equal(new Set(pinned.sections.map((row) => row[1])).size, pinned.sections.length);
  for (const app of ["desktop", "mobile", "web"]) {
    button(doc, "App", app[0].toUpperCase() + app.slice(1)).click();
    const sections = pinned.sections.filter((row) => row[0] === app);
    const section = pick(doc, "Section");
    assert.equal(section.parentElement.hidden, sections.length === 1);
    assert.deepEqual(
      values(section),
      sections.map(([, id, label]) => [id, label]),
    );
    for (const [, sectionId] of sections) {
      section.value = sectionId;
      section.dispatchEvent(new win.Event("change"));
      const screens = pinned.screens.filter((row) => row[0] === app && row[1] === sectionId);
      assert.deepEqual(values(pick(doc, "Screen")), [
        ...screens.map(([, , id, label]) => [id, label]),
        ["all", "All screens"],
      ]);
      for (const [, , id, , mode] of screens) {
        // Let the DOM release the previous board before drawing the next large sheet.
        await new Promise((resolve) => setImmediate(resolve));
        win.go(app, sectionId, id);
        assert.equal(win.location.hash, `#${app}/${sectionId}/${id}`);
        const boards = doc.querySelectorAll(".board");
        assert.equal(boards.length, 1, `${app}/${sectionId}/${id}`);
        assert.equal(boards[0].dataset.mode, mode);
        assert.ok(boards[0].children.length > 1, `${mode} draws`);
        assert.doesNotMatch(boards[0].textContent, /undefined|NaN/, mode);
      }
      win.go(app, sectionId, "all");
      assert.equal(doc.querySelectorAll(".board").length, screens.length);
      assert.deepEqual(
        [...doc.querySelectorAll(".board > .board-label")].map((n) => n.textContent),
        screens.map((row) => row[3]),
      );
    }
  }
  assert.equal(win.order.length, 287);
  win.close();
});

test("canonical and legacy hashes, fallbacks, go and app-local previous/next", () => {
  const win = open("#phone/settings");
  const doc = win.document;
  assert.equal(button(doc, "App", "Mobile").getAttribute("aria-pressed"), "true");
  assert.equal(pick(doc, "Screen").value, "settings");
  for (const [parts, expected] of [
    [["planner", "pane-day"], "#desktop/planner/pane-day"],
    [["phone", "all"], "#mobile/phone/all"],
    [["components", "composer"], "#desktop/components/composer"],
    [["web", "marketplace", "plugin"], "#web/marketplace/plugin"],
    [["phone", "nope"], "#mobile/phone/chats"],
    [["web"], "#web/website/home"],
    [["web", "nope", "x"], "#web/website/home"],
    [["mobile", "planner", "pane-day"], "#mobile/phone/chats"],
    [["constructor", "toString"], "#desktop/planner/pane-day"],
  ]) {
    win.go(...parts);
    assert.equal(win.location.hash, expected);
  }
  win.go("mobile", "phone", "chats");
  doc.querySelector('[aria-label="Previous screen"]').click();
  const mobile = pinned.screens.filter((row) => row[0] === "mobile");
  assert.equal(win.location.hash, `#${mobile.at(-1).slice(0, 3).join("/")}`);
  doc.querySelector('[aria-label="Next screen"]').click();
  assert.equal(win.location.hash, "#mobile/phone/chats");
  win.go("web", "marketplace", "publisher");
  doc.querySelector('[aria-label="Next screen"]').click();
  assert.equal(win.location.hash, "#web/website/home");
  win.dispatchEvent(new win.KeyboardEvent("keydown", { key: "ArrowRight" }));
  assert.equal(
    win.location.hash,
    `#${pinned.screens
      .filter((row) => row[0] === "web")[1]
      .slice(0, 3)
      .join("/")}`,
  );
  win.close();
});

test("theme and zoom controls preserve the route", () => {
  const win = open("#phone/chats");
  const doc = win.document;
  button(doc, "Theme", "Dark").click();
  assert.equal(doc.documentElement.dataset.theme, "dark");
  assert.equal(win.localStorage.getItem("hd-theme"), "dark");
  assert.equal(win.location.hash, "#phone/chats");
  button(doc, "Zoom", "100%").click();
  assert.equal(doc.querySelector("main").style.zoom, "1");
  button(doc, "Zoom", "Fit").click();
  assert.equal(button(doc, "Zoom", "Fit").getAttribute("aria-pressed"), "true");
  win.close();
});

test("Web boards retain their frames, Marketplace language and home content", () => {
  const win = open("#web/marketplace/plugin");
  const doc = win.document;
  assert.equal(doc.querySelector(".board-label").textContent, "Plugin page · window");
  assert.match(doc.querySelector('[data-testid="browser-url"]').textContent, /^jai\.tntfx\.io\//);
  for (const [, section, id, label] of pinned.screens.filter((row) => row[0] === "web")) {
    win.go("web", section, id);
    const board = doc.querySelector(".board");
    assert.doesNotMatch(
      board.textContent.replaceAll("secret store", ""),
      /\bstore\b/i,
      `${section}/${id}`,
    );
    if (label.endsWith("· parts")) continue;
    const phone = board.querySelectorAll('[data-testid="phone-site"]').length;
    assert.equal(phone === 1, label.includes("small screen"), id);
    assert.equal(board.querySelectorAll('[data-testid="browser-frame"]').length, 1 - phone, id);
    assert.equal(phone + board.querySelectorAll(".workspace").length, 1, id);
    assert.equal(board.querySelectorAll('[data-testid="wallpaper"]').length, 1 - phone, id);
  }
  win.go("web", "website", "home");
  const board = doc.querySelector(".board");
  assert.match(board.textContent, /What is JAI\?/);
  assert.match(board.textContent, /Just Another Intelligent Individual/);
  assert.equal(board.querySelectorAll('[data-testid="video-spot"]').length, 1);
  assert.equal(board.querySelectorAll('[aria-label="Questions"] button').length, 5);
  assert.match(board.textContent, /scripted/);
  assert.match(board.textContent, /draft/);
  win.close();
});

test("the workspace simulates replies locally and keeps both drafts", () => {
  const win = open("#desktop/chat/workspace");
  const doc = win.document;
  const a = doc.querySelector('[data-session="a"] textarea');
  a.value = "Draft A";
  doc.querySelector('[data-chat="b"]').click();
  const b = doc.querySelector('[data-session="b"]');
  assert.equal(b.hidden, false);
  const draft = b.querySelector("textarea");
  draft.value = "<i>Not HTML</i>";
  draft.dispatchEvent(new win.Event("input"));
  b.querySelector('[aria-label="Send message"]').click();
  assert.match(b.textContent, /<i>Not HTML<\/i>.*reply is simulated/s);
  draft.value = "Draft B";
  for (const theme of ["Dark", "Light"]) {
    button(doc, "Theme", theme).click();
    assert.ok(b.isConnected && !b.hidden, theme);
    assert.equal(doc.querySelector('[data-chat="b"]').getAttribute("aria-selected"), "true");
    assert.equal(draft.value, "Draft B");
    assert.match(b.textContent, /reply is simulated/);
  }
  doc.querySelector('[data-chat="a"]').click();
  assert.equal(a.value, "Draft A");
  assert.equal(b.hidden, true);
  win.close();
});

test("theme changes swap just the drawings with separate dark artwork", () => {
  const win = open("#desktop/transparency/all");
  const doc = win.document;
  const artwork = () =>
    doc.querySelector('[data-mode="tp-accent"] .tp-desk').style.getPropertyValue("--tp-sel-fg");
  const titles = () =>
    [...doc.querySelectorAll(".board > .board-label")].map((label) => label.textContent);
  button(doc, "Theme", "Light").click();
  const light = artwork();
  const labels = titles();
  button(doc, "Theme", "Dark").click();
  assert.notEqual(artwork(), light);
  assert.deepEqual(titles(), labels);
  win.close();
});

test("the animated and still writing faces each reference their own SVG mask", () => {
  const win = open("#desktop/working/sign");
  const doc = win.document;
  const masks = [...doc.querySelectorAll("svg.jf mask")];
  assert.ok(masks.length >= 3);
  assert.equal(new Set(masks.map((mask) => mask.id)).size, masks.length);
  for (const mask of masks) {
    const ink = mask.closest("svg").querySelector("[mask]");
    assert.equal(ink.getAttribute("mask"), `url(#${mask.id})`);
    assert.ok(doc.getElementById(mask.id) === mask);
  }
  win.close();
});

test("the permission and mic drawings keep the important states", () => {
  const win = open("#desktop/permissions/parts");
  const doc = win.document;
  const all = (selector) => Array.from(doc.querySelectorAll(selector));
  const disk = all('[data-permission="Full Disk Access"]');
  assert.ok(disk.some((row) => row.textContent.includes("Revoke…")));
  assert.ok(disk.some((row) => row.textContent.includes("Turned it off?Reopen JAI…")));
  for (const [sheet, cells] of [
    ["button", 19],
    ["dictating", 16],
    ["cannot", 10],
  ]) {
    win.go("desktop", "voice", sheet);
    assert.ok(all(".part").length >= cells, sheet);
    assert.doesNotMatch(doc.body.querySelector(".board").textContent, /preparing|command line/i);
  }
  const buttons = all(".mic-notice button").map((b) => b.textContent.trim());
  for (const label of ["Permissions…", "Download", "Cancel", "Try again"])
    assert.ok(buttons.includes(label), label);
  assert.equal(buttons.includes("Install…"), false);
  assert.equal(all('.mic-notice [role="progressbar"]').length, 1);
  win.close();
});

test("sample plugins and packs keep short manifest labels", () => {
  const catalog = readFileSync(new URL("../src/parts/catalog.html", import.meta.url), "utf8");
  const names = { plugins: [], packs: [], groups: [] };
  for (const [, group, key, field, text] of catalog.matchAll(
    /<!-- (plugins|groups|packs)\/([\w-]+)-(name|line) -->\n(.+)/g,
  )) {
    if (group !== "groups") assert.match(text, /^[A-Za-z0-9 ]{1,30}$/, key);
    if (field === "name") names[group].push(text);
  }
  assert.ok(names.plugins.length > 0);
  assert.deepEqual(names.groups, ["Models", "Planner", "Tools", "Memory", "Instructions", "Logs"]);
  assert.deepEqual(names.packs, ["Starter Pack", "Pro Pack"]);
});

test("adjustable inspectors have a narrow sheet, fixed illustrations keep their panel ratios", () => {
  const win = open("#desktop/browser/closed");
  const doc = win.document;
  const pane = doc.querySelector(".ws-inspector-divider:not([hidden]) + [data-dock]");
  assert.equal(
    doc.querySelector('[aria-label="Hide Inspector"]').getAttribute("aria-pressed"),
    "true",
  );
  assert.match(pane.querySelector("#pane-browser").textContent, /page was closed to save memory/i);
  // This DOM has no layout. Pin the sheet rule on the same marked panel and
  // exercise the actual geometry in Chrome and WebKit when changing the frame.
  assert.ok(
    /@container drawing \(width < 868px\)[^@]+?\.ws-inspector-divider:not\(\[hidden\]\) \+ \[data-dock\] \{ position: absolute;/.test(
      html,
    ),
    "the selected inspector must become a sheet at narrow widths",
  );
  for (const route of [
    ["desktop", "transparency", "inspector"],
    ["desktop", "transparency", "browser"],
    ["desktop", "browser", "dialog-parts"],
    ["web", "website", "download"],
    ["web", "website", "download-ready"],
  ]) {
    win.go(...route);
    const fixed = doc.querySelector(".ws-inspector-divider + [data-panel]");
    assert.ok(fixed && !fixed.hasAttribute("data-dock"), route.join("/"));
  }
  win.close();
});

test("the sent Markdown board preserves the original Markdown sample's spacing", () => {
  const win = open("#desktop/chat/sent-markdown");
  const raw = win.document.querySelector(".sent-md-chat .ws-user").textContent;
  assert.match(raw, /Tests passed on `main`\./);
  assert.match(raw, /\n\| Step \| Work \|\n/);
  assert.match(raw, /Review the release notes/);
  assert.match(raw, /\[release plan\]\(docs\/release-plan\.md\)/);
  win.close();
});

test("first-run Marketplace shows the requirements and uses one compact action size", () => {
  const win = open("#desktop/cleanslate/models");
  const doc = win.document;
  for (const route of [
    "models",
    "connect",
    "packs",
    "choices",
    "model-states",
    "remove",
    "local",
    "pack-install",
  ]) {
    win.go("desktop", "cleanslate", route);
    const board = doc.querySelector(".board");
    assert.doesNotMatch(
      board.textContent,
      /Set up the rest|Choose parts|Connect a model|Install a model/i,
    );
    for (const button of board.querySelectorAll(
      '.sl-setup button[data-slot="button"], .sl-sheet button[data-slot="button"]',
    )) {
      assert.ok(
        button.classList.contains("h-7"),
        `${route}: ${button.textContent.trim()} uses compact height`,
      );
      assert.ok(
        button.classList.contains("px-3"),
        `${route}: ${button.textContent.trim()} uses compact horizontal padding`,
      );
    }
  }
  win.go("desktop", "cleanslate", "models");
  assert.match(
    doc.querySelector(".board").textContent,
    /Marketplace.*Provider · Not connected.*Context · Not installed/s,
  );
  assert.match(
    doc.querySelector(".board").textContent,
    /Import Plugin….*\.jaiplugin or local development folder/s,
  );
  win.go("desktop", "cleanslate", "packs");
  assert.match(
    doc.querySelector(".board").textContent,
    /Provider · Connected.*Context · Not installed.*Install Context/s,
  );
  win.go("desktop", "cleanslate", "choices");
  assert.match(doc.querySelector(".board").textContent, /Context · Active.*Ready to chat/s);
  win.close();
});
