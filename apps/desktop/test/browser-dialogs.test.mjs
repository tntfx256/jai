import test from "node:test";
import assert from "node:assert/strict";
import {
  COVERS,
  MAX_HELD,
  MESSAGE_CHARS,
  cleanMessage,
  createTabDialogs,
  decide,
  label,
  quietAnswer,
  tabShown,
} from "../src/browser-dialogs.ts";

// What the app does with a page's alert() and confirm() in a person's tab: the rules only, over fake callbacks (docs/browser-dialogs-plan.md §3).

/** One tab's dialogs, with what the pane was told and every answer the pages got recorded in order. */
function tab() {
  const told = [];
  const dialogs = createTabDialogs({
    show: (dialog) => told.push(["show", dialog]),
    close: (id) => told.push(["close", id]),
    update: (id, repeat) => told.push(["update", id, repeat]),
  });
  const answers = [];
  const raw = (type = "confirm", extra = {}) => ({
    type,
    message: `${type}?`,
    origin: "https://ferries.example",
    embedded: false,
    ...extra,
  });
  let generation = 1;
  /** Raises a dialog; `mode` is what `decide` would say. */
  const raise = (type, mode, extra = {}, page = generation) => {
    const index = answers.length;
    answers.push(null);
    const result = dialogs.raise(raw(type, extra), { mode, generation: page }, (success, text) => {
      assert.equal(answers[index], null, "a page was answered twice");
      answers[index] = [success, text];
    });
    return { ...result, index };
  };
  return {
    dialogs,
    told,
    answers,
    raise,
    page: (next) => (generation = next),
    shown: () => told.filter(([kind]) => kind === "show").map(([, dialog]) => dialog),
    closed: () => told.filter(([kind]) => kind === "close").map(([, id]) => id),
    /** The pane was told these dialogs now offer, or no longer offer, the checkbox: [id, repeat] in order. */
    updated: () => told.filter(([kind]) => kind === "update").map(([, id, repeat]) => [id, repeat]),
  };
}

/* ---------- Quiet answers ---------- */

test("a hidden tab answers at once: an alert returns, a confirm is false, a prompt is not accepted", () => {
  const t = tab();
  assert.deepEqual(t.raise("alert", "hidden").kind, "answered");
  t.raise("confirm", "hidden");
  t.raise("prompt", "hidden");
  assert.deepEqual(t.answers, [
    [true, ""],
    [false, ""],
    [false, ""],
  ]);
  assert.deepEqual(t.told, [], "nothing is sent to the pane");
  assert.equal(t.dialogs.held(), 0);
  assert.deepEqual(quietAnswer("alert"), [true, ""]);
  assert.deepEqual(quietAnswer("confirm"), [false, ""]);
});

test("a prompt that does reach the module is answered at once even in a shown tab", () => {
  const t = tab();
  assert.equal(t.raise("prompt", "shown").kind, "answered");
  assert.deepEqual(t.answers, [[false, ""]]);
  assert.deepEqual(t.told, []);
});

/* ---------- Shown ---------- */

test("a shown tab sends the dialog to the pane and does not answer", () => {
  const t = tab();
  const { kind, id } = t.raise("confirm", "shown", { message: "Remove the sailing?" });
  assert.equal(kind, "shown");
  assert.deepEqual(t.answers, [null]);
  assert.deepEqual(t.shown(), [
    {
      id,
      type: "confirm",
      source: { host: "ferries.example" },
      message: "Remove the sailing?",
      repeat: false,
    },
  ]);
  assert.equal(t.dialogs.held(), 1);
});

