// Runs under the real Electron, started by browser-person-electron.test.mjs. What the real manager tells the agent's driver of the
// person's use of its page (`person` on the port): never anything for the agent's own clicks and keys, however many it sends, with the
// page in the holder window or shown in the pane (scaled), on the page's own elements and in a frame from another site (each in a
// process of its own) on the cross-site page of the local test site. The control is the other half: input that the manager's debugger
// did not send (sent through the page's debugger directly, which is all a person's input is to the manager: an event it did not
// send itself) IS the person's use, except moving, scrolling, letting go and a modifier alone; the app's own shortcut (⌘K) is forwarded
// and is not. Keys count in both halves: they carry the key codes the driver's carry. It prints one RESULT line.
//
// Never takes the keyboard or shows a window: every window is a background window (electron-background.cjs), the app is never
// activated, and a view "shown in the pane" is moved into a window that is on screen but transparent and never in front. The pages hold
// no select list, file input, date or colour input, and nothing that prints.
const { app } = require("electron");
const path = require("node:path");
const { startSite } = require(path.join(process.env.JAI_FIXTURES, "browser-site-server.cjs"));
const background = require(path.join(process.env.JAI_FIXTURES, "electron-background.cjs"));
const createHarness = require(path.join(process.env.JAI_FIXTURES, "browser-driver-harness.cjs"));

background.background();

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// What a key event needs for the page to report it to the app (`before-input-event`; measured, Electron 45.5, a view in a window): the
// key codes, which the driver sends with every key (an event with a native code of 0 is not reported), and no `text`: a `keyDown` that
// has text is not reported (only its `keyUp` is), a `rawKeyDown` is. So the driver's Escape, Tab, arrows and page keys are reported,
// and its Enter (a `keyDown` with text) is reported when it is let go only.
const code = (virtual) => ({ windowsVirtualKeyCode: virtual, nativeVirtualKeyCode: virtual });
const A = code(65);
const K = code(75);
const SHIFT = code(16);
const PANE = { x: 40, y: 40, width: 420, height: 263 };

/** The number of the element with this role and a name that starts with `name`, in the text of a page (after the frame's marker). */
function ref(body, role, name, frame) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  let text = body ?? "";
  if (frame) {
    const at = text.indexOf(`(iframe "${frame}"`);
    if (at < 0) throw new Error(`no frame "${frame}" in:\n${body}`);
    text = text.slice(at);
  }
  const match = new RegExp(`(?<!\\\\)\\[(\\d+) ${role} "${escaped}`).exec(text);
  if (!match)
    throw new Error(`no ${role} "${name}"${frame ? ` in frame ${frame}` : ""} in:\n${body}`);
  return Number(match[1]);
}

