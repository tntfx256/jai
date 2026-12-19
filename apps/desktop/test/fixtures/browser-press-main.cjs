// Runs under the real Electron, started by browser-press-electron.test.mjs. `press` with an element number scrolls the box around
// that element (a list, a panel) with the page's own scroll, through the real browser manager, the real CDP session and the real
// accessibility tree, on a page of the local test site (browser-site/inner-scroll.html: a box of rows, a lazy list in a box, an
// element outside any box, and a page that is taller than the window). It prints one RESULT line.
//
// Never takes the keyboard or shows a window: every window is a background window (electron-background.cjs) and the app is never
// activated. The scenario also counts the input events the driver sent: scrolling a box takes none.
const { app } = require("electron");
const path = require("node:path");
const { startSite } = require(path.join(process.env.JAI_FIXTURES, "browser-site-server.cjs"));
const background = require(path.join(process.env.JAI_FIXTURES, "electron-background.cjs"));
const createHarness = require(path.join(process.env.JAI_FIXTURES, "browser-driver-harness.cjs"));

background.background();

/** The number of the element with this role and a name that starts with `name`, in the text of a page. */
function ref(body, role, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?<!\\\\)\\[(\\d+) ${role} "${escaped}`).exec(body ?? "");
  if (!match) throw new Error(`no ${role} "${name}" in:\n${body}`);
  return Number(match[1]);
}

let current = "";
const T0 = Date.now();
app.whenReady().then(async () => {
  const result = { readyMs: Date.now() - T0 };
  const site = await startSite();
  try {
    const h = createHarness({
      electron: require("electron"),
      site,
      browser: require("./browser.cjs"),
      driver: require("./driver.cjs"),
      host: require("./host.cjs"),
      background,
    });
    const timed = async (promise) => {
      const started = Date.now();
      const value = await promise;
      return { ...value, ms: Date.now() - started };
    };
    const tab = h.fresh();
    /** What the page says, read by the fixture itself (not by the driver). */
    const pageValue = (expression) => tab.port.contents().executeJavaScript(expression);
    /** Where everything is scrolled, and which rows of the first box are in view. */
    const where = () =>
      pageValue(`(() => {
        // The part of the box that shows rows: inside its border.
        const rows = document.getElementById("rows");
        const frame = rows.getBoundingClientRect();
        const top = frame.top + rows.clientTop;
        const bottom = top + rows.clientHeight;
        const chat = document.getElementById("chat");
        const chatFrame = chat.getBoundingClientRect();
        const chatBox = { top: chatFrame.top + chat.clientTop, bottom: chatFrame.top + chat.clientTop + chat.clientHeight };
        const inView = [...document.querySelectorAll("#rows a")]
          .filter((a) => {
            const r = a.getBoundingClientRect();
            return r.bottom > top && r.top < bottom;
          })
          .map((a) => a.textContent);
        return {
          pageY: scrollY,
          rowsTop: document.getElementById("rows").scrollTop,
          lazyTop: document.getElementById("lazy").scrollTop,
          chatTop: chat.scrollTop,
          chatInView: [...document.querySelectorAll("#chat a")]
            .filter((a) => {
              const r = a.getBoundingClientRect();
              return r.bottom > chatBox.top && r.top < chatBox.bottom;
            })
            .map((a) => a.textContent),
          lazyItems: document.querySelectorAll("#items li").length,
          inView,
        };
      })()`);

    current = "inner-scroll.html";
    const page = await tab.call().open({ url: `${site.origin}/inner-scroll.html` });
    const row = (k) => ref(page.body, "link", `open ${k}`);
    const lazyRow = (k) => ref(page.body, "link", `load ${k}`);
    const outside = ref(page.body, "link", "Outside link");
    result.open = {
      status: page.status,
      outside,
      row3: row(3),
      lazy1: lazyRow(1),
      chat3: ref(page.body, "link", "read 3"),
    };
    result.start = await where();

    const press = async (key, n) => {
      const pressed = await timed(tab.call().press({ key, n }));
      return {
        key,
        n,
        outcome: pressed.outcome,
        isError: pressed.isError,
        status: pressed.status,
        body: pressed.body,
        ms: pressed.ms,
        at: await where(),
      };
    };

    // From here to the end of the scenarios, no input event is sent: nothing here is a key, a click or a wheel.
    const mark = h.commands.length;

    // 1. A box of rows: PageDown with the number of a row in it scrolls the box, a page of it, and the page not at all.
    result.first = await press("PageDown", row(3));
    result.downs = [];
    for (let i = 0; i < 12; i++) {
      const next = await press("PageDown", row(3));
      result.downs.push(next);
      if (/at the end/.test(next.outcome)) break;
    }
    result.stuck = await press("PageDown", row(3));
    result.up = await press("PageUp", row(3));
    result.end = await press("End", row(3));
    result.home = await press("Home", row(3));
    result.homeAgain = await press("Home", row(3));

    // 2. A lazy list in a box: reaching its end brings one batch, and the box (not the page) is what moved.
    result.lazyFirst = await press("PageDown", lazyRow(1));
    result.lazyDowns = [];
    for (let i = 0; i < 12; i++) {
      const next = await press("PageDown", lazyRow(1));
      result.lazyDowns.push(next);
      if (/at the end/.test(next.outcome)) break;
    }

    // 3. A chat history: a column-reverse box that starts at its bottom and overflows upward (its scroll offsets are 0 at the bottom
    // and negative above). Up goes to its true top and says so only there; down comes back; Home is its top and End its bottom.
    const message = result.open.chat3;
    result.chatUps = [];
    for (let i = 0; i < 8; i++) {
      const next = await press("PageUp", message);
      result.chatUps.push(next);
      if (/at the top/.test(next.outcome)) break;
    }
    result.chatDowns = [];
    for (let i = 0; i < 8; i++) {
      const next = await press("PageDown", message);
      result.chatDowns.push(next);
      if (/at the end/.test(next.outcome)) break;
    }
    result.chatHome = await press("Home", message);
    result.chatEnd = await press("End", message);

    // 4. An element no box holds: nothing scrolls there, and nothing moved.
    result.nothing = await press("PageDown", outside);
    result.nothingHome = await press("Home", outside);

    result.inputInScenarios = h.commands
      .slice(mark)
      .filter((c) => c.method.startsWith("Input.")).length;
    result.scrolled = h.commands
      .slice(mark)
      .filter((c) => c.method === "Runtime.callFunctionOn").length;

    // 5. Without n the press is the page's: the page scrolls (as before), and then the boxes are where they were left.
    const pageDown = await timed(tab.call().press({ key: "PageDown" }));
    result.pageWide = { outcome: pageDown.outcome, at: await where() };
    result.inputAfterPageWide = h.commands
      .slice(mark)
      .filter((c) => c.method.startsWith("Input.")).length;

    tab.release();
    result.commandsTotal = h.commands.length;
    result.runtimeEnable = h.commands.some((c) => c.method === "Runtime.enable");
    result.scenariosMs = Date.now() - T0 - result.readyMs;
  } catch (error) {
    result.error = `while on ${current}: ` + String((error && error.stack) || error);
  }
  site.close();
  console.log("RESULT " + JSON.stringify(result));
  app.exit(0);
});
