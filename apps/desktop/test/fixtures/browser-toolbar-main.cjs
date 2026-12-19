// Runs under the real Electron, started by browser-toolbar-electron.test.mjs. It loads pages the test wrote (the Browser pane's own markup,
// in the inspector's own boxes, with the stylesheet the app is built with) into a window that is never shown and cannot take focus
// (electron-background.cjs), which still lays them out, and reports what the toolbar does at each width: whether Forward is drawn, how wide
// the address field is, whether ⋯ is inside its row, where "+" sits among the tabs. It prints one RESULT line.
//
// JAI_TOOLBAR_PAGES is the folder with the pages; JAI_TOOLBAR_NAMES is the JSON list of their names (<name>.html).
const { app } = require("electron");
const path = require("node:path");
const { background, backgroundWindow } = require(
  path.join(process.env.JAI_FIXTURES, "electron-background.cjs"),
);

background();

const dir = process.env.JAI_TOOLBAR_PAGES;
const names = JSON.parse(process.env.JAI_TOOLBAR_NAMES);

/** Run in the page: each tab's parts, where they are, and the contrast of the working mark against what is behind it. */
const tabInfoSource = `
function tabInfo() {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  // Any CSS colour as sRGB with alpha (the canvas converts what the computed value says: rgb, oklab, color(srgb ...)).
  const rgba = (css) => {
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = "#000";
    context.fillStyle = css;
    context.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data;
    return [r, g, b, a / 255];
  };
  // What is behind an element: its ancestors' backgrounds composited, over the page's own (white in the light theme, black in the dark).
  const behind = (element) => {
    const chain = [];
    for (let node = element; node; node = node.parentElement) chain.push(node);
    let colour = document.documentElement.dataset.theme === "dark" ? [0, 0, 0] : [255, 255, 255];
    for (const node of chain.reverse()) {
      const [r, g, b, a] = rgba(getComputedStyle(node).backgroundColor);
      colour = colour.map((value, i) => value * (1 - a) + [r, g, b][i] * a);
    }
    return colour;
  };
  const luminance = (colour) => {
    const [r, g, b] = colour.map((value) => {
      const v = value / 255;
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a, b) => {
    const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (high + 0.05) / (low + 0.05);
  };
  return [...document.querySelectorAll('[role="tab"]')].map((tab) => {
    const box = tab.getBoundingClientRect();
    const inside = (element) => {
      if (!element) return null;
      const b = element.getBoundingClientRect();
      return b.left >= box.left - 0.5 && b.right <= box.right + 0.5 && b.top >= box.top - 0.5 && b.bottom <= box.bottom + 0.5;
    };
    const title = tab.querySelector(".br-tab-title");
    const mark = tab.querySelector(".br-busy");
    const globe = tab.querySelector("svg");
    const close = tab.querySelector(".br-tab-close");
    const markBox = mark && mark.getBoundingClientRect();
    return {
      selected: tab.getAttribute("aria-selected") === "true",
      hovered: tab.hasAttribute("data-preview"),
      width: box.width,
      globeInside: inside(globe),
      globeWidth: globe && globe.getBoundingClientRect().width,
      closeInside: inside(close),
      closeWidth: close ? close.getBoundingClientRect().width : null,
      titleWidth: title.getBoundingClientRect().width,
      titleCut: title.scrollWidth > title.clientWidth,
      markInside: inside(mark),
      markAfterTitle: mark && markBox.left >= title.getBoundingClientRect().right - 0.5,
      markBeforeClose: mark && close && (close.getBoundingClientRect().width === 0 || markBox.right <= close.getBoundingClientRect().left + 0.5),
      markSize: markBox && [markBox.width, markBox.height],
      markContrast: mark && contrast(rgba(getComputedStyle(mark).backgroundColor), behind(tab)),
      scrolls: tab.parentElement.scrollWidth > tab.parentElement.clientWidth,
    };
  });
}`;

/** Run in the page: numbers, strings and booleans only. */
const measure = `(() => {
  ${tabInfoSource}
  const q = (selector) => document.querySelector(selector);
  const width = (element) => (element ? element.getBoundingClientRect().width : null);
  const toolbar = q(".br-toolbar");
  const row = q(".br-address");
  const forward = q(".br-forward");
  const more = q('.br-address > button[aria-label="More"]');
  const rowBox = row.getBoundingClientRect();
  const rowStyle = getComputedStyle(row);
  const last = [...row.children].at(-1);
  const plus = q(".br-newtab");
  const tabrow = q(".br-tabrow");
  const strip = q(".br-tabs");
  const plusBox = plus && plus.getBoundingClientRect();
  return {
    toolbarWidth: width(toolbar),
    rowContentWidth: rowBox.width - parseFloat(rowStyle.paddingLeft) - parseFloat(rowStyle.paddingRight),
    forwardDisplay: getComputedStyle(forward).display,
    forwardWidth: width(forward),
    fieldWidth: width(q(".br-field")),
    labels: [...row.children].map((child) => child.matches(".br-field") ? "field" : child.getAttribute("aria-label")),
    moreIsLast: last === more,
    moreInside: more.getBoundingClientRect().right <= rowBox.right - parseFloat(rowStyle.paddingRight) + 0.5,
    rowOverflows: row.scrollWidth > row.clientWidth,
    newTab: plus && {
      width: plusBox.width,
      insideRow: plusBox.left >= tabrow.getBoundingClientRect().left && plusBox.right <= tabrow.getBoundingClientRect().right,
      afterTabs: !strip || strip.getBoundingClientRect().right <= plusBox.left + 0.5,
    },
    tabs: [...document.querySelectorAll('[role="tab"]')].length,
    tabInfo: tabInfo(),
  };
})()`;

app.whenReady().then(async () => {
  const result = { electron: process.versions.electron, pages: {} };
  const problems = [];
  // A window that is never shown. Its page still lays out.
  const window = backgroundWindow({ width: 1000, height: 700 }, { onScreen: false });
  window.webContents.on("console-message", (event) => {
    if (event.level === "error" || event.level === 3) problems.push(event.message);
  });
  // The hidden window has no pointer. Ask Chromium to match the real :hover rule
  // on the marked tab rather than requiring the renderer to ship preview selectors.
  const client = window.webContents.debugger;
  try {
    for (const name of names) {
      await window.loadFile(path.join(dir, name + ".html"));
      if (name.startsWith("mark-hover-")) {
        client.attach("1.3");
        await client.sendCommand("DOM.enable");
        await client.sendCommand("CSS.enable");
        const { root } = await client.sendCommand("DOM.getDocument");
        const { nodeId } = await client.sendCommand("DOM.querySelector", {
          nodeId: root.nodeId,
          selector: '[role="tab"][data-preview]',
        });
        await client.sendCommand("CSS.forcePseudoState", {
          nodeId,
          forcedPseudoClasses: ["hover"],
        });
      }
      result.pages[name] = await window.webContents.executeJavaScript(measure);
      if (client.isAttached()) client.detach();
    }
  } catch (error) {
    result.error = String((error && error.stack) || error);
  }
  result.consoleErrors = problems;
  window.destroy();
  console.log("RESULT " + JSON.stringify(result));
  app.exit(result.error ? 1 : 0);
});
