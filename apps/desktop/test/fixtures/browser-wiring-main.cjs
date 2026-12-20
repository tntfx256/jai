// Runs under the real Electron, started by browser-wiring-electron.test.mjs. What the Browser pane and the main process say to each other
// through the app's own channels: the REAL preload (src/preload.cts) in a window that loads a file: page, the real IPC handlers registered
// on the real ipcMain by the same call main.ts makes, the real manager and view host, the real driver, and a tab of the local test site
// driven through the engine's capability (engineBrowserOptions). The pane's side is a script in that window, calling window.jai.browser.
// It prints one RESULT line.
//
// JAI_ONLY=dialogs runs the other half: a PERSON's tab, whose page raises alert() and confirm(), through the same channels (the pane's
// script answers through window.jai.browser.answerDialog; see `dialogScenarios`). The window of that run is never shown at all.
//
// Never takes the keyboard or shows a window: every window is a background window (electron-background.cjs), the app is never activated.
// Not covered here, because nothing here may take focus: the keyboard handed back to the app's composer (`keyboard.give` is a stand-in that
// would throw if it were asked to).
const { app, ipcMain, dialog } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const { startSite } = require(path.join(process.env.JAI_FIXTURES, "browser-site-server.cjs"));
const background = require(path.join(process.env.JAI_FIXTURES, "electron-background.cjs"));
const createHarness = require(path.join(process.env.JAI_FIXTURES, "browser-driver-harness.cjs"));

background.background();

// The send gate a chat has once the user said Send (the engine's, src/index.ts sendGate): the form's Send is clicked.
const ALLOW_SENDS = () => ({ allowed: true, approvalId: "fixture" });
const VALIDATE_SENDS = ({ approvalId }) => approvalId === "fixture";
const browser = require("./browser.cjs");
const host = require("./host.cjs");
const ipcModule = require("./ipc.cjs");

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const RECT = { x: 40, y: 40, width: 420, height: 263 };
const CHAT = "agent-1";
const ROOT = "chat-1";

/**
 * A person's page raises alert() and confirm() in the person's own tab (JAI_ONLY=dialogs), through the channels the app has: the page's
 * dialog reaches JAI's listener in the view host, the manager decides, and the pane (a script in the app's window, through the real
 * preload) hears `dialog` and `dialog-closed` events and answers through `window.jai.browser.answerDialog`. The pane's viewport message
 * is what says whether the person is looking at the tab; the window is minimized by saying so (`windowIs`, the manager's `windowShown`
 * stand-in, and the host's own `watchWindow` listener on events emitted by hand): no window is ever minimized, shown or hidden.
 * `dialog.showMessageBox`, `showMessageBoxSync` and `showErrorBox` are counted all along, and none may be asked for.
 *
 * Each scene starts from its own page and viewport, so JAI_SCENES=ending,frames runs only those (for working on one; the test wants all).
 * A scene that throws is recorded in `errors` and the next one runs. Every value reported is plain data for the test to compare.
 */
