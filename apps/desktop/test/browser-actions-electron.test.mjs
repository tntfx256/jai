import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { root, runElectron, skipReason } from "./fixtures/run-electron.mjs";

// The agent driver's actions against real Electron: click, type, fill and press act on real pages of the local test site
// (test/fixtures/browser-site) through the real browser manager and its port, the real view host, the real CDP session and the real
// accessibility tree. The views live in a never-shown holder window, as in the app; one scenario shows a tab in a transparent window
// and scales it, as the pane will, through the manager's own viewport call. Nothing here shows a window or takes the keyboard
// (test/fixtures/electron-background.cjs).
//
// What a run found (Electron 45.5.0, macOS) and the code answers:
//   - window.print() freezes the page's renderer (the click, executeJavaScript and every CDP command stop answering) and starts the
//     print machinery. The session replaces window.print in the page's own world, before the page's scripts run; with it the click
//     returns at once, the page answers, and no print process starts (scenario "print").
//   - A view whose compositor is hidden produced frames only now and then: the first PageDown moved the page 33 px in 500 ms. The
//     manager never hides an agent's view: it stays visible inside the holder window, and the PageDown scenario runs on that path.
test(
  "the agent driver acts on real pages: forms, selects, files, dialogs, prompt, print, pop-ups, passwords, focus, PageDown, stale refs, stopping, a pane of the page's own size",
  { skip: skipReason, timeout: 240_000 },
  async (t) => {
    const { result: r } = await runElectron({
      main: join(root, "test", "fixtures", "browser-actions-main.cjs"),
      bundles: {
        "browser.cjs": "src/browser.ts",
        "driver.cjs": "src/browser-driver.ts",
        "cdp.cjs": "src/browser-cdp.ts",
        "host.cjs": "src/browser-host.ts",
      },
      timeoutMs: 230_000,
    });
    assert.equal(r.error, undefined, r.error);
    assert.equal(r.runtimeEnable, false, "Runtime.enable was never sent");
    t.diagnostic(
      `ready ${r.readyMs} ms, scenarios ${r.scenariosMs} ms, ${r.commandsTotal} commands; ` +
        `form: fill ${r.form.fill.ms} ms, select ${r.form.select.ms} ms, click ${r.form.agree.ms} ms, submit ${r.form.send.ms} ms; ` +
        `PageDown ${r.lazy.presses.map((p) => p.ms).join("/")} ms; alert ${r.dialogs.alert.ms} ms, confirm ${r.dialogs.confirm.ms} ms; ` +
        `print click ${r.print.click.ms} ms; prompt click ${r.prompt.click.ms} ms; stale click gone ${r.stale.staleClick.ms} ms; ` +
        `sized clicks ${[r.scaled.five, r.scaled.one, r.scaled.nine, r.scaled.seven, r.scaled.eight].map((c) => c.ms).join("/")} ms`,
    );

    t.diagnostic(
      `pop-ups: blank ${r.popups.blank.outcome} | timed read ${r.popups.timedRead.outcome} | no address ${r.popups.noAddress.outcome} | ` +
        `post ${r.popups.post.outcome} (${r.popups.posts} POSTs reached the server); ` +
        `prompt() log ${JSON.stringify(r.prompt.log)}, ${r.prompt.click.ms} ms`,
    );

    // A form: typed, chosen, ticked and submitted, and the page's own log says what it received.
    const form = r.form;
    assert.equal(form.fill.outcome, "filled 2 fields (1, 2) · same page");
    assert.match(
      form.fill.body,
      /\[1 textbox "Name" value="Ada" required\].*\[2 textbox "Email" value="ada@example.com"\]/,
    );
    assert.equal(form.select.outcome, 'chose "Turkey" in [4 combobox "Country"] · same page');
    assert.match(form.select.body, /value="Turkey"/);
    assert.match(form.agree.body, /\[5 checkbox "I agree" checked\]/);
    assert.match(form.pro.body, /\[7 radio "Pro" checked\]/);
    assert.equal(
      form.log,
      "submitted:name=Ada&email=ada%40example.com&pw=&country=Turkey&agree=on&plan=pro&msg=Hello+there",
    );
    assert.match(form.send.body, /\+ submitted:name=Ada/);
    // Enter after the last field submits the form (a typed character, not a bare key).
    assert.equal(form.submit.outcome, "filled 2 fields (1, 2) and pressed Enter · same page");
    assert.match(form.submitLog, /^submitted:name=Grace&email=grace%40example\.com/);
    assert.match(form.typeSubmitLog, /^submitted:name=Linus&/);
    for (const step of [form.fill, form.select, form.agree, form.pro, form.message, form.send]) {
      assert.ok(step.ms >= 500 && step.ms < 4_000, `${step.outcome}: ${step.ms} ms`);
    }

    // Refusals: a select is not clicked (no native menu), a covered and a disabled button are not clicked, and none of them sent input.
    assert.match(
      form.country.outcome,
      /^click 4 failed: \[4 combobox "Country"\] is a select list.*use type with its number/,
    );
    assert.equal(form.countryInput, 0);
    assert.match(
      form.covered.outcome,
      /is covered by "div#cover \\"cover\\""; close what is in the way/,
    );
    assert.match(form.disabled.outcome, /is disabled; do what enables it first/);
    assert.equal(form.coveredInput, 0);
    assert.match(
      form.password.outcome,
      /is a password field, or may be one \(detection is best effort/,
    );
    assert.equal(form.passwordValue, "");
    assert.equal(form.clicked, '{"agree":true,"country":"Turkey"}');

    // PageDown: the page moves a page each time (or to its end) and the lazy list grows as the end is reached; no press does nothing.
    const lazy = r.lazy;
    assert.equal(lazy.before, 20);
    for (const [i, press] of lazy.presses.entries()) {
      assert.equal(press.outcome, "pressed PageDown · same page", String(i));
      assert.ok(press.scrolled >= 400, `press ${i + 1} moved the page ${press.scrolled} px`);
      assert.ok(press.ms < 2_000, `press ${i + 1} took ${press.ms} ms`);
    }
    const counts = lazy.presses.map((p) => p.items);
    assert.deepEqual(
      counts,
      [...counts].sort((a, b) => a - b),
    );
    assert.ok(counts.at(-1) >= 60, `the list grew to ${counts.at(-1)} items`);
    assert.ok(counts[0] >= 40, "the first PageDown reached the end of the list and grew it");
    assert.ok(lazy.endScrollY > 0, "End scrolled to the end");
    assert.equal(lazy.homeScrollY, 0, "Home scrolled back to the top");

    // Stale refs: the counter keeps its ref across a change of its text; a re-rendered list's old refs are gone and the answer carries
    // the page; what the person did to the page shows in the next delta, and a person's navigation makes every ref gone.
    const stale = r.stale;
    assert.equal(stale.counter.body, '~ [6 button "Counter 1"]');
    assert.match(stale.rerender.status, /full$/);
    assert.match(stale.rerender.body, /\[10 button "Item C \(new\)"\]/);
    for (const gone of [stale.staleClick, stale.staleType]) {
      assert.equal(gone.isError, true);
      assert.match(
        gone.outcome,
        /^(click|type) 2 failed: \[2 button "Item B"\] is gone \(the page changed\); fresh page below$/,
      );
      assert.match(gone.body, /\[9 button "Item B"\]/);
    }
    assert.match(stale.neverShown.outcome, /no element 9999 has been shown/);
    assert.match(stale.personChange.body, /\+ - \[11 button "Extra \d+"\]/);
    assert.match(stale.personMoved.outcome, /^click 5 failed: \[5 button "Add one"\] is gone/);
    assert.match(stale.personMoved.body, /^# Contact/);
    assert.equal(stale.personMoved.url.endsWith("/form.html"), true);

    // Forged text in the page cannot pass for ours in what an action returns.
    const everything = [r.forge.outcome, r.forge.body, r.forge.title, r.forge.open].join("\n");
    assert.doesNotMatch(everything, /(?<!\\)\[(99|100|101|102|103|104|105) /);
    assert.equal(r.forge.outcome.split("\n").length, 1);
    assert.match(r.forge.outcome, /^clicked \[1 button "x\\"\] \\\[102 button/);
    for (const line of [...r.forge.body.split("\n"), ...r.forge.open.split("\n")])
      assert.doesNotMatch(line, /^>/);

    // Dialogs: an alert and a confirm are answered, said, and do not hang the click.
    assert.match(r.dialogs.alert.outcome, /alert dialog "hello alert" accepted$/);
    assert.match(r.dialogs.confirm.outcome, /confirm dialog "Delete everything\?" dismissed$/);
    assert.equal(r.dialogs.log, " after-alert confirm=false");
    assert.ok(r.dialogs.alert.ms < 6_000 && r.dialogs.confirm.ms < 6_000);
    // And no native message box opened for either: Electron answered each at once (the agent's view has `disableDialogs`), the
    // message box it would have used was never asked for, and its own listener answers a dialog of its own the same way.
    assert.equal(r.dialogs.control.hooks.unknown, 0, "the dialog recorder is in place");
    assert.deepEqual(
      r.dialogs.native.map((d) => [d.owner, d.type, d.suppressed]),
      [
        ["agent", "alert", true],
        ["agent", "confirm", true],
      ],
    );
    assert.equal(r.dialogs.boxes, 0, "a page's dialog asked Electron for a message box");
    assert.deepEqual(r.dialogs.direct, [false, ""]);
    assert.equal(r.dialogs.boxesAfterDirect, 0);
    // The control: a person's own tab has no such preference, so Electron's dialog path would open the message box for it. JAI's own
    // listener is on that path instead (the harness found exactly one, with the host's marker, and the host not in its quiet-only
    // fallback), and the tab is shown in no pane: the page's confirm() is answered quietly, at once, nothing is drawn, and the message
    // box that Electron would have used was never asked for.
    assert.equal(r.dialogs.control.hooksAfter.unknown, 0, "the dialog recorder is in place");
    assert.equal(
      r.dialogs.control.hooksAfter.jai >= 1,
      true,
      "the person's view has JAI's listener",
    );
    assert.equal(r.dialogs.control.answer, false);
    assert.ok(r.dialogs.control.ms < 1_000, `${r.dialogs.control.ms} ms`);
    assert.deepEqual(
      r.dialogs.control.reached.map((d) => [d.owner, d.type, d.message, d.callback]),
      [["user", "confirm", "control: own tab", "function"]],
    );
    assert.deepEqual(r.dialogs.control.reached[0].keys, [
      "defaultPromptText",
      "dialogType",
      "frame",
      "messageText",
    ]);
    assert.equal(r.dialogs.control.drawn, 0, "nothing was sent to the pane");
    assert.equal(r.dialogs.control.boxes, 0, "a person's page dialog asked for a message box");

    // Files: a file input is refused without any input; a button that opens a chooser is intercepted, here and on another site.
    assert.match(
      r.files.fileInput.outcome,
      /^click 1 failed: .*opens a file chooser; use upload with the number of the file field and the paths of the files/,
    );
    assert.equal(r.files.fileInputInput, 0);
    for (const step of [r.files.opener, r.files.crossOpener])
      assert.match(
        step.outcome,
        /a file chooser was requested and not opened: to give it files, use upload on what opened it; or the user can choose in this tab$/,
      );
    assert.match(r.files.cross, /^http:\/\/localhost:/);
    assert.equal(r.files.answers, 2);
    assert.equal(r.files.crossAnswers, 2);

    // window.print(): replaced in the page; the click returns, the page answers, no print process.
    assert.equal(r.print.log, "printed");
    assert.equal(r.print.click.isError, undefined);
    assert.ok(r.print.click.ms < 2_000, `${r.print.click.ms} ms`);
    assert.equal(r.print.printProcesses, 0);

    // Rich text: typed, replaced, cleared.
    const rich = r.contenteditable;
    assert.equal(rich.text, "Hello rich world");
    assert.equal(rich.count, "16");
    assert.equal(rich.plainText, "plain");
    assert.equal(rich.clearedText, "");
    assert.match(rich.typed.outcome, /^typed "Hello rich world" into \[1 textbox "Notes"\]/);

    // A combobox drawn as a div around an input (Toptal's Company field, 8 December 2026): the text goes into the input inside it,
    // which keeps the focus, the page offers its options, and one is chosen with a click. Two inputs in one box are still refused.
    const combo = r.combobox;
    assert.equal(combo.typed.isError, undefined, combo.typed.outcome);
    assert.match(
      combo.typed.outcome,
      /^typed "confid" into \[\d+ combobox "Company"[^\]]*\] · typed into the text field inside \[\d+ combobox "Company"/,
    );
    assert.equal(combo.value, "confid");
    assert.equal(combo.focused, "company-input");
    assert.ok(combo.option, combo.typed.body);
    assert.equal(combo.chosen, "Confidential client");
    assert.equal(combo.range.isError, true);
    assert.match(combo.range.outcome, /is not a field that takes text \("div"\)/);
    assert.equal(combo.rangeValues, "|");
    // A password field inside a combobox makes the box a password when the page is read, so it stays refused after the page's own
    // button shows it as plain text; nothing is typed.
    assert.match(combo.secretBody ?? "", /password/, combo.secretBody);
    assert.equal(combo.secret.isError, true);
    assert.match(combo.secret.outcome, /is a password field, or may be one/);
    assert.equal(combo.secretValue, "");
    // A hidden input inside a button gets nothing: a button doesn't take text, and the input is not one anyone sees.
    assert.equal(combo.pick.isError, true);
    assert.match(combo.pick.outcome, /is not a field that takes text/);
    assert.equal(combo.sneakValue, "");
    // A combobox around a read-only input keeps the old answer, which says to click it.
    assert.equal(combo.plan.isError, true);
    assert.match(combo.plan.outcome, /is not a field that takes text \("div"\); use click/);
    assert.equal(combo.planValue, "Basic");

    // Passwords: refused before and after the page's own button turns two of them into text fields; nothing leaks; the page's values
    // are the ones it started with; an ordinary field is cleared and typed into.
    const password = r.password;
    for (const step of [...Object.values(password.before), ...Object.values(password.after)]) {
      assert.equal(step.isError, true);
      assert.match(
        step.outcome,
        /password field, or may be one \(detection is best effort and a page can disguise a field\): refused/,
      );
    }
    assert.match(password.shown, /text:hunter2/);
    assert.equal(password.values, "me@example.com|hunter2|correct horse|1234|swordfish|neo");
    assert.deepEqual(password.leaked, []);
    assert.equal(password.cleared, "");
    assert.equal(password.nickValue, "trinity");
    // A field made a password after the page was read: refused by the check in the page, and still refused when it is text again.
    for (const step of [password.disguised, password.disguisedAgain])
      assert.match(
        step.outcome,
        /^type 6 failed: \[6 textbox "Nickname"\] is a password field, or may be one/,
      );
    assert.equal(password.disguisedValue, "trinity");

    // The focus: a field that moves the focus is not typed into, and nothing was sent.
    assert.match(
      r.steal.typed.outcome,
      /^type 1 failed: the page moved the focus away from \[1 textbox "Thief"\]/,
    );
    assert.equal(r.steal.values, "|");
    assert.equal(r.steal.input, 0);

    // Stopping: nothing is sent after the signal fires, and nothing at all when it has fired before the call.
    assert.equal(r.abort.outcome, "AbortError");
    assert.equal(r.abort.sentAfterAbort, 0);
    assert.ok(r.abort.ms < 1_200, `${r.abort.ms} ms`);
    assert.equal(r.abort.second, "AbortError");
    assert.equal(r.abort.sentWhenPreAborted, 0);

    // Disabled by an ancestor: refused though the element's own flag says no, and the closed option is not chosen.
    assert.match(
      r.disabled.button.outcome,
      /^click \d+ failed: \[\d+ button "Button in fieldset"\] is disabled/,
    );
    assert.match(
      r.disabled.input.outcome,
      /^type \d+ failed: \[\d+ textbox "In fieldset"\] is disabled/,
    );
    assert.match(
      r.disabled.peru.outcome,
      /^type \d+ failed: \[\d+ combobox "Country"\] is disabled/,
    );
    assert.equal(r.disabled.valueAfterPeru, "Austria");
    assert.match(r.disabled.austria.outcome, /^chose "Austria" in /);
    assert.equal(r.disabled.input_events, 0);

    // Pop-ups: a link to a new tab and window.open load in the agent's tab, as a full snapshot, and the outcome says in the agent's words
    // that the page was replaced and its element numbers are gone; a pop-up from a timer is told by the next call; a window with no
    // address is blocked and a form that POSTs into a new window is refused, both with the page and its numbers kept. No window and no
    // view is made, no POST reaches the server, and the pane's own notices keep the person's words.
    const pop = r.popups;
    const host = "127\\.0\\.0\\.1:\\d+";
    const replaced = `a pop-up replaced this page \\(from ${host}\\); earlier element numbers are gone`;
    for (const [step, page, heading] of [
      [pop.blank, "/form.html", /^# Contact/],
      [pop.winopen, "/dialogs.html", /^# Dialogs/],
    ]) {
      assert.equal(step.isError, undefined, step.outcome);
      assert.match(
        step.outcome,
        new RegExp(`^clicked \\[\\d+ (link|button) "[^"]+"\\] · navigated · ${replaced}$`),
      );
      assert.match(step.status, /^loaded · \d+ elements · full$/);
      assert.ok(step.url.endsWith(page), step.url);
      assert.match(step.body, heading);
    }
    assert.equal(pop.blankOldRef.isError, true);
    assert.match(
      pop.blankOldRef.outcome,
      /^click \d+ failed: \[\d+ button "window\.open"\] is gone \(the page changed\)/,
    );
    assert.match(pop.blankOldRef.body, /^# Contact/);
    assert.match(
      pop.timedClick.outcome,
      /^clicked \[\d+ button "window\.open in 1\.5 seconds"\] · same page$/,
    );
    assert.ok(
      pop.timedUrlAtClick.endsWith("/popup.html"),
      "the pop-up had not opened when the click returned",
    );
    assert.equal(pop.timedLoaded, true, "the pop-up opened from its timer and loaded");
    assert.match(pop.timedRead.outcome, new RegExp(`^read · before this call: ${replaced}$`));
    assert.ok(pop.timedRead.url.endsWith("/grid.html"), pop.timedRead.url);
    assert.match(pop.timedRead.status, /^loaded · 9 elements · full$/);
    assert.match(pop.timedRead.body, /\[\d+ button "One"\]/);
    assert.equal(pop.timedReadAgain.outcome, "read", "told once");
    assert.match(
      pop.noAddress.outcome,
      /^clicked \[\d+ button "window\.open with no address"\] · same page · a page tried to open a window without a web address; it was blocked \(the page is unchanged\)$/,
    );
    assert.ok(pop.noAddressUrl.endsWith("/popup.html"), pop.noAddressUrl);
    assert.match(
      pop.post.outcome,
      /^clicked \[\d+ button "Send by POST to a new window"\] · same page · a form tried to open its result in a new window with POST; that is not supported \(the page is unchanged\)$/,
    );
    assert.ok(pop.postUrl.endsWith("/popup.html"), pop.postUrl);
    assert.equal(pop.posts, 0, "no POST reached the server");
    // The page is the same one: its numbers still name its elements.
    assert.equal(pop.postRead.outcome, "read");
    const sameNumbers = (body) =>
      [...body.matchAll(/\[(\d+) (link|button) "([^"]+)"/g)].map((m) => m.slice(1).join(" "));
    assert.deepEqual(sameNumbers(pop.postRead.body), sameNumbers(pop.fourth));
    assert.deepEqual(pop.after, pop.before, "no window and no view was made");
    assert.deepEqual(
      pop.paneNotices.map(([owner, kind, text]) => [
        owner,
        kind,
        text.replace(/127\.0\.0\.1:\d+/, "HOST"),
      ]),
      [
        ["agent", "popup", "A pop-up from HOST opened in this tab."],
        ["agent", "popup", "A pop-up from HOST opened in this tab."],
        ["agent", "popup", "A pop-up from HOST opened in this tab."],
        ["agent", "popup", "A page tried to open a window. JAI Browser blocked it."],
        [
          "agent",
          "popup",
          "A form tried to open its result in a new window. JAI Browser can’t do that, so the page was left as it is.",
        ],
      ],
    );

    // prompt(): not supported by Electron (the page's own try/catch gets what it throws); the click returns at once, the page goes on
    // (its dialogs still work), and no native window was asked for.
    const prompt = r.prompt;
    assert.equal(prompt.click.isError, undefined, prompt.click.outcome);
    assert.ok(prompt.click.ms < 2_000, `${prompt.click.ms} ms`);
    assert.match(prompt.log, /^ prompt-threw=.*not supported.* after-prompt$/, prompt.log);
    assert.equal(prompt.uncaught, "[]", "the page caught it itself");
    assert.deepEqual(prompt.native, [], "no dialog reached Electron's dialog path");
    assert.equal(prompt.boxes, 0, "no native message box was asked for");
    assert.equal(prompt.read.isError, undefined);
    assert.match(prompt.alert.outcome, /alert dialog "hello alert" accepted$/);

    // The pane: the page is laid out at the pane's own size, unscaled; every click lands on the element it was for, also while the pane
    // is resized, and after the page is hidden again (it keeps its size there).
    const scaled = r.scaled;
    assert.equal(
      scaled.defaultViewport,
      "1280x800",
      "a view no pane has shown is laid out at the default",
    );
    assert.deepEqual(scaled.overridesSent, [
      { width: 1000, height: 700, deviceScaleFactor: 0, mobile: false, scale: 1 },
    ]);
    assert.equal(scaled.viewport, "1000x700");
    assert.equal(scaled.afterFive, "clicked 5");
    assert.equal(scaled.afterNine, "clicked 5,1,9");
    // The still has the pane's size (in device pixels) and the page in it.
    assert.ok(scaled.still, "a still was taken");
    assert.deepEqual(
      [scaled.still.size.width / scaled.still.scale, scaled.still.size.height / scaled.still.scale],
      [1000, 700],
    );
    assert.ok(scaled.still.dark > 200, `the page's content is in the still (${scaled.still.dark})`);
    // The three events of the click that overlapped the resize were sent whole, at one point (the middle of "Three": 880, 50).
    assert.equal(scaled.afterThree, "clicked 5,1,9,3");
    assert.deepEqual(
      scaled.mouse.map((m) => m[0]),
      ["mouseMoved", "mousePressed", "mouseReleased"],
    );
    assert.deepEqual([...new Set(scaled.mouse.map((m) => m[1] + "," + m[2]))], ["880,50"]);
    assert.deepEqual(scaled.overrides, [[960, 640, 1]]);
    assert.equal(scaled.afterResize, "960x640");
    assert.equal(scaled.seven.isError, undefined, scaled.seven.outcome);
    assert.equal(scaled.read.isError, undefined);
    assert.equal(scaled.hiddenViewport, "960x640", "kept in the holder: not laid out again");
    assert.equal(scaled.final, "clicked 5,1,9,3,7,8");
    // A view of 1500x900 in the holder: the holder is at least that large, the page is laid out at it, and its capture is not clipped.
    assert.deepEqual(scaled.holder.bounds, { x: 0, y: 0, width: 1500, height: 900 });
    assert.equal(scaled.holder.viewport, "1500x900");
    assert.deepEqual(scaled.holder.overridesAfter, [[1500, 900]]);
    assert.ok(
      scaled.holder.contentSize.some(([w, h]) => w >= 1500 && h >= 900),
      JSON.stringify(scaled.holder.contentSize),
    );
    assert.ok(
      scaled.holder.size.width >= 1500 && scaled.holder.size.height >= 900,
      JSON.stringify(scaled.holder.size),
    );
    assert.ok(
      scaled.holder.darkInLog > 20,
      `the page paints to its bottom (${scaled.holder.darkInLog})`,
    );
  },
);