test("the person's answer goes to the page once: OK is true, Cancel is false, an alert is always OK", () => {
  const t = tab();
  const ok = t.raise("confirm", "shown");
  assert.equal(t.dialogs.answer(ok.id, true, false), true);
  assert.deepEqual(t.answers[ok.index], [true, ""]);
  const cancel = t.raise("confirm", "shown");
  t.dialogs.answer(cancel.id, false, false);
  assert.deepEqual(t.answers[cancel.index], [false, ""]);
  const alert = t.raise("alert", "shown");
  t.dialogs.answer(alert.id, false, false);
  assert.deepEqual(t.answers[alert.index], [true, ""], "an alert has no Cancel");
  assert.equal(t.dialogs.held(), 0);
  assert.deepEqual(t.closed(), [], "the pane removes a dialog the person answered by itself");
});

test("an answer is taken once: a second, and one for a dialog that is not held, change nothing", () => {
  const t = tab();
  const { id, index } = t.raise("confirm", "shown");
  assert.equal(t.dialogs.answer(id, true, false), true);
  assert.equal(t.dialogs.answer(id, false, false), false);
  assert.equal(t.dialogs.answer("d0", true, false), false);
  assert.equal(t.dialogs.answer("", true, false), false);
  assert.deepEqual(t.answers[index], [true, ""]);
});

test("a reply that throws does not stop the rest from being answered", () => {
  const told = [];
  const dialogs = createTabDialogs({ show: (d) => told.push(d), close() {}, update() {} });
  const got = [];
  dialogs.raise(
    { type: "confirm", message: "a", origin: "https://a.example", embedded: false },
    { mode: "shown", generation: 1 },
    () => {
      throw new Error("the page is gone");
    },
  );
  dialogs.raise(
    { type: "confirm", message: "b", origin: "https://a.example", embedded: false },
    { mode: "shown", generation: 1 },
    (success) => got.push(success),
  );
  assert.doesNotThrow(() => dialogs.hidden());
  assert.deepEqual(got, [false]);
});

/* ---------- What covers the page at raise time ---------- */

test("at raise time only an app modal makes the person busy elsewhere", () => {
  const base = { tabShown: true, windowShown: true, firstLoad: false };
  assert.equal(decide({ ...base, cover: "modal" }), "hidden");
  for (const cover of ["none", "floating", "page-dialog"])
    assert.equal(
      decide({ ...base, cover }),
      "shown",
      `cover ${cover}: a toast or a menu, or the card left from the dialog just answered`,
    );
  assert.equal(decide({ ...base, tabShown: false, cover: "none" }), "hidden");
  assert.deepEqual([...COVERS], ["none", "page-dialog", "floating", "modal"]);
});

test("a tab is shown when the pane has room on this tab and the window is on screen", () => {
  const viewport = {
    chatId: "chat",
    tabId: "t1",
    rect: { width: 420, height: 300 },
    visible: true,
    cover: "none",
  };
  assert.equal(tabShown("chat", "t1", viewport, true), true);
  assert.equal(tabShown("chat", "t1", viewport, false), false, "the window is minimized or hidden");
  assert.equal(tabShown("other", "t9", viewport, true), false, "another chat's tab");
  assert.equal(
    tabShown("chat", "t1", { ...viewport, chatId: "other" }, true),
    false,
    "the pane shows another chat",
  );
  assert.equal(
    tabShown("chat", "t1", { ...viewport, tabId: "t2" }, true),
    false,
    "the pane shows another tab",
  );
  assert.equal(
    tabShown("chat", "t1", { ...viewport, visible: false }, true),
    false,
    "the pane is closed",
  );
  assert.equal(tabShown("chat", "t1", { ...viewport, rect: null }, true), false);
  assert.equal(
    tabShown("chat", "t1", { ...viewport, rect: { width: 0, height: 300 } }, true),
    false,
  );
  assert.equal(
    tabShown("chat", "t1", { ...viewport, rect: { width: 420, height: 0 } }, true),
    false,
  );
  for (const cover of COVERS)
    assert.equal(
      tabShown("chat", "t1", { ...viewport, cover }, true),
      true,
      `cover ${cover} does not say who looks`,
    );
});

