import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { root, runElectron, skipReason } from "./fixtures/run-electron.mjs";
import { isDispatched } from "../src/browser.ts";

// What the Browser pane and the main process say to each other, against real Electron (test/fixtures/browser-wiring-main.cjs): the real
// preload in a window that loads a file: page, the real IPC handlers on the real ipcMain, the real manager, view host and driver, and a tab
// of the local test site driven through the engine's capability. The unit tests (browser-wiring.test.mjs) say the same of fakes and break
// the rules one at a time; this says it holds through the real channels.
// Nothing here shows a window or takes the keyboard (test/fixtures/electron-background.cjs). The keyboard handed back to the app's
// composer is not exercised: it would need the OS focus.
test(
  "an agent tab, driven through the engine's capability, is shown and used from the pane through the real preload and IPC; Stop keeps the page",
  { skip: skipReason, timeout: 120_000 },
  async (t) => {
    const { result: r } = await runElectron({
      main: join(root, "test", "fixtures", "browser-wiring-main.cjs"),
      bundles: {
        "browser.cjs": "src/browser.ts",
        "driver.cjs": "src/browser-driver.ts",
        "cdp.cjs": "src/browser-cdp.ts",
        "host.cjs": "src/browser-host.ts",
        "ipc.cjs": "src/browser-ipc.ts",
        "preload.cjs": "src/preload.cts",
      },
      timeoutMs: 110_000,
    });
    assert.equal(r.error, undefined, r.error);
    const marks = (tab) => [tab.busy, tab.stopped];

    // Nothing yet.
    assert.deepEqual(r.before, { tabs: [] });

    // The page the agent opened: said with whose pane shows it, while the call ran and after.
    assert.equal(r.opened.isError, false);
    assert.match(r.opened.url, /\/form\.html$/);
    assert.ok(r.afterOpen.length >= 2, JSON.stringify(r.afterOpen));
    for (const tab of r.afterOpen) {
      assert.equal(tab.chatId, "agent-1");
      assert.equal(tab.rootChatId, "chat-1", "the chat whose pane shows it, not the agent's own");
    }
    assert.ok(
      r.afterOpen.some((tab) => tab.busy === true && /^Opening 127\.0\.0\.1:\d+$/.test(tab.action)),
    );
    assert.deepEqual(marks(r.afterOpen.at(-1)), [false, false]);
    assert.equal(r.afterOpen.at(-1).page, "page");
    assert.equal(r.tabs.length, 1, "the list a reloaded window asks for");
    assert.equal(r.tabs[0].chatId, "chat-1");
    assert.equal(r.tabs[0].agent.chatId, "agent-1");
    assert.match(r.tabs[0].url, /\/form\.html$/);

    // The viewport message names the tab: the page moves into the app's window.
    assert.equal(r.beforeShow.inMain, false);
    assert.equal(r.show.inMain, true);
    assert.equal(r.show.shown, true);
    assert.equal(r.show.shownChat, "chat-1");

    // Calls about the tab: an id that is not one, or none, is refused; named with another chat it is none; another window is not trusted.
    assert.match(r.calls.badTab, /Invalid tab/);
    assert.match(r.calls.noTab, /Invalid tab/);
    assert.deepEqual(r.calls.otherChat, { ok: false, reason: "closed" });
    assert.match(r.calls.stranger, /Not allowed/);
    assert.equal(r.copied.length, 1, "the menu acted on the tab: Copy Address");
    assert.match(r.copied[0], /\/form\.html$/);

    // A click: busy with what it does, then not.
    assert.equal(r.click.isError, false);
    const clicking = r.click.states.find((tab) => tab.busy === true);
    assert.equal(clicking.action, "Clicking “Send”");
    assert.deepEqual(marks(r.click.states.at(-1)), [false, false]);
    assert.equal("action" in r.click.states.at(-1), false);

    // The input events the page reported for the agent's own clicks and keys are the events its debugger sent, so the manager does not
    // take them for the person's. (If the page reports none of them, there is nothing to take.)
    t.diagnostic(
      `the page reported ${r.input.seen.length} input events for ${r.input.dispatched.length} the agent sent: ` +
        JSON.stringify(r.input.seen),
    );
    t.diagnostic("the agent sent: " + JSON.stringify(r.input.dispatched));
    for (const seen of r.input.seen)
      assert.equal(isDispatched(r.input.dispatched, seen), true, JSON.stringify(seen));

    // Stop with a call in flight: the call returns at once, and the pane is told stopped, not busy; the page and its view stay.
    const stop = r.stop;
    t.diagnostic(`stop: the call returned ${stop.returnedMs} ms after the abort`);
    t.diagnostic(
      "stop states (busy, stopped, action): " +
        stop.states.map((tab) => `${tab.busy}/${tab.stopped}/${tab.action ?? "-"}`).join(" | "),
    );
    assert.ok(stop.returnedMs < 1_000, `${stop.returnedMs} ms`);
    assert.ok(
      stop.states.some((tab) => tab.busy === true),
      "it was busy with the call",
    );
    assert.deepEqual(marks(stop.states.at(-1)), [false, true]);
    const stoppedAt = stop.states.findIndex((tab) => tab.stopped === true);
    assert.ok(stoppedAt > 0);
    for (const tab of stop.states.slice(stoppedAt))
      assert.deepEqual(marks(tab), [false, true], "nothing says busy after the stop");
    assert.equal(stop.view, true, "the page stays");
    assert.match(stop.url, /\/beacon\.html$/);
    assert.deepEqual(
      stop.listed.map((tab) => [tab.agent.chatId, marks(tab.agent)]),
      [["agent-1", [false, true]]],
    );
    assert.equal(stop.belowTab, null, "a chat below that never browsed has no tab made for it");

    // The next call says busy, and that the stop is over, in one event.
    assert.deepEqual(marks(r.next[0]), [true, false]);
    assert.equal(r.next[0].action, "Reading the page");
    assert.deepEqual(marks(r.next.at(-1)), [false, false]);

    // Closed by the person: the pane hears which tab, and nothing of the rest.
    assert.deepEqual(r.closed.last, {
      type: "closed",
      chatId: "chat-1",
      tabId: r.tabs[0].tabId,
    });
    assert.deepEqual(r.closed.tabs, []);
    assert.equal(r.closed.view, false);
    // A main chat browses with its own id: the chat itself is the root of its tab, so its own pane shows it, apart from the person's tab.
    assert.equal(r.main.isError, false);
    assert.ok(r.main.opened.length >= 1);
    for (const tab of r.main.opened)
      assert.deepEqual(tab, { chatId: "main-1", rootChatId: "main-1" });
    assert.deepEqual(r.main.own, { chatId: "main-1", agent: "main-1" });
    assert.deepEqual(r.main.listed, [["main-1", "main-1"]]);
    // It is driven while its turn works with the tool, not after the turn; a later turn that never calls the tool does not drive it.
    assert.deepEqual(r.main.driven, [true, false]);
    assert.deepEqual(r.main.between, [false, false]);
    assert.deepEqual(r.main.idleTurn, [false, false], "this turn has not called the tool");
    assert.deepEqual(r.main.calling, [true, false], "and a call of it makes the tab driven");
    // A Stop of the reply ends the call in flight at once, and the pane hears the chat stopped, not busy.
    assert.notEqual(r.main.ended, "returned");
    assert.ok(r.main.returnedMs < 1_000, `${r.main.returnedMs} ms`);
    assert.deepEqual(r.main.stopped, [false, true]);
    // The keyboard handed back (a stand-in here): for the agent's navigation in the shown view while the app's page held it, and never else.
    assert.equal(r.input.shown, true);
    assert.equal(r.input.click.isError, false, r.input.click.outcome);
    assert.match(r.input.click.outcome, /navigated/);
    assert.ok(
      r.input.handedBack > 0,
      "the agent's click moved the page: the keyboard was handed back",
    );
    assert.equal(r.handedBackTotal, r.input.handedBack, "and not at any other time");
    // The agent's view only listens to Electron's own dialog path: the recorder is in place and found nothing unexpected.
    assert.equal(r.hooks.unknown, 0, "the dialog recorder is in place");
    assert.ok(r.hooks.kept >= 1, "and found the agent's view");
  },
);

