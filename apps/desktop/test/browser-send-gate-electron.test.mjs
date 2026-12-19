import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { root, runElectron, skipReason } from "./fixtures/run-electron.mjs";

// The send gate against real Electron (test/fixtures/browser-site/send-gate.html): a click on a mail compose box's Send, Enter in a chat
// box, Enter in a form whose submit is "Send message" and Enter on a focused Send button ask the gate and are held, and the page logs no
// send; Enter in a document editor and a search form goes on without asking. Nothing here shows a window or takes the keyboard.
test(
  "the send gate on a real page: what would send is held until the gate allows it, and the rest goes on",
  { skip: skipReason, timeout: 120_000 },
  async () => {
    const { result: r } = await runElectron({
      main: join(root, "test", "fixtures", "browser-send-gate-main.cjs"),
      bundles: {
        "browser.cjs": "src/browser.ts",
        "driver.cjs": "src/browser-driver.ts",
        "cdp.cjs": "src/browser-cdp.ts",
        "host.cjs": "src/browser-host.ts",
      },
      timeoutMs: 110_000,
    });
    assert.equal(r.error, undefined, r.error);
    // Mail: held and not sent; sent once the gate allows it.
    assert.match(
      r.mailHeld.outcome,
      /^click \d+ held: \[\d+ button "Send"\] would send a message or email; the user is asked$/,
    );
    assert.equal(r.mailHeld.asked.length, 1);
    assert.match(r.mailHeld.asked[0].url, /\/send-gate\.html$/);
    assert.deepEqual(r.mailHeld.sent, []);
    assert.match(r.mailAllowed.outcome, /^clicked \[\d+ button "Send"\]/);
    assert.deepEqual(r.mailAllowed.sent, ["mail"]);
    // Chat: the text is typed, Enter is held; pressing Enter there is held too.
    assert.equal(r.chatEnterHeld.isError, true);
    assert.match(r.chatEnterHeld.outcome, /Enter held: .* would send a message or email/);
    assert.equal(r.chatValue, "hi");
    assert.match(r.chatPressHeld.outcome, /^press Enter held: the focused element would send/);
    assert.deepEqual(r.chatPressHeld.sent, ["mail"]);
    // A document editor and a search form: Enter goes on, and the gate is not asked.
    assert.equal(r.docEnter.asked.length, 0, r.docEnter.outcome);
    assert.match(r.docEnter.outcome, /and pressed Enter/);
    assert.equal(r.searchEnter.asked.length, 0, r.searchEnter.outcome);
    assert.deepEqual(r.searchEnter.sent, ["mail", "searched"]);
    // A form whose submit is named for sending, and Enter on a focused Send button: held.
    assert.match(r.contactEnterHeld.outcome, /Enter held: .* would send a message or email/);
    assert.match(r.focusedSendHeld.outcome, /^press Enter held:/);
    assert.deepEqual(r.focusedSendHeld.sent, ["mail", "searched"]);
    // An upload aimed at a Send control, Schedule send, and Enter in a chat drawn in a shadow root: held, nothing sent.
    assert.match(r.uploadHeld.outcome, /^upload \d+ held: \[\d+ button "Send"\] would send/);
    assert.match(r.scheduleHeld.outcome, /^click \d+ held: \[\d+ menuitem "Schedule send"\]/);
    assert.match(r.shadowEnterHeld.outcome, /Enter held: .* would send a message or email/);
    assert.deepEqual(r.shadowEnterHeld.sent, ["mail", "searched"]);
    // A field whose typed text begins with "Send", and a search box named for messages: not sends, and the gate is not asked.
    assert.equal(r.subjectClick.asked.length, 0, r.subjectClick.outcome);
    assert.equal(r.searchMessages.asked.length, 0, r.searchMessages.outcome);
    assert.deepEqual(r.searchMessages.sent, ["mail", "searched", "msgsearch"]);
    assert.match(r.comboboxHeld.outcome, /Enter held: .* would send a message or email/);
    assert.deepEqual(r.comboboxHeld.sent, ["mail", "searched", "msgsearch"]);
  },
);