test("a chat link's first load holds the dialog for the pane, but only while the window is on screen and no app modal is open", () => {
  const away = { tabShown: false, windowShown: true, cover: "none", firstLoad: true };
  assert.equal(decide(away), "wait");
  assert.equal(decide({ ...away, windowShown: false }), "hidden");
  assert.equal(decide({ ...away, cover: "modal" }), "hidden");
  assert.equal(decide({ ...away, firstLoad: false }), "hidden");
  assert.equal(decide({ ...away, cover: "floating" }), "wait");
});

/* ---------- The trap: a dialog that is up changes nothing about the next ---------- */

test("a second dialog raised just after the first was answered, with the card still the cover, is shown and offers the checkbox", () => {
  const t = tab();
  const first = t.raise("alert", "shown");
  t.dialogs.answer(first.id, true, false);
  // The pane's cover still says "page-dialog" for a frame: that is not a reason to hide the next dialog.
  const mode = decide({
    tabShown: true,
    windowShown: true,
    cover: "page-dialog",
    firstLoad: false,
  });
  const second = t.raise("confirm", mode);
  assert.equal(second.kind, "shown");
  assert.deepEqual(
    t.shown().map((dialog) => dialog.repeat),
    [false, true],
  );
  assert.deepEqual(t.answers[second.index], null);
});

/* ---------- Hiding ---------- */

test("hiding answers every held dialog quietly, once, and each one the pane was sent is closed", () => {
  const t = tab();
  const confirm = t.raise("confirm", "shown");
  const alert = t.raise("alert", "shown");
  t.dialogs.hidden();
  assert.deepEqual(t.answers, [
    [false, ""],
    [true, ""],
  ]);
  assert.deepEqual(t.closed(), [confirm.id, alert.id]);
  assert.equal(t.dialogs.held(), 0);
  t.dialogs.hidden();
  assert.deepEqual(t.closed().length, 2, "nothing is left to close");
  assert.equal(
    t.dialogs.answer(confirm.id, true, false),
    false,
    "the pane's late answer is ignored",
  );
  assert.deepEqual(t.answers, [
    [false, ""],
    [true, ""],
  ]);
});

/* ---------- The page going away (the Ending table) ---------- */

for (const kind of ["navigated", "cancelled", "crashed"]) {
  test(`${kind}: the held dialogs are answered quietly once and closed; a late answer from the pane is ignored`, () => {
    const t = tab();
    const confirm = t.raise("confirm", "shown");
    const alert = t.raise("alert", "shown");
    t.dialogs.ended(kind);
    assert.deepEqual(t.answers, [
      [false, ""],
      [true, ""],
    ]);
    assert.deepEqual(t.closed(), [confirm.id, alert.id]);
    assert.equal(t.dialogs.answer(confirm.id, true, false), false);
    t.dialogs.ended(kind);
    t.dialogs.hidden();
    assert.deepEqual(t.answers, [
      [false, ""],
      [true, ""],
    ]);
  });
}

test("destroyed: the dialog closes and the page is not answered (there is no page), and nothing is answered later either", () => {
  const t = tab();
  const confirm = t.raise("confirm", "shown");
  t.dialogs.ended("destroyed");
  assert.deepEqual(t.answers, [null], "no answer");
  assert.deepEqual(t.closed(), [confirm.id]);
  assert.equal(t.dialogs.answer(confirm.id, true, false), false);
  t.dialogs.hidden();
  t.dialogs.ended("navigated");
  assert.deepEqual(t.answers, [null], "not by anything that comes after");
});

/* ---------- Held for the pane (a chat link's first load) ---------- */

