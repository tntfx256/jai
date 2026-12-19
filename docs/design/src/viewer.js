const partSheets = [
  "phone-parts",
  "phone-mac",
  "ac-cards",
  "ac-settings",
  "ac-colours",
  "ac-new",
  "pane-cal-parts",
  "pane-todo-parts",
  "reminders-card",
  "reminders-planner",
  "refs-picker",
  "refs-add",
  "refs-quote",
  "refs-files",
  "refs-chips",
  "terminal-parts",
  "notify-kinds",
  "notify-states",
  "notify-system",
  "folders-sidebar",
  "folders-menus",
  "folders-dialogs",
  "folders-chat",
  "folders-agents",
  "queue-rows",
  "queue-paused",
  "queue-composer",
  "inbox-parts",
  "remove-parts",
  "work-parts",
  "chatstatus-parts",
  "card-parts",
  "agentchat-parts",
  "chatfolder-parts",
  "notes-parts",
  "jobs-rows",
  "jobs-view",
  "sched-sidebar",
  "sched-rows",
  "sched-run-rows",
  "sched-editor-parts",
  "sched-agent-parts",
  "working-sign",
  "working-change",
  "working-tools",
  "voice-button",
  "voice-dictating",
  "voice-cannot",
  "tw-parts",
  "browser-point-parts",
  "browser-parts",
  "browser-states",
  "browser-closed-parts",
  "browser-transcript",
  "browser-import-parts",
  "browser-link-parts",
  "browser-dialog-parts",
  "browser-more",
  "browser-device-parts",
  "mm-composer",
  "mm-transcript",
  "links-parts",
  "links-card",
  "agentmsg-parts",
  "files-tree",
  "files-git",
  "files-states",
  "files-previews",
  "files-menus",
  "files-actions-parts",
  "files-toggle",
  "plugins-window",
  "plugins-memory",
  "plugins-skills",
  "skills-card",
  "plugins-parts",
  "plugins-logger",
  "plugins-tools",
  "plugins-reply",
  "prompt-window",
  "prompt-parts",
  "perm-window",
  "perm-parts",
  "ghost-settings",
  "ghost-menubar",
  "ghost-shared",
  "ghost-parts",
  "overlay-settings",
  "overlay-dock",
  "overlay-menu",
  "overlay-ask",
  "overlay-ghost",
  "overlay-parts",
  "prov-window",
  "prov-parts",
  "tp-window",
  "tp-inspector",
  "tp-browser",
  "tp-floating",
  "tp-layers",
  "tp-parts",
  "tp-accent",
  "prov-chatgpt",
];

