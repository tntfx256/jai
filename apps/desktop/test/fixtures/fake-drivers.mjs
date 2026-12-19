// A fake agent driver and a manager over fake views that makes one per agent tab: what the manager's agent-tab tests stand on
// (browser-agent.test.mjs, browser-wiring.test.mjs). No Electron, no CDP: the driver records what the manager tells it, and runs `open` the
// way the real one does, through the port.
import { setup } from "./fake-views.mjs";

export const PAGE = "https://example.com/";
export const signal = () => new AbortController().signal;

/** Rejects when the signal fires, as the driver's waits do. */
export const stopped = (callSignal) =>
  new Promise((_resolve, reject) => {
    const stop = () => reject(callSignal.reason ?? new DOMException("stopped", "AbortError"));
    if (callSignal.aborted) stop();
    else callSignal.addEventListener("abort", stop, { once: true });
  });

const held = (driver, callSignal) =>
  Promise.race([stopped(callSignal), driver.hold ?? Promise.resolve()]);

/**
 * A driver stand-in: it records what the manager tells it (sizes, gone, notices) and runs `open` like the real one does, through the
 * port (`ready`, then `navigate`). A test can hold a call open with `hold` to have one in flight.
 */
export function fakeDrivers() {
  const drivers = [];
  const factory = (options) => {
    const { port } = options;
    const driver = {
      options,
      port,
      /** The sizes the manager told the driver the page is laid out at, in order. */
      sizes: [],
      gone: [],
      notices: [],
      navigated: [],
      /** What the person did to the tab from the pane (took it to another page, reloaded it). */
      person: [],
      disposed: false,
      opens: 0,
      hold: null,
      /** The names the page gave its elements, by ref: what `nameOf` answers. */
      names: {},
      nameOf: (n) => driver.names[n],
      forCall: (callSignal) => ({
        open: async ({ url }) => {
          driver.opens++;
          // As the real driver does: a call that is stopped stops waiting for the tab at once.
          await Promise.race([port.ready(), stopped(callSignal)]);
          if (driver.hold) await driver.hold;
          const result = await port.navigate(url);
          return {
            outcome: result.ok ? "opened" : `failed: ${result.reason}`,
            isError: !result.ok,
          };
        },
        // Each of these waits for `hold`, if a test set one, and ends at once when its call is stopped, as the real driver's do.
        read: async () => (await held(driver, callSignal), { outcome: "read" }),
        click: async () => (await held(driver, callSignal), { outcome: "click" }),
        type: async () => (await held(driver, callSignal), { outcome: "type" }),
        fill: async () => (await held(driver, callSignal), { outcome: "fill" }),
        upload: async () => (await held(driver, callSignal), { outcome: "upload" }),
        press: async () => (await held(driver, callSignal), { outcome: "press" }),
        back: async () => (await held(driver, callSignal), { outcome: "back", signal: callSignal }),
      }),
      async setViewport(size) {
        if (driver.disposed) throw new Error("tab closed; open again");
        driver.sizes.push(size);
      },
      dispose() {
        driver.disposed = true;
        for (const off of offs) off();
      },
    };
    const offs = [
      port.on("gone", (event) => driver.gone.push(event.reason)),
      port.on("notice", (notice) => driver.notices.push(notice)),
      port.on("navigated", (event) => driver.navigated.push(event)),
      port.on("person", (event) => driver.person.push(event)),
    ];
    drivers.push(driver);
    return driver;
  };
  return { drivers, factory };
}

/** A manager with a fake driver per agent tab, and the helpers the tests share. */
export function agentSetup(options = {}) {
  const { drivers, factory } = fakeDrivers();
  const working = new Set();
  const env = setup({
    createDriver: factory,
    chatWorking: (chatId) => working.has(chatId),
    ...options,
  });
  /** Opens a page in the chat's agent tab through the tool-side API. */
  const open = (chatId, url = PAGE, callSignal = signal()) =>
    env.manager.agent(chatId, callSignal).open({ url });
  return { ...env, drivers, working, open };
}