test("a dialog held for the pane is not sent until the pane shows the tab, then it is shown in order and counted", () => {
  const t = tab();
  const a = t.raise("confirm", "wait");
  const b = t.raise("alert", "wait");
  assert.deepEqual([a.kind, b.kind], ["waiting", "waiting"]);
  assert.equal(t.dialogs.waiting(), 2);
  assert.deepEqual(t.told, [], "the pane has heard nothing");
  t.dialogs.show();
  assert.deepEqual(
    t.shown().map((dialog) => [dialog.id, dialog.repeat]),
    [
      [a.id, false],
      [b.id, true],
    ],
  );
  assert.equal(t.dialogs.waiting(), 0);
  assert.deepEqual(t.answers, [null, null]);
});

test("the end of the wait answers quietly and the pane never hears of the dialog, one dialog at a time", () => {
  const t = tab();
  const a = t.raise("confirm", "wait");
  t.raise("alert", "wait");
  t.dialogs.expire(a.id);
  assert.deepEqual(t.answers, [[false, ""], null]);
  t.dialogs.expire(a.id);
  t.dialogs.expire("nobody");
  assert.deepEqual(t.answers, [[false, ""], null]);
  t.dialogs.expireAll();
  assert.deepEqual(t.answers, [
    [false, ""],
    [true, ""],
  ]);
  assert.deepEqual(t.told, [], "no `show` and no `close`: the pane was never told");
  assert.equal(t.dialogs.held(), 0);
});

test("a dialog held for the pane is not one the person can answer, and a wait that ends does not count as an ask", () => {
  const t = tab();
  const waiting = t.raise("confirm", "wait");
  assert.equal(t.dialogs.answer(waiting.id, true, false), false);
  t.dialogs.expire(waiting.id);
  const next = t.raise("confirm", "shown");
  assert.equal(t.shown()[0].repeat, false, "the person never saw the first");
  assert.equal(next.kind, "shown");
});

test("the page going away answers dialogs that were held for the pane, with no close for the pane", () => {
  const t = tab();
  t.raise("confirm", "wait");
  t.dialogs.ended("navigated");
  assert.deepEqual(t.answers, [[false, ""]]);
  assert.deepEqual(t.told, []);
  const u = tab();
  u.raise("confirm", "wait");
  u.dialogs.hidden();
  assert.deepEqual(u.answers, [[false, ""]]);
});

/* ---------- The cap ---------- */

test("the checkbox is offered from the second dialog of a page on, and a new page starts the count again", () => {
  const t = tab();
  const first = t.raise("confirm", "shown");
  t.dialogs.answer(first.id, true, false);
  const second = t.raise("confirm", "shown");
  t.dialogs.answer(second.id, true, false);
  const third = t.raise("alert", "shown");
  t.dialogs.answer(third.id, true, false);
  assert.deepEqual(
    t.shown().map((dialog) => dialog.repeat),
    [false, true, true],
  );
  t.page(2);
  t.raise("confirm", "shown");
  assert.equal(t.shown().at(-1).repeat, false, "the next committed page");
  t.dialogs.newPage(3);
  t.raise("confirm", "shown", {}, 3);
  assert.equal(t.shown().at(-1).repeat, false, "newPage resets it as well");
});

test("quiet answers are not counted: the person was not asked", () => {
  const t = tab();
  t.raise("alert", "hidden");
  t.raise("alert", "hidden");
  t.raise("confirm", "shown");
  assert.equal(t.shown()[0].repeat, false);
});

test("the pane's own quiet answer answers the page as a hidden tab does, once, and the person was not asked: the next dialog offers no checkbox", () => {
  const t = tab();
  const confirm = t.raise("confirm", "shown");
  const alert = t.raise("alert", "shown");
  assert.deepEqual(
    t.shown().map((dialog) => dialog.repeat),
    [false, true],
  );
  assert.equal(t.dialogs.answerQuietly(confirm.id), true);
  assert.equal(t.dialogs.answerQuietly(alert.id), true);
  assert.deepEqual(t.answers[confirm.index], [false, ""], "a confirm is false");
  assert.deepEqual(t.answers[alert.index], [true, ""], "an alert returns");
  assert.equal(t.dialogs.held(), 0);
  assert.deepEqual(
    t.closed(),
    [],
    "the pane dropped them itself: no close is sent for its own answer",
  );
  // Once: neither answer is taken twice, and the person's answer to a dialog the pane answered is not taken.
  assert.equal(t.dialogs.answerQuietly(confirm.id), false);
  assert.equal(t.dialogs.answer(confirm.id, true, true), false);
  assert.deepEqual(t.answers[confirm.index], [false, ""]);
  // Neither dialog was one the person was asked: the page's next dialog is its first.
  t.raise("confirm", "shown");
  assert.equal(t.shown().at(-1).repeat, false);
});