const root = document.getElementById("root");
const tools = root.querySelector(".design-tools");
const sectionSelect = tools.querySelector('[aria-label="Section"]');
const screenSelect = tools.querySelector('[aria-label="Screen"]');
const sectionContainer = sectionSelect.parentElement;
const main = document.createElement("main");
main.className = "design-boards";
root.append(main);
let route = resolveRoute(location.hash);
let zoomMode = innerWidth < 772 ? "actual" : "fit";
let theme =
  new URLSearchParams(location.search).get("theme") ||
  localStorage.getItem("hd-theme") ||
  (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
const appButtons = [...tools.querySelectorAll("#app button")];
const zoomButtons = [...tools.querySelectorAll("#zoom button")];
const themeButtons = [...tools.querySelectorAll("#theme button")];
// Use the two variants drawn on the toolbar for each of its groups.
const activeClass = appButtons[0].className;
const inactiveClass = appButtons[1].className;
function pressed(button, active) {
  button.setAttribute("aria-pressed", String(active));
  // All three groups use the same small button variants.
  button.className = active ? activeClass : inactiveClass;
}
function options(select, rows, value) {
  select.replaceChildren(
    ...rows.map(([id, label]) => {
      const option = document.createElement("option");
      option.dataset.slot = "native-select-option";
      option.className = "bg-[Canvas] text-[CanvasText]";
      option.value = id;
      option.textContent = label;
      return option;
    }),
  );
  select.value = value;
}
function applyZoom() {
  main.style.zoom =
    zoomMode === "fit"
      ? String(Math.min(1, (innerWidth - 32) / (route[0] === "web" ? 1280 : 740)))
      : "1";
  zoomButtons.forEach((button, i) => pressed(button, (i === 0) === (zoomMode === "fit")));
}
function applyTheme() {
  document.documentElement.dataset.theme = theme;
  document.body.dataset.theme = theme;
  localStorage.setItem("hd-theme", theme);
  themeButtons.forEach((button) => pressed(button, button.dataset.v === theme));
}
function render() {
  const [app, section, screen] = route;
  const sections = apps[app].sections;
  const screens = sections[section];
  appButtons.forEach((button, i) => pressed(button, appIds[i] === app));
  sectionContainer.hidden = Object.keys(sections).length === 1;
  options(
    sectionSelect,
    Object.keys(sections).map((id) => [id, sectionLabel(id)]),
    section,
  );
  options(
    screenSelect,
    [...screens.map(([id, label]) => [id, label]), ["all", "All screens"]],
    screen,
  );
  main.replaceChildren();
  for (const [id, label, mode] of screens.filter(([id]) => screen === "all" || id === screen)) {
    const board = document.createElement("section");
    board.className = "board";
    board.dataset.mode = mode;
    const markup = boardHtml(mode);
    if (typeof markup !== "string" || !markup.trim())
      throw new Error(`No board draws the mode "${mode}" (screen ${id})`);
    board.innerHTML = markup;
    const boardLabel = board.querySelector(".board-label");
    if (!boardLabel) throw new Error(`Board "${mode}" has no label`);
    boardLabel.textContent =
      screen === "all" ||
      partSheets.includes(mode) ||
      mode.startsWith("phone-") ||
      mode.startsWith("web-")
        ? label
        : "Mac";
    main.append(board);
    prepareBoard(board);
  }
  applyZoom();
}
function show(next) {
  route = next;
  history.replaceState(null, "", routeHash(route));
  render();
  scrollTo(0, 0);
}
function step(delta) {
  const order = orderOf(route[0]);
  const i = order.findIndex(([, section, screen]) => section === route[1] && screen === route[2]);
  show(order[(Math.max(0, i) + delta + order.length) % order.length]);
}
appButtons.forEach((button, i) =>
  button.addEventListener("click", () => show(orderOf(appIds[i])[0])),
);
sectionSelect.addEventListener("change", () =>
  show([route[0], sectionSelect.value, apps[route[0]].sections[sectionSelect.value][0][0]]),
);
screenSelect.addEventListener("change", () => show([route[0], route[1], screenSelect.value]));
tools.querySelector('[aria-label="Previous screen"]').addEventListener("click", () => step(-1));
tools.querySelector('[aria-label="Next screen"]').addEventListener("click", () => step(1));
zoomButtons.forEach((button, i) =>
  button.addEventListener("click", () => {
    zoomMode = i ? "actual" : "fit";
    applyZoom();
  }),
);
themeButtons.forEach((button) =>
  button.addEventListener("click", () => {
    theme = button.dataset.v;
    applyTheme();
    // Most sheets change colour in CSS alone. Keep local demo state and scroll.
    for (const board of main.children) {
      if (!Object.hasOwn(drawings, `board/${board.dataset.mode}-dark`)) continue;
      const replacement = board.cloneNode(false);
      replacement.innerHTML = boardHtml(board.dataset.mode);
      replacement.firstElementChild.textContent = board.firstElementChild.textContent;
      board.replaceWith(replacement);
      prepareBoard(replacement);
    }
  }),
);
addEventListener("hashchange", () => {
  route = resolveRoute(location.hash);
  render();
});
addEventListener("resize", applyZoom);
addEventListener("keydown", (event) => {
  if (
    event.defaultPrevented ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    /^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(event.target.tagName) ||
    event.target.isContentEditable
  )
    return;
  if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
    event.preventDefault();
    step(event.key === "ArrowLeft" ? -1 : 1);
  }
});
window.order = appIds.flatMap(orderOf);
window.go = (...parts) => show(resolveRoute(parts.join("/")));
applyTheme();
render();
