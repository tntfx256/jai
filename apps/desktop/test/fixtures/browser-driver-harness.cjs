// Shared by the Electron fixtures that drive real pages through the agent driver: the real browser manager (src/browser.ts) and the real
// view host (src/browser-host.ts) over real windows, and the real port the manager implements. Nothing here stands in for production
// code: a tab is made, driven, shown in a pane, hidden, closed and released through the manager, exactly as main.ts does. A fixture
// main loads the bundled modules and passes them in (they live next to the main, not here):
//   const harness = require(path.join(process.env.JAI_FIXTURES, "browser-driver-harness.cjs"));
//   const h = harness({ electron: require("electron"), browser, driver, host, background });
// It never shows a window, focuses one or activates the app: the holder is a background window, and the pane is a window that is on
// screen but transparent, never in front (electron-background.cjs).
const { ownedTabs } = require("./owned-tabs.cjs");
const path = require("node:path");

module.exports = function createHarness({
  electron,
  browser,
  driver,
  host,
  background,
  // The window the pane is in, when a fixture has its own (the app's window, with the real preload on a page of its own).
  window: given,
  // Added to what the manager is made with; its `emit` is called after the harness has recorded the event.
  managerOptions = {},
}) {
  const { session } = electron;
  const { createBrowserManager } = browser;
  const { createBrowserDriver } = driver;
  const { createViewHost } = host;

  // The window the person works in: on screen, fully transparent, never in front. Made when something first needs it.
  let paneWindow = null;
  const pane = () => {
    if (given) return given();
    paneWindow ??= background.backgroundWindow(
      { width: 1100, height: 760, frame: false, webPreferences: { sandbox: true } },
      { onScreen: true },
    );
    return paneWindow;
  };
  // The holder is the one the app makes (a window that is never shown and cannot take focus): nothing here replaces it. A person's page
  // dialog goes to the manager as main.ts has it: the host is made before the manager, so the manager is found when a dialog arrives.
  // Every answer the manager gives a person's page (through the host's once-wrapper, which refuses a late one): recorded as it is asked
  // for, so a fixture can say that a page was answered once, or that no answer was given at all (a page that went away).
  const pageReplies = [];
  const viewHost = createViewHost({
    electron,
    window: pane,
    onPageDialog: ({ contents, dialog, answer }) =>
      manager.pageDialog(contents, dialog, (success, text) => {
        pageReplies.push({ type: dialog.type, message: dialog.message, success, text });
        answer(success, text);
      }),
  });

  /** Every command the driver's sessions send, in order (the parameters of input, emulation, auto-attach, the file chooser's interception and the files put in an input only; whether a detach was accepted or why not). */
  const commands = [];
  const traffic = [];
  const events = [];
  /**
   * Every JavaScript dialog (alert, confirm) of a view made for an agent's call (in the holder) that reached the private `-run-dialog`
   * event. A message box (`dialog.showMessageBox`: a native window in front of the person) is never wanted for any view.
   *
   * Every view has JAI's own listener on that event instead of Electron's (browser-host.ts `createView`). The harness does not replace it:
   * it asserts that the view has exactly one listener, that it carries the host's marker
   * (`PAGE_DIALOG_MARK`), that the view keeps the dialogs preference off and that the host is not in its `quiet-only` fallback, and
   * then only listens. `pageDialogs` is what reached it in a view made for the window (owner, type, message, the frame's origin, and the shape of the arguments).
   * The manager's rules answer (quietly, or through the pane's `answerDialog`), so a fixture's `dialog.showMessageBox` stand-in must
   * stay at 0 calls.
   *
   * `hooks` says what the harness found: `kept` views made in the holder and `jai` views made for the window, with JAI's listener, `unknown`
   * views where the event had anything else (a count other than 1, no marker on the listener, the quiet-only fallback): a fixture must then
   * not play a dialog.
   */
  const nativeDialogs = [];
  const pageDialogs = [];
  const hooks = { kept: 0, jai: 0, unknown: 0 };
  /** Every setVisible a view was sent, by the kind of view: an agent's view must never be sent one. */
  const visibleCalls = { agent: [], user: [] };
  /** The options a fixture gave `fresh()`, by chat, for the driver the manager makes for it. */
  const driverOptions = new Map();
  let chats = 0;
  const { emit: forward, ...managed } = managerOptions;
  const by = ownedTabs(managerOptions.rootChatId);
  const real = createBrowserManager({
    partition: "persist:jai-browser",
    getSession: (name) => session.fromPartition(name),
    createView: (partition, home, size, adopt) => {
      const owner = home === "holder" ? "agent" : "user";
      // `adopt`: a pop-up's contents, which Electron made (browser.ts `openPopup`).
      const view = viewHost.createView(partition, home, size, adopt);
      const setVisible = view.setVisible.bind(view);
      view.setVisible = (visible) => {
        visibleCalls[owner].push(visible);
        setVisible(visible);
      };
      const dialogs = view.webContents;
      const listeners = dialogs.listeners("-run-dialog");
      const quiet = dialogs.getLastWebPreferences().disableDialogs === true;
      if (
        listeners.length !== 1 ||
        quiet ||
        listeners[0][host.PAGE_DIALOG_MARK] !== true ||
        viewHost.dialogMode() !== "jai"
      )
        hooks.unknown++;
      else if (owner === "agent") {
        dialogs.on("-run-dialog", (info) =>
          nativeDialogs.push({
            owner,
            type: info.dialogType,
            message: info.messageText,
            suppressed: true,
          }),
        );
        hooks.kept++;
      } else {
        // Only listens, and never touches `callback`: JAI's listener is the one that answers.
        dialogs.on("-run-dialog", (info, callback) => {
          const seen = { owner, callback: typeof callback };
          try {
            seen.type = info.dialogType;
            seen.message = info.messageText;
            seen.origin = info.frame.origin;
            seen.keys = Object.keys(info).sort();
          } catch (error) {
            seen.error = String(error?.message ?? error);
          }
          pageDialogs.push(seen);
        });
        hooks.jai++;
      }
      // Records what the debugger is sent, at the contents: what the manager's port passes on is what is recorded.
      const real = view.webContents.debugger;
      const send = real.sendCommand.bind(real);
      // What the driver's wait counts as the page being busy, with the time it was heard.
      real.on("message", (_event, method, params, sessionId) => {
        if (/^(?:Network\.(?:requestWillBeSent|loading)|Page\.frameSt)/.test(method))
          traffic.push({
            at: Date.now(),
            method,
            id: params.requestId,
            type: params.type,
            sessionId: sessionId ?? "",
          });
      });
      real.sendCommand = (method, params, sessionId) => {
        const entry = {
          method,
          sessionId,
          at: Date.now(),
          ...(method.startsWith("Input.") ||
          method.startsWith("Emulation.") ||
          method === "Target.setAutoAttach" ||
          method === "Page.setInterceptFileChooserDialog" ||
          method === "DOM.setFileInputFiles"
            ? { params }
            : {}),
        };
        commands.push(entry);
        const sent = send(method, params, ...(sessionId === undefined ? [] : [sessionId]));
        // Whether a detach was accepted, not only sent (a worker of a frame of another site is the frame's, not the page's).
        if (method === "Target.detachFromTarget")
          sent.then(
            () => (entry.accepted = true),
            (error) => (entry.rejected = String(error.message)),
          );
        return sent;
      };
      return view;
    },
    placeView: viewHost.placeView,
    removeView: viewHost.removeView,
    pointingShield: viewHost.pointingShield,
    zoomFactor: () => 1,
    emit: (event) => {
      const said = by.event(event);
      if (said) events.push(said);
      forward?.(event);
    },
    background: () => "#ffffff",
    createDriver: (options, chatId) =>
      createBrowserDriver({ ...options, ...driverOptions.get(chatId) }),
    ...managed,
  });
  // By owner (owned-tabs.cjs): the tab the chat's agent opened, and the one the person did. `manager.real` is the manager by ids.
  const manager = by.owned(real);
  // As main.ts has it: the certificate goes with it, for Continue to the site.
  electron.app.on(
    "certificate-error",
    (event, contents, url, _e, certificate, callback, isMainFrame) =>
      manager.answerCertificateError(event, contents, url, isMainFrame, callback, certificate),
  );

  /** Every scenario gets its own tab (chat id) so one cannot leave anything behind for the next. */
  const fresh = (options = {}) => {
    const chat = "chat-" + ++chats;
    driverOptions.set(chat, options);
    const tab = {
      chat,
      /** The tool-side API of this tab, as the engine's tool calls it. */
      // The send gate a chat has once the user said Send (the engine's, src/index.ts sendGate): every send goes on. A scenario of the
      // gate itself passes its own.
      call: (
        signal = new AbortController().signal,
        sendGate = () => ({ allowed: true, approvalId: "fixture" }),
        validateSendApproval = ({ approvalId }) => approvalId === "fixture",
      ) => manager.agent(chat, signal, sendGate, validateSendApproval),
      /** The way a call ends a tab: what the engine's removal of the chat does through the manager. */
      release: () => manager.releaseChats([chat]),
      port: {
        contents: () => manager.viewOf(chat, "agent").webContents,
        view: () => manager.viewOf(chat, "agent"),
        ready: () => manager.agentPort(chat).ready(),
        debugger: () => manager.agentPort(chat).debugger(),
        navigate: (url) => manager.agentPort(chat).navigate(url),
      },
    };
    return tab;
  };

  /** Resolves when `ready()` of the predicate holds, or after `ms`. */
  const until = async (predicate, ms = 3000) => {
    const end = Date.now() + ms;
    while (!predicate() && Date.now() < end)
      await new Promise((resolve) => setTimeout(resolve, 10));
    return predicate();
  };

  /**
   * The tab shown in the pane at `rect`, as the pane's viewport message does it: the manager moves the view into the pane window and
   * tells the driver the pane's size. Resolves once the override of that size reached the page.
   */
  async function moveIntoPane(tab, rect) {
    const before = commands.length;
    manager.setViewport({
      chatId: tab.chat,
      owner: "agent",
      rect,
      radius: 0,
      visible: true,
      still: false,
    });
    await until(() =>
      commands
        .slice(before)
        .some(
          (c) =>
            c.method === "Emulation.setDeviceMetricsOverride" &&
            c.params.width === Math.round(rect.width) &&
            c.params.height === Math.round(rect.height),
        ),
    );
  }
  /** The pane is closed (or shows another chat): the view goes back to the holder, at the size it had; nothing is laid out again. */
  async function moveOutOfPane() {
    manager.setViewport({ chatId: null, rect: null, visible: false, still: false });
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  return {
    manager,
    commands,
    traffic,
    events,
    nativeDialogs,
    pageDialogs,
    pageReplies,
    hooks,
    visibleCalls,
    fresh,
    until,
    moveIntoPane,
    moveOutOfPane,
    pane,
    viewHost,
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    path,
  };
};