test("the pane's own quiet answer takes back only its own ask: a dialog the person was asked still counts", () => {
  const t = tab();
  const asked = t.raise("confirm", "shown");
  const unseen = t.raise("confirm", "shown");
  t.dialogs.answer(asked.id, true, false);
  assert.equal(t.dialogs.answerQuietly(unseen.id), true);
  t.raise("confirm", "shown");
  assert.equal(t.shown().at(-1).repeat, true, "the first was asked");
});

test("a dialog the pane was sent after one answered quietly is marked as if that one had never been sent, and the pane is told", () => {
  const t = tab();
  const a = t.raise("confirm", "shown");
  const b = t.raise("confirm", "shown");
  const c = t.raise("confirm", "shown");
  assert.deepEqual(
    t.shown().map((dialog) => dialog.repeat),
    [false, true, true],
  );
  assert.equal(t.dialogs.answerQuietly(a.id), true);
  // B was "repeat" only because A was counted; C still follows B, which the person will be asked.
  assert.deepEqual(t.updated(), [[b.id, false]]);
  assert.deepEqual(t.closed(), [], "nothing is closed");
  // The checkbox B no longer offers is not one the person can use: ticking it stops nothing.
  assert.equal(t.dialogs.answer(b.id, false, true), true);
  assert.deepEqual(t.answers[b.index], [false, ""]);
  assert.equal(t.dialogs.held(), 1, "C is still held: B's stopMore was not offered, so not taken");
  assert.deepEqual(t.answers[c.index], null);
  // B was asked, so the page's next dialog offers it.
  t.raise("confirm", "shown");
  assert.equal(t.shown().at(-1).repeat, true);
});

test("an answered-quietly dialog leaves alone the marks that do not depend on it: the page was asked before, or the dialog came after", () => {
  // The page was asked once before (and the person answered): B is "repeat" with or without A.
  const t = tab();
  t.dialogs.answer(t.raise("confirm", "shown").id, true, false);
  const a = t.raise("confirm", "shown");
  t.raise("confirm", "shown");
  assert.equal(t.dialogs.answerQuietly(a.id), true);
  assert.deepEqual(t.updated(), []);
  // The first of two held dialogs is not touched by the quiet answer to the second.
  const u = tab();
  u.raise("confirm", "shown");
  const y = u.raise("confirm", "shown");
  assert.equal(u.dialogs.answerQuietly(y.id), true);
  assert.deepEqual(u.updated(), []);
  u.raise("confirm", "shown");
  assert.equal(
    u.shown().at(-1).repeat,
    true,
    "the first is still held, and the person was asked it",
  );
});

test("a dialog held for the pane is marked when it is sent, after a quiet answer took its ask back", () => {
  const t = tab();
  const a = t.raise("confirm", "shown");
  const waiting = t.raise("confirm", "wait");
  assert.equal(t.dialogs.answerQuietly(a.id), true);
  assert.deepEqual(t.updated(), [], "the pane never heard of it");
  t.dialogs.show();
  assert.equal(t.shown().at(-1).repeat, false, "nobody was asked before it");
  assert.equal(waiting.kind, "waiting");
});