async function dialogScenarios({ main, h, manager, host, site, run, windowIs, gives, pageGives }) {
  const out = {};
  const PERSON = "person-1";
  const LINK = "person-link";
  const NEVER = "person-never";
  const RECT = { x: 40, y: 40, width: 420, height: 263 };
  const scenes = process.env.JAI_SCENES ? process.env.JAI_SCENES.split(",") : null;
  const scene = async (name, body) => {
    if (scenes && !scenes.includes(name)) return;
    try {
      await body();
    } catch (error) {
      (out.errors ??= []).push(`${name}: ${String(error?.stack ?? error)}`);
    }
  };

  // What Electron's own dialog path would call to show a native window: counted and answered here, so a failure cannot show one.
  const real = {
    showMessageBox: dialog.showMessageBox,
    showMessageBoxSync: dialog.showMessageBoxSync,
    showErrorBox: dialog.showErrorBox,
  };
  const boxes = { showMessageBox: 0, showMessageBoxSync: 0, showErrorBox: 0 };
  dialog.showMessageBox = async () => (
    boxes.showMessageBox++,
    { response: 0, checkboxChecked: false }
  );
  dialog.showMessageBoxSync = () => (boxes.showMessageBoxSync++, 0);
  dialog.showErrorBox = () => void boxes.showErrorBox++;
  out.stubbed =
    dialog.showMessageBox !== real.showMessageBox &&
    dialog.showMessageBoxSync !== real.showMessageBoxSync &&
    dialog.showErrorBox !== real.showErrorBox;
  const unwatch = host.watchWindow(main, () => manager.windowChanged());
  const givesBefore = gives();

  // The pane's side, in the app's window: the viewport it last sent, a policy for what to do with a dialog it hears, and what it did.
  await run(`
    window.__vp = null;
    // The pane's tab of each chat, as \`go\` and the events say it.
    window.__ids = {};
    window.__go = async (chat, text) => {
      const result = await window.jai.browser.go(chat, text, window.__ids[chat] ?? null);
      if (result.tabId) window.__ids[chat] = result.tabId;
      return result;
    };
    window.__open = async (chat, url) => {
      const result = await window.jai.browser.open(chat, url);
      if (result.tabId) window.__ids[chat] = result.tabId;
      return result;
    };
    window.jai.browser.onEvent((e) => {
      if (e.type === "closed" && window.__ids[e.chatId] === e.tabId) delete window.__ids[e.chatId];
    });
    window.__answers = [];
    window.__quiets = [];
    window.__policy = { answer: false, after: 0, accept: true, stopMore: false, cover: true, quiet: false };
    window.__chat = ${JSON.stringify(PERSON)};
    window.__send = async (patch) => {
      window.__vp = { chatId: window.__chat, rect: ${JSON.stringify(RECT)}, radius: 0, background: "#ffffff", docked: true, visible: true, still: false, cover: "none", ...window.__vp, ...patch };
      window.jai.browser.viewport({ ...window.__vp, tabId: (window.__vp.chatId && window.__ids[window.__vp.chatId]) || null });
      // Sent, then asked over the same channel in order: once this returns, the main process has read the viewport.
      await window.jai.browser.tabs();
    };
    window.jai.browser.onEvent((e) => {
      if (e.type !== "dialog") return;
      const policy = window.__policy;
      // As BrowserHost does for a card that reaches the front under an app modal: no card is drawn, and the pane's own quiet answer goes
      // through its own call (never the person's answerDialog).
      if (policy.quiet) {
        setTimeout(async () => {
          const taken = await window.jai.browser.answerDialogQuietly(e.chatId, e.tabId, e.dialog.id);
          window.__quiets.push({ id: e.dialog.id, taken });
        }, policy.after);
        return;
      }
      // As BrowserHost does while its card is up: the page is a still and the card is what covers it.
      if (policy.cover) window.__send({ still: true, cover: "page-dialog" });
      if (!policy.answer) return;
      setTimeout(async () => {
        const sentAt = Date.now();
        const taken = await window.jai.browser.answerDialog(e.chatId, e.tabId, e.dialog.id, policy.accept, policy.stopMore);
        window.__answers.push({ id: e.dialog.id, sentAt, taken });
      }, policy.after);
    });
    0`);
  const pane = {
    /** The person looks at this chat's tab (or what the patch says instead). */
    look: (patch = {}) =>
      run(
        `window.__send(${JSON.stringify({ visible: true, chatId: PERSON, rect: RECT, still: false, cover: "none", ...patch })})`,
      ),
    send: (patch) => run(`window.__send(${JSON.stringify(patch)})`),
    close: () =>
      run(
        `window.__send({ visible: false, rect: null, chatId: null, still: false, cover: "none" })`,
      ),
    /** What the script does with the next dialogs it hears: answer (after `after` ms, with `accept` and `stopMore`) or hold. */
    policy: (policy) =>
      run(
        `window.__policy = { answer: false, after: 0, accept: true, stopMore: false, cover: true, quiet: false, ...${JSON.stringify(policy)} }; 0`,
      ),
    /** The person's answer, from the pane, to a dialog it heard. */
    answer: (chatId, id, accept, stopMore = false) =>
      run(
        `(async () => { const sentAt = Date.now(); const taken = await window.jai.browser.answerDialog(${JSON.stringify(chatId)}, window.__ids[${JSON.stringify(chatId)}] ?? "t999999999", ${JSON.stringify(id)}, ${accept}, ${stopMore}); return { sentAt, taken }; })()`,
      ),
  };
  /** What the pane has heard of dialogs, in order, as plain values. */
  const heard = () =>
    run(
      `window.__events.filter((e) => e.type === "dialog" || e.type === "dialog-closed").map((e) => e.type === "dialog" ? { type: "dialog", chatId: e.chatId, id: e.dialog.id, kind: e.dialog.type, message: e.dialog.message, repeat: e.dialog.repeat, source: e.dialog.source } : { type: "dialog-closed", chatId: e.chatId, id: e.id })`,
    );
  const asked = async () => (await heard()).filter((e) => e.type === "dialog");
  const poll = async (check, ms) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await check()) return true;
      await wait(15);
    }
    return false;
  };
  /** The pane has heard `count` dialogs in all. */
  const untilAsked = async (count, ms = 4000) =>
    poll(async () => (await asked()).length >= count, ms);
  const untilClosed = async (id, ms = 4000) =>
    poll(async () => (await heard()).some((e) => e.type === "dialog-closed" && e.id === id), ms);
  /** Nothing is sent to the pane for a quiet answer; IPC is asynchronous, so look a moment after the page was answered. */
  const settle = () => wait(300);

  const contents = (chat = PERSON) => manager.viewOf(chat, "user").webContents;
  const inPage = (code, chat = PERSON) => contents(chat).executeJavaScript(code);
  /** The tab shows `url` and has stopped loading. */
  const loaded = (url, chat = PERSON, ms = 6000) =>
    h.until(() => {
      const state = manager.state(chat, "user");
      return state?.page === "page" && !state.loading && (!url || state.url === url);
    }, ms);
  /** Sends the tab to a page of the site, each time as a new address (a new page, and so a new count of its dialogs). */
  let visits = 0;
  const go = async (path, chat = PERSON) => {
    const url = `${site.origin}/${path}?visit=${++visits}`;
    await run(`window.__go(${JSON.stringify(chat)}, ${JSON.stringify(url)})`);
    return loaded(url, chat);
  };
  /** Runs `code` (which sets `value`) in the page and says how long it took, in the page's own clock. */
  const timed = (code) =>
    inPage(
      `(() => { const t0 = performance.now(); ${code}; return { value, ms: performance.now() - t0 }; })()`,
    );
  const framesOf = () => contents().mainFrame.framesInSubtree.filter((frame) => frame.parent);
  /** A scene's start: the tab (the person's, or `chat`'s own) on `path`, the pane showing it, and a script that does what `policy` says. */
  const begin = async (path, policy, chat = PERSON) => {
    await run(`window.__chat = ${JSON.stringify(chat)}; 0`);
    await pane.policy(policy);
    await go(path, chat);
    await pane.look({ chatId: chat });
  };
  const dialogs = (events) => events.filter((e) => e.type === "dialog");

  // 0. The person's tab, and what the harness found on its view: JAI's listener, nothing else.
  await scene("setup", async () => {
    out.go = await go("blank.html");
    const prefs = contents().getLastWebPreferences();
    out.setup = {
      hooks: { ...h.hooks },
      mode: h.viewHost.dialogMode(),
      first: contents().listeners("-run-dialog")[0][host.PAGE_DIALOG_MARK] === true,
      disableDialogs: prefs.disableDialogs,
      safeDialogs: prefs.safeDialogs,
    };
    await pane.look();
    out.setup.shown = manager.shown() ? { chatId: manager.shown().chatId } : null;
  });

  // 1. Shown: the pane hears the dialog with the site's origin, answers true after 500 ms, and the page's confirm returns true no sooner.
  await scene("shown", async () => {
    await begin("blank.html", { answer: true, after: 500, accept: true });
    const page = await timed(
      `const value = confirm("Remove the 08:30 sailing?"); window.__doneAt = Date.now()`,
    );
    page.doneAt = await inPage("window.__doneAt");
    await settle();
    out.shown = { page, answers: await run("window.__answers"), heard: await heard() };
    // Cancel is false, and the page waits for that answer as well.
    await pane.policy({ answer: true, after: 80, accept: false });
    out.cancel = await timed(`const value = confirm("Cancel it?")`);
    // An alert is held until the pane answers, and OK is its only answer, whatever the pane says.
    await pane.policy({ answer: true, after: 300, accept: false });
    out.alert = await timed(`alert("Saved."); const value = "returned"`);
    await settle();
  });

  // 2. Hidden: the pane is closed, then shows another chat: confirm is false and alert returns, each at once, and the pane hears nothing.
  await scene("hidden", async () => {
    await begin("blank.html", { answer: true, after: 0, accept: true, cover: false });
    const from = (await heard()).length;
    await pane.close();
    out.hiddenClosed = {
      confirm: await timed(`const value = confirm("hidden?")`),
      alert: await timed(`alert("hidden alert"); const value = "returned"`),
    };
    await pane.look({ chatId: "another-chat" });
    out.hiddenElsewhere = {
      confirm: await timed(`const value = confirm("elsewhere?")`),
      alert: await timed(`alert("elsewhere alert"); const value = "returned"`),
    };
    await settle();
    out.hiddenHeard = (await heard()).length - from;
  });

  // 3. Back to back: alert("a"); confirm("b?"). The card is the cover while the second arrives: it is shown, with the checkbox. The pane
  // ticks "Don't allow more dialogs" on the second, so a third confirm from the same page is answered quietly.
  await scene("back-to-back", async () => {
    await begin("blank.html", { answer: true, after: 120, accept: true, stopMore: true });
    const from = (await heard()).length;
    out.back = await timed(`alert("a"); const value = confirm("b?")`);
    await settle();
    out.backHeard = (await heard()).slice(from);
    const stoppedFrom = (await heard()).length;
    out.stopped = await timed(`const value = confirm("c?")`);
    await settle();
    out.stoppedHeard = (await heard()).length - stoppedFrom;
  });

  // 4. Hide while open: the window is minimized (said, not done), then the pane is closed. The page is answered quietly at once, the pane
  // is told to take the dialog down, and the person's answer that comes after is not taken.
  await scene("hide", async () => {
    await begin("blank.html", { answer: false });
    for (const how of ["minimize", "pane"]) {
      const before = (await asked()).length;
      const pending = inPage(
        `(() => { const t0 = performance.now(); const value = confirm("${how}?"); return { value, ms: performance.now() - t0 }; })()`,
      );
      const arrived = await untilAsked(before + 1);
      const dialog = (await asked()).at(-1);
      const hideAt = Date.now();
      if (how === "minimize") {
        windowIs(false);
        main.emit("minimize");
      } else await pane.close();
      const page = await Promise.race([pending, wait(5000).then(() => "no answer")]);
      const closed = await untilClosed(dialog.id);
      const late = await pane.answer(PERSON, dialog.id, true);
      out["hide-" + how] = {
        arrived,
        page,
        closed,
        late: late.taken,
        sinceHide: Date.now() - hideAt,
      };
      if (how === "minimize") {
        windowIs(true);
        main.emit("restore");
      }
      await pane.look();
    }
  });

  // 5. Ending: the page is sent to another page of the same site while its dialog is open. That navigation cannot commit until the page is
  // answered, so it committing says the page was; the dialog is taken down, and the person's answer after that is not taken.
  await scene("ending", async () => {
    await begin("blank.html", { answer: false });
    const before = (await asked()).length;
    const pending = inPage(`(() => ({ value: confirm("leaving?") }))()`);
    const arrived = await untilAsked(before + 1);
    const dialog = (await asked()).at(-1);
    const url = `${site.origin}/form.html`;
    await run(`window.__go(${JSON.stringify(PERSON)}, ${JSON.stringify(url)})`);
    const left = await loaded(url);
    const page = await Promise.race([pending, wait(3000).then(() => "no result")]);
    const closed = await untilClosed(dialog.id);
    const late = await pane.answer(PERSON, dialog.id, true);
    out.ending = { arrived, left, page, closed, late: late.taken };
  });

  // 6. A modal over the page when the dialog arrives answers it quietly; a toast or a menu does not (the pane's cover, through the real
  // viewport message).
  await scene("cover", async () => {
    await begin("blank.html", { answer: true, after: 50, accept: true, cover: false });
    const from = (await heard()).length;
    await pane.send({ cover: "modal" });
    out.coverModal = await timed(`const value = confirm("modal?")`);
    await settle();
    const modalHeard = (await heard()).length - from;
    await pane.send({ cover: "floating" });
    out.coverFloating = await timed(`const value = confirm("floating?")`);
    await settle();
    out.cover = {
      modalHeard,
      floatingHeard: dialogs((await heard()).slice(from)).map((e) => e.message),
    };
  });

  // 7. Frames: a frame of another site speaks as an embedded page with its own origin; a frame of the page's own site speaks as the page.
  await scene("frames", async () => {
    await begin("iframe.html", { answer: true, after: 60, accept: true, cover: false });
    await h.until(
      () => framesOf().length >= 3 && framesOf().every((frame) => frame.origin && frame.url),
      4000,
    );
    const cross = framesOf().find((frame) => frame.origin === site.cross);
    const same = framesOf().find(
      (frame) => frame.origin === site.origin && frame.url.endsWith("/frame.html"),
    );
    const from = (await heard()).length;
    const crossDone = await cross.executeJavaScript(`(alert("from the other site"), "returned")`);
    const sameDone = await same.executeJavaScript(`(alert("from the same site"), "returned")`);
    await settle();
    out.frames = {
      crossDone,
      sameDone,
      crossProcess: cross.processId !== contents().mainFrame.processId,
      heard: dialogs((await heard()).slice(from)).map((e) => ({
        message: e.message,
        source: e.source,
        repeat: e.repeat,
      })),
    };
  });

  // 8. An alert while the page loads is handled: heard, answered, and the load finishes.
  await scene("load", async () => {
    await begin("blank.html", { answer: true, after: 100, accept: true, cover: false });
    const from = (await heard()).length;
    out.load = { loaded: await go("onload-alert.html") };
    await settle();
    out.load.title = manager.state(PERSON, "user").title;
    out.load.heard = dialogs((await heard()).slice(from)).map((e) => ({
      message: e.message,
      kind: e.kind,
      source: e.source,
      repeat: e.repeat,
    }));
  });

  // 9. Two frames in different processes hold dialogs at the same time (Step 0 (j)): both reach the pane before either is answered, and
  // each page's call returns after its own answer.
  await scene("two-frames", async () => {
    await begin("oopif-two.html", { answer: false });
    await h.until(
      () =>
        framesOf().length >= 2 &&
        framesOf().every((frame) => frame.origin && frame.url.includes("oopif-child")),
      5000,
    );
    const [one, two] = framesOf();
    const processes = new Set([contents().mainFrame.processId, one.processId, two.processId]);
    const before = (await asked()).length;
    const calls = {
      one: one.executeJavaScript(`(alert("one"), { done: Date.now() })`),
      two: two.executeJavaScript(`({ value: confirm("two?"), done: Date.now() })`),
    };
    const both = await untilAsked(before + 2);
    const events = (await asked()).slice(before);
    const idOf = (message) => events.find((e) => e.message === message)?.id;
    // The second is answered first; the first is still held until its own answer.
    const answeredTwo = await pane.answer(PERSON, idOf("two?"), true);
    const resultTwo = await calls.two;
    const oneStillHeld = (await Promise.race([calls.one, wait(250).then(() => "held")])) === "held";
    const answeredOne = await pane.answer(PERSON, idOf("one"), true);
    const resultOne = await calls.one;
    out.two = {
      processes: processes.size,
      both,
      events: events.map((e) => ({ message: e.message, source: e.source, repeat: e.repeat })),
      twoValue: resultTwo.value,
      twoBeforeOne: resultTwo.done < answeredOne.sentAt,
      oneStillHeld,
      oneAfterAnswer: resultOne.done >= answeredOne.sentAt,
      taken: [answeredTwo.taken, answeredOne.taken],
    };
  });

  // 10. A chat link: the tab is opened by `open`, whose page alerts as it loads, before the pane has opened on it. The dialog is held for
  // the pane for up to a second: shown if the pane arrives (here at 300 ms), answered quietly if it never does.
  await scene("link", async () => {
    await pane.policy({ answer: true, after: 40, accept: true, cover: false });
    await pane.close();
    await run(`window.__chat = ${JSON.stringify(LINK)}; 0`);
    const before = (await asked()).length;
    const opened = Date.now();
    await run(
      `window.__open(${JSON.stringify(LINK)}, ${JSON.stringify(site.origin + "/onload-alert.html")})`,
    );
    await wait(300);
    await pane.look({ chatId: LINK });
    out.link = { asked: await untilAsked(before + 1, 2500), ms: Date.now() - opened };
    out.link.loaded = await loaded(null, LINK);
    out.link.heard = (await asked())
      .slice(before)
      .map((e) => ({ chatId: e.chatId, message: e.message }));
    // The pane never arrives: answered quietly at about a second, nothing drawn, and the load finishes.
    await pane.close();
    await run(`window.__chat = ${JSON.stringify(NEVER)}; 0`);
    const neverBefore = (await heard()).length;
    const never = Date.now();
    await run(
      `window.__open(${JSON.stringify(NEVER)}, ${JSON.stringify(site.origin + "/onload-alert.html")})`,
    );
    out.never = { loaded: await loaded(null, NEVER, 5000), ms: Date.now() - never };
    await settle();
    out.never.heard = (await heard()).length - neverBefore;
    out.never.title = manager.state(NEVER, "user").title;
  });

  // 11. The pane's own quiet answer: an app modal is over the page when the card reaches the front, so the pane draws none and answers
  // through its own call. The page gets false at once, the pane is told nothing more, the keyboard is not handed back to the page behind
  // the modal, and the page's next dialog is the first the person is asked (no checkbox). The page "has the keyboard" by saying so
  // (`isFocused`, a stand-in on this one view): nothing here takes focus, and the keyboard's hand-back is a counted stand-in.
  await scene("quiet", async () => {
    await begin("blank.html", { quiet: true, after: 30 });
    const page = contents();
    page.isFocused = () => true;
    try {
      const from = (await heard()).length;
      const givenBefore = pageGives();
      const quiet = await timed(`const value = confirm("behind a modal?")`);
      await settle();
      const quiets = await run("window.__quiets");
      const quietGives = pageGives() - givenBefore;
      // The next dialog has nothing over it: the person's answer is the person's, and the keyboard goes back to the page after it.
      await pane.policy({ answer: true, after: 30, accept: true });
      const next = await timed(`const value = confirm("and now?")`);
      await settle();
      const events = (await heard()).slice(from);
      out.quiet = {
        quiet,
        quiets,
        quietGives,
        next,
        gives: pageGives() - givenBefore,
        heard: events.map((e) =>
          e.type === "dialog"
            ? { type: e.type, message: e.message, repeat: e.repeat }
            : { type: e.type, id: e.id },
        ),
        ids: events.filter((e) => e.type === "dialog").map((e) => e.id),
        // A late person's answer to the dialog the pane answered quietly is not taken.
        late: (await pane.answer(PERSON, quiets[0]?.id ?? "none", true)).taken,
      };
    } finally {
      delete page.isFocused;
    }
  });

  // 12. A tab closed while its page holds a dialog: the page goes away with it, so nothing answers it; the pane is told to take the card
  // down, and the person's answer after that is not taken. (Its own chat: the tab is gone for the scenes after it.)
  await scene("tab-closed", async () => {
    const CLOSED = "person-closed";
    await begin("blank.html", { answer: false }, CLOSED);
    const page = contents(CLOSED);
    const before = (await asked()).length;
    const replies = h.pageReplies.length;
    // The page's call never returns a value, whichever way its tab's death reaches the script: caught the moment it is made.
    const pending = inPage(`(() => ({ value: confirm("closing?") }))()`, CLOSED).then(
      (result) => ({ result }),
      (error) => ({ error: String(error?.message ?? error) }),
    );
    const arrived = await untilAsked(before + 1);
    const dialog = (await asked()).at(-1);
    const held = h.pageReplies.length === replies;
    await run(
      `window.jai.browser.close(${JSON.stringify(CLOSED)}, window.__ids[${JSON.stringify(CLOSED)}])`,
    );
    const closed = await untilClosed(dialog.id);
    const late = await pane.answer(CLOSED, dialog.id, true);
    const outcome = await Promise.race([pending, wait(1000).then(() => "no result")]);
    await settle();
    out.tabClosed = {
      arrived,
      held,
      closed,
      closedEvents: (await heard()).filter((e) => e.type === "dialog-closed" && e.id === dialog.id)
        .length,
      late: late.taken,
      replies: h.pageReplies.slice(replies),
      view: Boolean(manager.viewOf(CLOSED, "user")),
      destroyed: page.isDestroyed(),
      tab: manager.state(CLOSED, "user"),
      value: typeof outcome === "object" && outcome.result ? "value" in outcome.result : false,
    };
  });

  // 13. A page's renderer that crashes while it holds a dialog (`forcefullyCrashRenderer`, in the person's tab only): the page is answered
  // quietly once (harmless for a renderer that is gone), the pane is told to take the card down, and the person's answer after that is not
  // taken. What the crash was reported as is recorded, not asserted, and so is the order of the events: in Electron 45.5 `-cancel-dialogs`
  // fires before `render-process-gone`, so it is `-cancel-dialogs` that ends the dialog here (the `render-process-gone` ending alone is
  // covered by the unit tests). The crash must not be taken for the app's own: that is the run's guard.
  await scene("tab-crashed", async () => {
    const CRASHED = "person-crashed";
    await begin("blank.html", { answer: false }, CRASHED);
    const page = contents(CRASHED);
    const fired = [];
    page.on("-cancel-dialogs", () => fired.push("-cancel-dialogs"));
    const gone = new Promise((resolve) =>
      page.once("render-process-gone", (_event, details) => {
        fired.push("render-process-gone");
        resolve(details.reason);
      }),
    );
    const before = (await asked()).length;
    const replies = h.pageReplies.length;
    const pending = inPage(`(() => ({ value: confirm("crashing?") }))()`, CRASHED).then(
      (result) => ({ result }),
      (error) => ({ error: String(error?.message ?? error) }),
    );
    const arrived = await untilAsked(before + 1);
    const dialog = (await asked()).at(-1);
    const held = h.pageReplies.length === replies;
    page.forcefullyCrashRenderer();
    const reason = await Promise.race([gone, wait(5000).then(() => "not reported")]);
    const closed = await untilClosed(dialog.id);
    const late = await pane.answer(CRASHED, dialog.id, true);
    const outcome = await Promise.race([pending, wait(1000).then(() => "no result")]);
    await settle();
    out.tabCrashed = {
      arrived,
      held,
      reason,
      fired,
      closed,
      closedEvents: (await heard()).filter((e) => e.type === "dialog-closed" && e.id === dialog.id)
        .length,
      late: late.taken,
      replies: h.pageReplies.slice(replies),
      view: Boolean(manager.viewOf(CRASHED, "user")),
      state: manager.state(CRASHED, "user")?.page,
      value: typeof outcome === "object" && outcome.result ? "value" in outcome.result : false,
    };
  });

  // 14. A page closed to save memory (the cap gave it up), loaded again behind its last view (`reviving`: the pane holds its view back with
  // `still: true`) whose script alerts as it loads. The tab is on show, so the dialog is shown and holds the page, which cannot reach
  // `dom-ready`; the pane's answer lets the load go on and the page comes back. On a second page, Stop on that reload answers the page
  // quietly, once, before its view goes, the card is taken down, and the tab is the closed page again. (The pane's side is the script.)
  await scene("closed-page", async () => {
    const ONE = "person-closed-one";
    const TWO = "person-closed-two";
    const ALERT = "onload-alert.html";
    for (const chat of [ONE, TWO])
      await begin(ALERT, { answer: true, after: 30, accept: true, cover: false }, chat);
    // Other pages shown after them, until the cap has given both up.
    out.closedPage = { fillers: 0 };
    for (let n = 1; n <= 10; n++) {
      const chat = `person-fill-${n}`;
      await run(
        `window.__open(${JSON.stringify(chat)}, ${JSON.stringify(site.origin + "/blank.html?fill=" + n)})`,
      );
      await pane.look({ chatId: chat });
      await loaded(null, chat);
      out.closedPage.fillers = n;
      if (manager.state(ONE, "user")?.evicted && manager.state(TWO, "user")?.evicted) break;
    }
    const closed = (chat) => manager.state(chat, "user");
    out.closedPage.evicted = [closed(ONE)?.evicted === true, closed(TWO)?.evicted === true];
    out.closedPage.noViews = [!manager.viewOf(ONE, "user"), !manager.viewOf(TWO, "user")];
    // The pane's side of Reload: the chat's own tab on show with the hold on, and the script that draws the card (it sends the cover).
    const reload = async (chat) => {
      await run(`window.__chat = ${JSON.stringify(chat)}; 0`);
      await pane.policy({ answer: false, cover: true });
      await pane.look({ chatId: chat, still: true });
      const before = (await asked()).length;
      const replies = h.pageReplies.length;
      await run(
        `window.jai.browser.nav(${JSON.stringify(chat)}, "reload", window.__ids[${JSON.stringify(chat)}])`,
      );
      const arrived = await untilAsked(before + 1);
      const dialog = (await asked()).at(-1);
      await wait(400);
      const now = closed(chat);
      return {
        arrived,
        dialog,
        replies,
        held: h.pageReplies.length === replies,
        still: now?.reviving === true && now?.page === "loading",
        origin: dialog?.source,
        message: dialog?.message,
      };
    };
    // 1. The page is answered by the pane: the load goes on to `dom-ready` and the page is back.
    const one = await reload(ONE);
    one.answer = await pane.answer(ONE, one.dialog?.id ?? "none", true);
    one.back = await h.until(
      () => closed(ONE)?.reviving !== true && closed(ONE)?.page === "page",
      6000,
    );
    one.loaded = await loaded(null, ONE);
    one.replies = h.pageReplies.slice(one.replies);
    out.closedPage.one = { ...one, dialog: undefined };
    // 2. Stop on the reload of the other, with its card up.
    const two = await reload(TWO);
    await run(
      `window.jai.browser.nav(${JSON.stringify(TWO)}, "stop", window.__ids[${JSON.stringify(TWO)}])`,
    );
    two.closedEvent = await untilClosed(two.dialog?.id ?? "none");
    two.late = (await pane.answer(TWO, two.dialog?.id ?? "none", true)).taken;
    await settle();
    two.replies = h.pageReplies.slice(two.replies);
    two.closedEvents = (await heard()).filter(
      (e) => e.type === "dialog-closed" && e.id === two.dialog?.id,
    ).length;
    two.state = {
      evicted: closed(TWO)?.evicted === true,
      reviving: closed(TWO)?.reviving === true,
    };
    two.view = Boolean(manager.viewOf(TWO, "user"));
    out.closedPage.two = { ...two, dialog: undefined };
  });

  unwatch();
  out.boxes = { ...boxes };
  out.gives = gives() - givesBefore;
  out.askedTotal = (await asked()).length;
  out.pageDialogs = h.pageDialogs.length;
  out.pageDialogShapes = [
    ...new Set(
      h.pageDialogs.map((d) =>
        JSON.stringify({ callback: d.callback, keys: d.keys, error: d.error }),
      ),
    ),
  ];
  out.hooksEnd = { ...h.hooks };
  Object.assign(dialog, real);
  return out;
}