app.whenReady().then(async () => {
  const result = {};
  const site = await startSite();
  try {
    const forwarded = [];
    const h = createHarness({
      electron: require("electron"),
      site,
      browser: require("./browser.cjs"),
      driver: require("./driver.cjs"),
      host: require("./host.cjs"),
      background,
      managerOptions: { forwardKey: (key) => forwarded.push(key) },
    });
    const tab = h.fresh();
    const events = [];
    h.manager.agentPort(tab.chat).on("person", (event) => events.push(event));
    const opened = await tab.call().open({ url: `${site.origin}/oopif.html` });
    await wait(900);
    const read = await tab.call().read({});
    const body = read.body ?? opened.body;
    const numbers = {
      button: ref(body, "button", "Parent button"),
      field: ref(body, "textbox", "Parent field"),
      child: ref(body, "button", "Child button", "Pay"),
      childField: ref(body, "textbox", "Child input", "Pay"),
    };
    const contents = () => tab.port.contents();
    // Which raw event of the page was told as the person's, with the agent's commands just before it (to read a false alarm from).
    const culprits = [];
    let seenEvents = 0;
    for (const name of ["before-mouse-event", "before-input-event"])
      contents().on(name, (_event, raw) => {
        if (events.length > seenEvents)
          culprits.push({
            name,
            raw: {
              type: raw.type,
              x: raw.x,
              y: raw.y,
              button: raw.button,
              key: raw.key,
              modifiers: raw.modifiers,
            },
            sent: h.commands
              .filter((c) => c.method.startsWith("Input.dispatch"))
              .slice(-4)
              .map((c) => [c.method, c.params, c.sessionId ?? null]),
          });
        seenEvents = events.length;
      });
    const inputs = () =>
      h.commands.filter(
        (c) => c.method === "Input.dispatchMouseEvent" || c.method === "Input.dispatchKeyEvent",
      ).length;

    /** The agent works until it has sent at least `least` clicks and keys: its own page's elements, and one in a frame of another site. */
    const work = async (least) => {
      const start = inputs();
      const problems = [];
      let calls = 0;
      while (inputs() - start < least) {
        for (const action of [
          (api) => api.click({ n: numbers.button }),
          (api) => api.click({ n: numbers.child }),
          (api) => api.press({ key: "Escape" }),
          (api) => api.press({ key: "PageDown" }),
          (api) => api.type({ n: numbers.field, text: "text " + calls, submit: true }),
          (api) => api.type({ n: numbers.childField, text: "frame " + calls }),
          (api) => api.press({ key: "ArrowLeft" }),
        ]) {
          const outcome = await action(tab.call());
          calls++;
          // A call the driver held back or refused for something that the person did would show here: nothing did.
          if (/not done|the user/.test(String(outcome.outcome))) problems.push(outcome.outcome);
        }
      }
      return { inputs: inputs() - start, calls, problems };
    };

    // 1. In the holder window (scale 1), then shown in the pane (the page scaled into it): the agent's own input is never the person's.
    const before = events.length;
    result.holder = { ...(await work(200)), events: events.slice(before) };
    await h.moveIntoPane(tab, PANE);
    const shown = events.length;
    result.pane = { ...(await work(200)), events: events.slice(shown) };
    await h.moveOutOfPane();

    // 2. The control: input the manager did not send. Through the debugger of the page itself, as the person's would be to the manager.
    const send = (method, params) => contents().debugger.sendCommand(method, params);
    const count = async (what) => {
      const was = events.length;
      await what();
      await wait(80);
      const observed = events.slice(was);
      return {
        input: observed.filter(({ kind }) => kind === "input").length,
        used: observed.filter(({ kind }) => kind === "used").length,
      };
    };
    const box = await contents()
      .executeJavaScript(
        `JSON.stringify(["pb", "cross"].map((id) => { const r = document.getElementById(id).getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; }))`,
      )
      .then(JSON.parse);
    const [own, frame] = box;
    result.control = {
      // Moving, scrolling, letting go: not working in the page.
      quiet: await count(async () => {
        await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: own[0], y: own[1] });
        await send("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x: own[0],
          y: own[1],
          deltaX: 0,
          deltaY: 40,
        });
        await send("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", ...A });
        // A modifier alone is not working in the page either.
        await send("Input.dispatchKeyEvent", {
          type: "rawKeyDown",
          key: "Shift",
          code: "ShiftLeft",
          modifiers: 8,
          ...SHIFT,
        });
        await send("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: own[0],
          y: own[1],
          button: "left",
          clickCount: 1,
        });
      }),
      // A key of theirs, and a press of theirs, on the page's own element.
      key: await count(() =>
        send("Input.dispatchKeyEvent", {
          type: "rawKeyDown",
          key: "a",
          code: "KeyA",
          ...A,
        }),
      ),
      press: await count(() =>
        send("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x: own[0],
          y: own[1],
          button: "left",
          clickCount: 1,
        }),
      ),
      // The app's own shortcut (⌘K) is forwarded and is not the person using the page.
      shortcut: await count(() =>
        send("Input.dispatchKeyEvent", {
          type: "rawKeyDown",
          key: "k",
          code: "KeyK",
          modifiers: 4,
          ...K,
        }),
      ),
      forwarded,
      // A press inside the frame of another site: whether the page's mouse events see it (they are the main frame's).
      frame: await count(() =>
        send("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x: frame[0],
          y: frame[1],
          button: "left",
          clickCount: 1,
        }),
      ),
    };
    result.culprits = culprits.slice(0, 6);
    result.nativeDialogs = h.nativeDialogs.length;
    result.eventsTotal = events;
    tab.release();
  } catch (error) {
    result.error = String((error && error.stack) || error);
  }
  site.close();
  console.log("RESULT " + JSON.stringify(result));
  app.exit(result.error ? 1 : 0);
});