test("the pane's own quiet answer is for a dialog the pane was sent: one held for the pane, an unknown id and one that is over change nothing", () => {
  const t = tab();
  const waiting = t.raise("confirm", "wait");
  assert.equal(t.dialogs.answerQuietly(waiting.id), false, "the pane never heard of it");
  assert.equal(t.dialogs.answerQuietly("d0"), false);
  assert.deepEqual(t.answers, [null]);
  t.dialogs.show();
  const shown = t.shown()[0];
  assert.equal(t.dialogs.answerQuietly(shown.id), true);
  const hidden = t.raise("confirm", "shown");
  t.dialogs.hidden();
  assert.equal(t.dialogs.answerQuietly(hidden.id), false, "answered already by the hide");
  assert.deepEqual(t.answers, [
    [false, ""],
    [false, ""],
  ]);
});

test("Don't allow more dialogs: the page's later dialogs, and the ones already held, are answered quietly until its next page", () => {
  const t = tab();
  const first = t.raise("confirm", "shown");
  t.dialogs.answer(first.id, true, false);
  const second = t.raise("confirm", "shown");
  const held = t.raise("alert", "shown");
  assert.equal(t.dialogs.answer(second.id, false, true), true);
  assert.deepEqual(t.answers[second.index], [false, ""], "this answer is the person's");
  assert.deepEqual(t.answers[held.index], [true, ""], "the dialog that was held answers quietly");
  assert.deepEqual(t.closed(), [held.id]);
  for (const mode of ["shown", "wait"]) {
    const later = t.raise("confirm", mode);
    assert.equal(later.kind, "answered", `${mode}: answered at once`);
    assert.deepEqual(t.answers[later.index], [false, ""]);
  }
  assert.equal(t.shown().length, 3, "the pane was sent no more");
  t.page(2);
  assert.equal(t.raise("confirm", "shown").kind, "shown", "the next page may ask");
});

test("Don't allow counts only for a dialog that offered it", () => {
  const t = tab();
  const first = t.raise("confirm", "shown");
  t.dialogs.answer(first.id, true, true);
  assert.equal(t.raise("confirm", "shown").kind, "shown", "the first dialog has no checkbox");
});

/* ---------- The queue ---------- */

test(`${MAX_HELD} dialogs are held at once, in order; the next is answered quietly`, () => {
  const t = tab();
  const held = Array.from({ length: MAX_HELD }, () => t.raise("confirm", "shown"));
  const over = t.raise("confirm", "shown");
  assert.equal(over.kind, "answered");
  assert.deepEqual(t.answers[over.index], [false, ""]);
  assert.deepEqual(
    t.shown().map((dialog) => dialog.id),
    held.map((dialog) => dialog.id),
  );
  // One answered leaves room for another.
  t.dialogs.answer(held[0].id, true, false);
  assert.equal(t.raise("confirm", "shown").kind, "shown");
  // Dialogs held for the pane take places too.
  const w = tab();
  for (let i = 0; i < MAX_HELD; i++) w.raise("confirm", "wait");
  assert.equal(w.raise("confirm", "wait").kind, "answered");
});

test("one answer does not reach another dialog", () => {
  const t = tab();
  const a = t.raise("confirm", "shown");
  const b = t.raise("confirm", "shown");
  t.dialogs.answer(b.id, true, false);
  assert.deepEqual(t.answers, [null, [true, ""]]);
  t.dialogs.answer(a.id, false, false);
  assert.deepEqual(t.answers, [
    [false, ""],
    [true, ""],
  ]);
});

/* ---------- Words ---------- */