// A page's alert() and confirm() in a PERSON's tab, through the same channels (JAI_ONLY=dialogs of the same fixture): the page's dialog reaches
// JAI's listener in the real view host, the real manager decides, the pane (a script in the window, through the real preload and IPC) is
// told with `dialog` and `dialog-closed` events and answers with `window.jai.browser.answerDialog`. The window is never shown, and no window
// is minimized: the window's state is said through the manager's `windowShown` stand-in and the host's own `watchWindow` listener.
// `dialog.showMessageBox` is a counted stand-in all along; nothing may ask for it. The unit tests (browser.test.mjs, browser-host.test.mjs)
// break each rule one at a time against fakes; this says they hold in Electron.
test(
  "a person's tab: a page's alert and confirm are JAI's own dialogs or quiet answers, never a native box, through the real preload and IPC",
  { skip: skipReason, timeout: 120_000 },
  async (t) => {
    const { result: r } = await runElectron({
      main: join(root, "test", "fixtures", "browser-wiring-main.cjs"),
      bundles: {
        "browser.cjs": "src/browser.ts",
        "driver.cjs": "src/browser-driver.ts",
        "cdp.cjs": "src/browser-cdp.ts",
        "host.cjs": "src/browser-host.ts",
        "ipc.cjs": "src/browser-ipc.ts",
        "preload.cjs": "src/preload.cts",
      },
      env: { JAI_ONLY: "dialogs" },
      timeoutMs: 110_000,
    });
    assert.equal(r.error, undefined, r.error);
    const d = r.dialogs;
    assert.equal(d.errors, undefined, (d.errors ?? []).join("\n"));
    const origin = /^127\.0\.0\.1:\d+$/;
    const hostOf = (event) => {
      assert.match(event.source.host, origin);
      return { ...event, source: { ...event.source, host: "site" } };
    };
    const site = { host: "site" };
    t.diagnostic(
      `confirm held ${Math.round(d.shown.page.ms)} ms; hidden ${Math.round(d.hiddenClosed.confirm.ms)} ms; link ${d.link.ms} ms; never ${d.never.ms} ms`,
    );

    // The pinned Electron version, next to the hook check: JAI's listener replaces Electron's private `-run-dialog` listener, whose
    // `(info, callback)` shape is only known for this version. An upgrade fails here until someone has checked the hook again (the
    // host's tripwire guards the count of listeners; nothing but this guards a signature that keeps the count at 1).
    assert.equal(
      r.electron,
      "45.7.0",
      "Electron changed: check `-run-dialog`'s (info, callback) and `-cancel-dialogs` (browser-host.ts createView) before changing this",
    );
    assert.equal(d.stubbed, true, "the message boxes were replaced by counted stand-ins");

    // The person's view: exactly JAI's listener (the harness checked the count and the host's marker), dialogs on, not the quiet-only mode.
    assert.equal(d.setup.hooks.unknown, 0, "the dialog recorder is in place");
    assert.ok(d.setup.hooks.jai >= 1);
    assert.equal(d.setup.mode, "jai");
    assert.equal(d.setup.first, true, "the first listener of the person's view is JAI's");
    assert.equal(d.setup.disableDialogs, false);
    assert.deepEqual(d.setup.shown, { chatId: "person-1" });

    // Shown: the pane hears the confirm with the site's origin; the page is held until the script's answer (true, after 500 ms) arrives.
    assert.equal(d.shown.heard.length, 1);
    assert.deepEqual(hostOf(d.shown.heard[0]), {
      type: "dialog",
      chatId: "person-1",
      id: d.shown.heard[0].id,
      kind: "confirm",
      message: "Remove the 08:30 sailing?",
      repeat: false,
      source: site,
    });
    assert.equal(d.shown.answers.length, 1);
    assert.equal(d.shown.answers[0].id, d.shown.heard[0].id);
    assert.equal(d.shown.answers[0].taken, true);
    assert.equal(d.shown.page.value, true);
    assert.ok(d.shown.page.ms >= 450, `confirm returned after ${d.shown.page.ms} ms`);
    assert.ok(
      d.shown.page.doneAt >= d.shown.answers[0].sentAt,
      "confirm returned no sooner than the answer was sent",
    );
    // Cancel is false and OK is the only answer to an alert, each after the script's wait.
    assert.equal(d.cancel.value, false);
    assert.ok(d.cancel.ms >= 60, `${d.cancel.ms} ms`);
    assert.equal(d.alert.value, "returned");
    assert.ok(d.alert.ms >= 250, `${d.alert.ms} ms`);

    // Hidden (the pane closed, then showing another chat): false and returned, each in well under 50 ms, and the pane was told nothing.
    for (const [name, step] of [
      ["closed confirm", d.hiddenClosed.confirm],
      ["closed alert", d.hiddenClosed.alert],
      ["elsewhere confirm", d.hiddenElsewhere.confirm],
      ["elsewhere alert", d.hiddenElsewhere.alert],
    ])
      assert.ok(step.ms < 50, `${name} took ${step.ms} ms`);
    assert.equal(d.hiddenClosed.confirm.value, false);
    assert.equal(d.hiddenElsewhere.confirm.value, false);
    assert.equal(d.hiddenClosed.alert.value, "returned");
    assert.equal(d.hiddenElsewhere.alert.value, "returned");
    assert.equal(d.hiddenHeard, 0, "no dialog event for a quiet answer");

    // Back to back: the second dialog (raised while the card is still the cover) is shown, and offers the checkbox; the script's true is
    // the page's answer. Ticking it on the second stops the page's third dialog, which is answered quietly.
    assert.deepEqual(
      d.backHeard.map((e) => [e.type, e.kind, e.message, e.repeat]),
      [
        ["dialog", "alert", "a", false],
        ["dialog", "confirm", "b?", true],
      ],
    );
    assert.equal(d.back.value, true);
    assert.ok(d.back.ms >= 220, `${d.back.ms} ms`);
    assert.equal(d.stopped.value, false);
    assert.ok(d.stopped.ms < 50, `${d.stopped.ms} ms`);
    assert.equal(d.stoppedHeard, 0);

    // Hiding while a dialog is open (the window minimized, then the pane closed): the page gets false at once, the pane is told to take
    // the card down, and an answer sent afterwards is not taken.
    for (const how of ["minimize", "pane"]) {
      const hide = d["hide-" + how];
      assert.equal(hide.arrived, true, how);
      assert.equal(hide.page.value, false, how);
      assert.equal(hide.closed, true, how + ": dialog-closed");
      assert.equal(hide.late, false, how + ": a late answer");
      assert.ok(hide.sinceHide < 2_000, `${how}: ${hide.sinceHide} ms`);
    }

    // Ending: a navigation of the same site while the dialog is open. It commits only after the page was answered, so it happened; the
    // page got false, the card was taken down, and the answer that came after was not taken.
    assert.equal(d.ending.arrived, true);
    assert.equal(d.ending.left, true, "the page left (it was answered)");
    assert.deepEqual(d.ending.page, { value: false });
    assert.equal(d.ending.closed, true);
    assert.equal(d.ending.late, false);

    // What covers the page: an app modal answers quietly; a toast or a menu does not.
    assert.equal(d.coverModal.value, false);
    assert.ok(d.coverModal.ms < 50, `${d.coverModal.ms} ms`);
    assert.equal(d.cover.modalHeard, 0);
    assert.equal(d.coverFloating.value, true);
    assert.deepEqual(d.cover.floatingHeard, ["floating?"]);

    // Frames: another site's frame is an embedded page with its own origin; the page's own site's frame speaks as the page.
    assert.equal(d.frames.crossProcess, true, "the cross-site frame is in a process of its own");
    assert.equal(d.frames.crossDone, "returned");
    assert.equal(d.frames.sameDone, "returned");
    assert.equal(d.frames.heard.length, 2);
    const [cross, same] = d.frames.heard;
    assert.equal(cross.message, "from the other site");
    assert.match(cross.source.host, /^localhost:\d+$/);
    assert.equal(cross.source.embedded, true);
    assert.equal(same.message, "from the same site");
    assert.match(same.source.host, origin);
    assert.equal("embedded" in same.source, false);
    assert.deepEqual(
      [cross.repeat, same.repeat],
      [false, true],
      "one page: the second asks for the checkbox",
    );

    // An alert while the page loads is handled: heard (as the first of its page), answered, and the load finishes.
    assert.equal(d.load.loaded, true);
    assert.equal(d.load.title, "Alert on load");
    assert.equal(d.load.heard.length, 1);
    assert.deepEqual(
      { ...d.load.heard[0], source: { ...d.load.heard[0].source, host: "site" } },
      { message: "hi from the page", kind: "alert", source: site, repeat: false },
    );
    assert.match(d.load.heard[0].source.host, origin);

    // Two frames, in two processes of their own besides the page's, hold dialogs at once (Step 0 (j)): the pane hears both before either is
    // answered, each with its own origin, and each page's call returns after its own answer (the second asked is answered first).
    assert.equal(d.two.processes, 3);
    assert.equal(d.two.both, true, "both dialogs reached the pane while held");
    assert.deepEqual(d.two.events.map((e) => [e.message, e.source.embedded]).sort(), [
      ["one", true],
      ["two?", true],
    ]);
    assert.deepEqual(d.two.events.map((e) => e.source.host.replace(/:\d+$/, "")).sort(), [
      "localhost",
      "other.localhost",
    ]);
    assert.deepEqual(d.two.events.map((e) => e.repeat).sort(), [false, true]);
    assert.equal(d.two.twoValue, true);
    assert.equal(d.two.twoBeforeOne, true, "the answered page went on while the other was held");
    assert.equal(d.two.oneStillHeld, true);
    assert.equal(d.two.oneAfterAnswer, true);
    assert.deepEqual(d.two.taken, [true, true]);

    // A chat link whose first page alerts before the pane has opened on it: held for the pane, shown when it arrives (300 ms), and quiet at
    // about a second when it never does.
    assert.equal(d.link.asked, true, "the dialog was shown once the pane arrived");
    assert.ok(d.link.ms >= 300, `${d.link.ms} ms`);
    assert.equal(d.link.loaded, true);
    assert.deepEqual(d.link.heard, [{ chatId: "person-link", message: "hi from the page" }]);
    assert.equal(d.never.loaded, true);
    assert.ok(d.never.ms >= 900 && d.never.ms < 4_000, `${d.never.ms} ms`);
    assert.equal(d.never.heard, 0, "the pane never arrived: nothing was drawn");
    assert.equal(d.never.title, "Alert on load");

    // The pane's own quiet answer (a card that reaches the front under an app modal), through the real preload and IPC: the page gets false
    // at once, no card is drawn and nothing more is said to the pane, a late answer from the person is not taken, the keyboard is not given
    // back to the page behind the modal, and the page's next dialog is the first the person is asked (no checkbox). The person's answer to
    // that next dialog does give the keyboard back, so the zero before it is a measurement (the page "had" the keyboard).
    assert.equal(d.quiet.quiet.value, false);
    assert.ok(d.quiet.quiet.ms < 150, `${d.quiet.quiet.ms} ms`);
    assert.deepEqual(
      d.quiet.quiets.map((q) => q.taken),
      [true],
      "the quiet answer was taken",
    );
    assert.equal(d.quiet.late, false, "a late answer from the person is not taken");
    assert.equal(d.quiet.quietGives, 0, "the keyboard was not handed to the page behind the modal");
    assert.deepEqual(d.quiet.heard, [
      { type: "dialog", message: "behind a modal?", repeat: false },
      { type: "dialog", message: "and now?", repeat: false },
    ]);
    assert.equal(
      d.quiet.next.value,
      true,
      "the person's answer to the next dialog is the person's",
    );
    assert.equal(d.quiet.gives, 1, "and the keyboard went back to the page after that one only");

    // A tab closed while its page holds a dialog: the page goes with the tab, so nothing answers it; the pane is told to take the card
    // down (once), the person's answer after that is not taken, and the page's call never returned a value.
    assert.equal(d.tabClosed.arrived, true);
    assert.equal(d.tabClosed.held, true, "the page was held until the tab was closed");
    assert.equal(d.tabClosed.closed, true);
    assert.equal(d.tabClosed.closedEvents, 1);
    assert.equal(d.tabClosed.late, false);
    assert.deepEqual(d.tabClosed.replies, [], "no answer was given to a page that is gone");
    assert.equal(d.tabClosed.view, false);
    assert.equal(d.tabClosed.destroyed, true);
    assert.equal(d.tabClosed.tab, null);
    assert.equal(d.tabClosed.value, false);

    // A renderer that crashes while its page holds a dialog: answered quietly once, the card is taken down, the person's late answer is
    // not taken, and the app does not take it for its own crash (the run ends with a result, not with FIXTURE_CRASH). The reason Electron 45.5
    // gives `forcefullyCrashRenderer` is only reported. `-cancel-dialogs` fires first there, so it is that ending this scene exercises in
    // Electron; the `render-process-gone` ending alone is covered by the unit tests (browser.test.mjs, browser-dialogs.test.mjs).
    t.diagnostic(
      `forcefullyCrashRenderer reported "${d.tabCrashed.reason}"; events in order: ${d.tabCrashed.fired.join(", ")}`,
    );
    assert.equal(d.tabCrashed.arrived, true);
    assert.equal(d.tabCrashed.held, true, "the page was held until its renderer went");
    assert.notEqual(d.tabCrashed.reason, "not reported", "render-process-gone fired");
    assert.equal(d.tabCrashed.closed, true);
    assert.equal(d.tabCrashed.closedEvents, 1);
    assert.equal(d.tabCrashed.late, false);
    assert.deepEqual(d.tabCrashed.replies, [
      { type: "confirm", message: "crashing?", success: false, text: "" },
    ]);
    assert.equal(d.tabCrashed.view, true, "the tab is still there, with its failed page");
    assert.equal(d.tabCrashed.state, "failed");
    assert.equal(d.tabCrashed.value, false);

    // A page closed to save memory (given up by the cap), loaded again behind its last view, whose script alerts as it loads (merged with the
    // lifecycle of the views): the tab is on show and held back, so the dialog is shown, holds the page (it cannot reach dom-ready, so the
    // page is still being brought back), and the pane's answer lets the load go on. Stop on the same reload, with the card up, answers the
    // page once and takes the card down, and the tab is the closed page again.
    const closedPage = d.closedPage;
    assert.deepEqual(d.errors ?? [], [], "no scene threw");
    assert.deepEqual(
      closedPage.evicted,
      [true, true],
      `the cap gave both pages up after ${closedPage.fillers} others`,
    );
    assert.deepEqual(closedPage.noViews, [true, true]);
    assert.equal(closedPage.one.arrived, true, "the loading page's dialog reached the pane");
    assert.equal(closedPage.one.held, true, "and holds the page");
    assert.equal(
      closedPage.one.still,
      true,
      "which is still being brought back: no dom-ready while the dialog is held",
    );
    assert.equal(closedPage.one.message, "hi from the page");
    assert.equal(closedPage.one.answer.taken, true);
    assert.equal(
      closedPage.one.back,
      true,
      "the answer let the load go on to dom-ready: the page is back",
    );
    assert.equal(closedPage.one.loaded, true);
    assert.deepEqual(closedPage.one.replies, [
      { type: "alert", message: "hi from the page", success: true, text: "" },
    ]);
    assert.equal(closedPage.two.arrived, true);
    assert.equal(closedPage.two.held, true);
    assert.equal(closedPage.two.still, true);
    assert.equal(closedPage.two.closedEvent, true, "Stop took the card down");
    assert.equal(closedPage.two.closedEvents, 1);
    assert.equal(closedPage.two.late, false, "a late answer is not taken");
    assert.deepEqual(
      closedPage.two.replies,
      [{ type: "alert", message: "hi from the page", success: true, text: "" }],
      "the page was answered once, quietly (an alert returns), before its view went",
    );
    assert.deepEqual(closedPage.two.state, { evicted: true, reviving: false });
    assert.equal(closedPage.two.view, false);

    // Never native: no message box was asked for in the whole run, every dialog reached JAI's listener in the shape Electron 45.5 gives it,
    // and the keyboard was asked for once for each card shown and never for a quiet answer.
    assert.deepEqual(d.boxes, { showMessageBox: 0, showMessageBoxSync: 0, showErrorBox: 0 });
    assert.equal(d.hooksEnd.unknown, 0, "the dialog recorder stayed in place");
    assert.ok(d.pageDialogs > d.askedTotal, "quiet answers reached JAI's listener too");
    assert.deepEqual(
      d.pageDialogShapes.map((shape) => JSON.parse(shape)),
      [{ callback: "function", keys: ["defaultPromptText", "dialogType", "frame", "messageText"] }],
    );
    assert.equal(d.gives, d.askedTotal, "the app's page was asked for the keyboard once per card");
  },
);