app.whenReady().then(async () => {
  const result = {};
  const site = await startSite();
  try {
    const page = path.join(__dirname, "pane.html");
    fs.writeFileSync(page, "<!doctype html><title>the app</title><p>the app's own page</p>");
    const windowOptions = {
      width: 1100,
      height: 760,
      frame: false,
      webPreferences: {
        preload: path.join(__dirname, "preload.cjs"),
        sandbox: true,
        contextIsolation: true,
      },
    };
    // The app's window, on screen but transparent and never in front, and a second one with the same preload that is not the app's window.
    const dialogsOnly = process.env.JAI_ONLY === "dialogs";
    const main = background.backgroundWindow(windowOptions, { onScreen: !dialogsOnly });
    const stranger = background.backgroundWindow(windowOptions);
    await main.loadFile(page);
    await stranger.loadFile(page);

    const working = new Set();
    const handedBack = [];
    const pageGives = [];
    // Whether the app's own page holds the keyboard, as the manager asks when an agent call begins: a stand-in, nothing here takes focus.
    let keyboardHeld = false;
    // Whether the app's window is on screen, as the manager asks (`windowShown`): a stand-in, so a minimize can be said without ever
    // minimizing a window.
    let windowOn = true;
    const parents = { [CHAT]: ROOT };
    const h = createHarness({
      electron: require("electron"),
      site,
      browser,
      driver: require("./driver.cjs"),
      host,
      background,
      window: () => main,
      managerOptions: {
        rootChatId: (id) => host.rootChatOf(id, (child) => parents[child]),
        chatWorking: (id) => working.has(id),
        emit: (event) => {
          if (!main.isDestroyed()) main.webContents.send("jai:browser-event", event);
        },
        keyboard: {
          held: () => keyboardHeld,
          give: () => handedBack.push("give"),
          // The keyboard given back to the person's page after their own answer: counted, never done (nothing here takes focus).
          giveToPage: () => pageGives.push("page"),
        },
        windowShown: () => windowOn,
      },
    });
    const { manager } = h;

    // The same call main.ts makes, on the real ipcMain.
    const clipboard = [];
    let chosen = null;
    const ipc = ipcModule.createBrowserIpc({
      manager: manager.real,
      mainContents: () => main.webContents,
      browsers: async () => [],
      openLinkWith: async () => true,
      writeClipboard: (text) => clipboard.push(text),
      popupMenu: async () => chosen,
    });
    ipcModule.registerBrowserIpc(ipcMain, ipc);
    // The same factory main.ts hands the engine.
    const engine = host.engineBrowserOptions(() => manager);

    const run = (code) => main.webContents.executeJavaScript(code);
    const states = () =>
      run(
        `window.__events.filter((e) => e.type === "state" && e.tab.agent).map((e) => ({ busy: e.tab.agent.busy, stopped: e.tab.agent.stopped, action: e.tab.agent.action, rootChatId: e.tab.chatId, chatId: e.tab.agent.chatId, url: e.tab.url, page: e.tab.page }))`,
      );
    const settle = () => wait(250);

    // The pane's side: it hears every event the main process sends.
    await run(
      `window.__events = []; window.jai.browser.onEvent((e) => window.__events.push(e)); 0`,
    );

    if (dialogsOnly) {
      result.dialogs = await dialogScenarios({
        main,
        h,
        manager,
        host,
        site,
        run,
        windowIs: (on) => (windowOn = on),
        gives: () => handedBack.length,
        pageGives: () => pageGives.length,
      });
      result.electron = process.versions.electron;
      manager.dispose();
      return;
    }

    // 1. No tab yet.
    result.before = { tabs: await run(`window.jai.browser.tabs()`) };

    // 2. The agent opens a page through the engine's capability, as a tool call does.
    const abort = new AbortController();
    const api = engine.browser({
      chatId: CHAT,
      role: "agent",
      signal: abort.signal,
      sendGate: ALLOW_SENDS,
      validateSendApproval: VALIDATE_SENDS,
    });
    const opened = await api.open({ url: `${site.origin}/form.html` });
    await settle();
    result.opened = { isError: opened.isError ?? false, url: opened.url };
    result.afterOpen = await states();
    result.tabs = await run(`window.jai.browser.tabs()`);
    const tabId = result.tabs[0].tabId;

    // 3. The pane shows it: the viewport message names the tab, and the page moves into the app's window.
    const view = manager.viewOf(CHAT, "agent");
    const inMain = () => main.contentView.children.includes(view);
    result.beforeShow = { inMain: inMain() };
    await run(
      `window.jai.browser.viewport({ chatId: ${JSON.stringify(ROOT)}, tabId: ${JSON.stringify(tabId)}, rect: ${JSON.stringify(RECT)}, radius: 0, background: "#ffffff", docked: true, visible: true, still: false }); 0`,
    );
    await h.until(() => inMain(), 3000);
    result.show = {
      inMain: inMain(),
      shown: manager.real.shown()?.tabId === tabId,
      shownChat: manager.real.shown()?.chatId,
    };

    // 4. Calls about the tab: an id that is not one is refused; a tab named with another chat is none; another window is not trusted.
    result.calls = {
      badTab: await run(
        `window.jai.browser.still(${JSON.stringify(ROOT)}, "robot").then(() => "resolved", (e) => String(e.message))`,
      ),
      noTab: await run(
        `window.jai.browser.still(${JSON.stringify(ROOT)}).then(() => "resolved", (e) => String(e.message))`,
      ),
      otherChat: await run(
        `window.jai.browser.go(${JSON.stringify(CHAT)}, "example.com", ${JSON.stringify(tabId)})`,
      ),
      stranger: await stranger.webContents.executeJavaScript(
        `window.jai.browser.tabs().then(() => "resolved", (e) => String(e.message))`,
      ),
    };
    chosen = "copy";
    await run(
      `window.jai.browser.menu(${JSON.stringify(ROOT)}, { x: 5, y: 5 }, ${JSON.stringify(tabId)})`,
    );
    result.copied = clipboard.slice();

    // 5. A call that clicks: the strip would say what it is doing, and busy goes down again when it ends.
    const body = opened.body ?? "";
    const send = /(?<!\\)\[(\d+) button "Send"\]/.exec(body);
    if (!send) throw new Error("no Send button in:\n" + body);
    const mark = (await states()).length;
    const clicked = await api.click({ n: Number(send[1]) });
    await settle();
    result.click = { isError: clicked.isError ?? false, states: (await states()).slice(mark) };

    // 5b. The page reports the agent's own clicks and keys to the app (or does not): what it reports must be what the debugger sent, or the
    // manager would take the agent's input for the person's. And a navigation the agent starts in the shown view is handed back (the stand-in).
    {
      const seen = [];
      const contents = view.webContents;
      const point = (m) => ({
        type: m.type,
        x: m.x,
        y: m.y,
        button: m.button,
        clickCount: m.clickCount,
      });
      const keyed = (i) => ({
        type: i.type,
        key: i.key,
        code: i.code,
        shift: i.shift,
        control: i.control,
        alt: i.alt,
        meta: i.meta,
      });
      const onMouse = (_event, mouse) => seen.push({ kind: "mouse", event: point(mouse) });
      const onKey = (_event, input) => seen.push({ kind: "key", event: keyed(input) });
      contents.on("before-mouse-event", onMouse);
      contents.on("before-input-event", onKey);
      keyboardHeld = true;
      const given = handedBack.length;
      const mark = h.commands.length;
      const stale = await api.open({ url: `${site.origin}/stale.html` });
      const link = /(?<!\\)\[(\d+) link "Go"/.exec(stale.body ?? "");
      if (!link) throw new Error("no Go link in:\n" + stale.body);
      const went = await api.click({ n: Number(link[1]) });
      const keyed2 = await api.press({ key: "Tab" });
      await settle();
      keyboardHeld = false;
      contents.off("before-mouse-event", onMouse);
      contents.off("before-input-event", onKey);
      result.input = {
        shown: inMain(),
        seen,
        dispatched: h.commands
          .slice(mark)
          .filter(
            (c) => c.method === "Input.dispatchMouseEvent" || c.method === "Input.dispatchKeyEvent",
          )
          .map((c) => ({ method: c.method, params: c.params })),
        handedBack: handedBack.length - given,
        click: { isError: went.isError ?? false, outcome: went.outcome },
        press: { isError: keyed2.isError ?? false },
      };
    }

    // 6. Stop, with a call in flight: the call is aborted, the turn ends, then the engine reports the chat stopped. The page stays.
    const stopAbort = new AbortController();
    const slow = engine.browser({
      chatId: CHAT,
      role: "agent",
      signal: stopAbort.signal,
      sendGate: ALLOW_SENDS,
      validateSendApproval: VALIDATE_SENDS,
    });
    working.add(CHAT);
    const beforeStop = (await states()).length;
    const call = slow.open({ url: `${site.origin}/beacon.html` });
    const outcome = call.then(
      (value) => ({ value }),
      (error) => ({ error: String(error?.message ?? error) }),
    );
    await wait(400);
    const abortedAt = Date.now();
    stopAbort.abort();
    const ended = await outcome;
    const returnedMs = Date.now() - abortedAt;
    working.delete(CHAT);
    manager.refreshAgents();
    engine.onChatsStopped([CHAT, "below-" + CHAT], "stopped");
    await settle();
    const stopStates = (await states()).slice(beforeStop);
    result.stop = {
      returnedMs,
      ended: ended.error ?? "returned",
      states: stopStates,
      view: Boolean(manager.viewOf(CHAT, "agent")),
      url: manager.state(CHAT, "agent")?.url,
      listed: await run(`window.jai.browser.tabs()`),
      belowTab: manager.state("below-" + CHAT, "agent"),
    };

    // 7. The agent's next call clears the stop, in the event that says busy.
    const afterStop = (await states()).length;
    const next = engine.browser({
      chatId: CHAT,
      role: "agent",
      signal: new AbortController().signal,
      sendGate: ALLOW_SENDS,
      validateSendApproval: VALIDATE_SENDS,
    });
    await next.read({});
    await settle();
    result.next = (await states()).slice(afterStop);

    // 8. The person closes the tab; the pane hears it, and the list is empty.
    await run(`window.jai.browser.close(${JSON.stringify(ROOT)}, ${JSON.stringify(tabId)})`);
    await settle();
    const last = await run(
      `window.__events.filter((e) => (e.tabId ?? e.tab?.tabId) === ${JSON.stringify(tabId)}).at(-1)`,
    );
    result.closed = {
      last,
      tabs: await run(`window.jai.browser.tabs()`),
      view: Boolean(manager.viewOf(CHAT, "agent")),
    };

    // 9. A main chat (no chat above it) browses with its own id: its tab says the chat itself is its root, so its own pane shows it, beside
    // the person's. A later turn of the chat that never calls the tool does not make the tab it left driven. A Stop of a reply with a call in
    // flight, as the engine does it (the call's signal aborts, and the chat is reported stopped), ends the call at once.
    {
      const MAIN = "main-1";
      const before = (await states()).length;
      working.add(MAIN);
      const mainApi = engine.browser({
        chatId: MAIN,
        role: "chat",
        signal: new AbortController().signal,
        sendGate: ALLOW_SENDS,
        validateSendApproval: VALIDATE_SENDS,
      });
      const mainOpened = await mainApi.open({ url: `${site.origin}/form.html` });
      await settle();
      const opened = (await states()).slice(before).filter((tab) => tab.chatId === MAIN);
      const mainTabs = (await run(`window.jai.browser.tabs()`)).filter(
        (tab) => tab.chatId === MAIN,
      );
      const own = mainTabs[0];
      const listed = mainTabs.map((tab) => [tab.agent?.chatId, tab.chatId]);
      const driven = manager.state(MAIN, "agent");
      // The turn ends; the next turn works and never calls the tool.
      working.delete(MAIN);
      manager.refreshAgents();
      const between = manager.state(MAIN, "agent");
      working.add(MAIN);
      manager.refreshAgents();
      await settle();
      const idleTurn = manager.state(MAIN, "agent");
      // That turn then calls the tool, and is stopped with the call in flight.
      const mainStop = new AbortController();
      const slowOutcome = engine
        .browser({
          chatId: MAIN,
          role: "chat",
          signal: mainStop.signal,
          sendGate: ALLOW_SENDS,
          validateSendApproval: VALIDATE_SENDS,
        })
        .open({ url: `${site.origin}/beacon.html` })
        .then(
          (value) => ({ value }),
          (error) => ({ error: String(error?.message ?? error) }),
        );
      await wait(400);
      const calling = manager.state(MAIN, "agent");
      const mainAbortedAt = Date.now();
      mainStop.abort();
      engine.onChatsStopped([MAIN], "stopped");
      const mainEnded = await slowOutcome;
      const mainReturnedMs = Date.now() - mainAbortedAt;
      working.delete(MAIN);
      manager.refreshAgents();
      await settle();
      const stopped = manager.state(MAIN, "agent");
      result.main = {
        isError: mainOpened.isError ?? false,
        opened: opened.map((tab) => ({ rootChatId: tab.rootChatId, chatId: tab.chatId })),
        own: { chatId: own.chatId, agent: own.agent.chatId },
        listed,
        driven: [driven.busy, driven.stopped],
        between: [between.busy, between.stopped],
        idleTurn: [idleTurn.busy, idleTurn.stopped],
        calling: [calling.busy, calling.stopped],
        ended: mainEnded.error ?? "returned",
        returnedMs: mainReturnedMs,
        stopped: [stopped.busy, stopped.stopped],
      };
    }

    result.handedBackTotal = handedBack.length;
    result.hooks = { ...h.hooks };
    manager.dispose();
  } catch (error) {
    result.error = String(error?.stack ?? error);
  } finally {
    site.close();
    console.log("RESULT " + JSON.stringify(result));
    app.exit(0);
  }
});