test("the title names the frame's origin, and nothing the page wrote", () => {
  assert.deepEqual(label("https://ferries.example", false), { host: "ferries.example" });
  assert.deepEqual(label("https://departures.example", true), {
    host: "departures.example",
    embedded: true,
  });
  assert.deepEqual(label("http://ferries.example", false, true), {
    host: "ferries.example",
    insecure: true,
  });
  assert.deepEqual(label("http://localhost:3000", false, false), { host: "localhost:3000" });
  // An opaque origin, a sandboxed frame, a data: page and about:blank have no name.
  assert.deepEqual(label("null", false), {});
  assert.deepEqual(label("null", true), { embedded: true });
  assert.deepEqual(label("", false), {});
  // Not a web page's origin: no name, and "insecure" has no meaning without one.
  assert.deepEqual(label("file://", false, true), {});
  assert.deepEqual(label("chrome-extension://abcdef", false), {});
});

test("the host keeps its port and stays as the engine gives it: a punycode name is never decoded, a long one is never cut", () => {
  assert.deepEqual(label("https://xn--bcher-kva.example:8443", false), {
    host: "xn--bcher-kva.example:8443",
  });
  const long = "timetables.summer-schedules.ferry-operators-association.example";
  assert.deepEqual(label(`https://${long}`, false), { host: long });
});

test("a host with a name that looks like another is its own: nothing is stripped (www stays)", () => {
  assert.deepEqual(label("https://www.ferries.example", false), { host: "www.ferries.example" });
});

/* ---------- The message ---------- */

test("the message keeps its line breaks and loses control and direction-changing characters", () => {
  assert.equal(cleanMessage("a\nb\r\nc\rd"), "a\nb\nc\nd");
  assert.equal(cleanMessage("two\n\nparagraphs"), "two\n\nparagraphs");
  assert.equal(cleanMessage("tab\there"), "tab here");
  assert.equal(cleanMessage("bell\u0007and\u0000null"), "bell and null");
  // Right-to-left override and isolates, zero-width characters, the byte-order mark: nothing, not a blank.
  assert.equal(cleanMessage("pay‮fdp.exe"), "payfdp.exe");
  assert.equal(cleanMessage("a⁦b⁩c​d‏e﻿f"), "abcdef");
  assert.equal(
    cleanMessage("line separator paragraph\u0085next"),
    "line\nseparator\nparagraph\nnext",
  );
  assert.equal(cleanMessage("Ünïcödé — ✓ 日本語"), "Ünïcödé — ✓ 日本語");
});

test("markup stays text: the message is the page's, never HTML", () => {
  const html = '<b>bold</b> <img src=x onerror="alert(1)"> &amp; <script>1</script>';
  assert.equal(cleanMessage(html), html);
});

test("a message is cut at 1,000 characters with an ellipsis, by characters and not by bytes", () => {
  const exact = "x".repeat(MESSAGE_CHARS);
  assert.equal(cleanMessage(exact), exact);
  const cut = cleanMessage("x".repeat(MESSAGE_CHARS + 5));
  assert.equal([...cut].length, MESSAGE_CHARS);
  assert.equal(cut.endsWith("x…"), true);
  // An emoji is one character, so the cut never splits it.
  const emoji = cleanMessage("😀".repeat(MESSAGE_CHARS + 1));
  assert.equal([...emoji].length, MESSAGE_CHARS);
  assert.equal(emoji.endsWith("😀…"), true);
});

test("an empty message, and one of only blanks, is empty; a message that is not text is made into some", () => {
  assert.equal(cleanMessage(""), "");
  assert.equal(cleanMessage("   \n\t ​"), "");
  assert.equal(cleanMessage(undefined), "");
  assert.equal(cleanMessage(null), "");
  assert.equal(cleanMessage(42), "42");
});

test("what the pane is sent is cleaned and named: the page's words reach it as text", () => {
  const t = tab();
  t.raise("confirm", "shown", {
    message: "Delete‮ everything?\n<b>yes</b>",
    origin: "https://pay.example:444",
    embedded: true,
    insecure: false,
  });
  assert.deepEqual(t.shown()[0].source, { host: "pay.example:444", embedded: true });
  assert.equal(t.shown()[0].message, "Delete everything?\n<b>yes</b>");
});
