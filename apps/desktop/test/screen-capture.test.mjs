import test from "node:test";
import assert from "node:assert/strict";
import {
  createScreenCapture,
  screenFileName,
  thumbnailSize,
  MAX_EDGE,
} from "../src/screen-capture.ts";

// A picture of the screen (docs/design/fullscreen-overlay.md): the whole display it is given, typed outcomes, a time limit on every wait.
const display = { id: 7, size: { width: 1440, height: 900 }, scaleFactor: 2 };
const picture = (width = 2048, height = 1280, bytes = [137, 80, 78, 71]) => ({
  isEmpty: () => false,
  toPNG: () => new Uint8Array(bytes),
  getSize: () => ({ width, height }),
});

function setup({ launch = "granted", now = launch, sources } = {}) {
  const state = { access: launch, requested: [], timers: [], delays: [], restored: 0, aside: 0 };
  /** Fires the live timer that was set for `ms`: the window's return (1.2 s), the picture's limit (30 s), macOS's question (60 s). */
  state.fire = (ms) => state.timers[state.delays.lastIndexOf(ms)]?.();
  const capture = createScreenCapture({
    access: () => state.access,
    sources:
      sources ??
      (async (size) => {
        state.requested.push(size);
        return [
          { display_id: "3", thumbnail: picture(10, 10) },
          { display_id: "7", thumbnail: picture(size.width, size.height) },
        ];
      }),
    now: () => new Date(2026, 11, 9, 14, 2, 30),
    // A timer that fires when the test says so.
    after: (fn, ms) => {
      state.timers.push(fn);
      state.delays.push(ms);
      return state.timers.length - 1;
    },
    cancel: (id) => {
      state.timers[id] = null;
    },
  });
  state.access = now;
  const aside = async () => {
    state.aside++;
    return () => state.restored++;
  };
  return { capture, state, aside };
}

test("with Screen Recording on, the picture is the whole display the pointer or the window is on, as a PNG", async () => {
  const { capture, state } = setup();
  const outcome = await capture.capture(display);
  assert.equal(outcome.kind, "ok");
  assert.deepEqual([...outcome.png], [137, 80, 78, 71]);
  assert.deepEqual([outcome.width, outcome.height], [2048, 1280]);
  assert.equal(outcome.at.getHours(), 14);
  // The display's pixels (2880 by 1800) brought down to the 2048 the engine takes without scaling it a second time.
  assert.deepEqual(state.requested, [{ width: 2048, height: 1280 }]);
});

test("the request is the display's own pixels, never scaled up, and never more than the long side the engine takes", () => {
  assert.deepEqual(thumbnailSize({ id: 1, size: { width: 1280, height: 800 }, scaleFactor: 1 }), {
    width: 1280,
    height: 800,
  });
  assert.deepEqual(thumbnailSize({ id: 1, size: { width: 3008, height: 1692 }, scaleFactor: 2 }), {
    width: MAX_EDGE,
    height: 1152,
  });
  assert.deepEqual(thumbnailSize({ id: 1, size: { width: 800, height: 600 }, scaleFactor: 0 }), {
    width: 800,
    height: 600,
  });
});

test("another display's picture is never used: no source for the display is a failure, not a fallback", async () => {
  const { capture } = setup({
    sources: async () => [{ display_id: "3", thumbnail: picture() }],
  });
  assert.deepEqual(await capture.capture(display), { kind: "failed" });
});

test("an empty picture, or a request that throws, is a failure", async () => {
  const empty = setup({
    sources: async () => [{ display_id: "7", thumbnail: { ...picture(), isEmpty: () => true } }],
  });
  assert.deepEqual(await empty.capture.capture(display), { kind: "failed" });
  const noBytes = setup({
    sources: async () => [{ display_id: "7", thumbnail: picture(1, 1, []) }],
  });
  assert.deepEqual(await noBytes.capture.capture(display), { kind: "failed" });
  const thrown = setup({
    sources: async () => {
      throw new Error("no");
    },
  });
  assert.deepEqual(await thrown.capture.capture(display), { kind: "failed" });
});

test("Screen Recording off: nothing is requested and JAI does not step aside", async () => {
  const { capture, state, aside } = setup({ launch: "denied" });
  assert.deepEqual(await capture.capture(display, { aside }), { kind: "needs-access" });
  assert.deepEqual(state.requested, []);
  assert.equal(state.aside, 0);
});

test("on now but not when JAI started: reopen, with nothing taken", async () => {
  const { capture, state, aside } = setup({ launch: "denied", now: "granted" });
  assert.equal(capture.access(), "needs-reopen");
  assert.deepEqual(await capture.capture(display, { aside }), { kind: "needs-reopen" });
  assert.deepEqual(state.requested, []);
  assert.equal(state.aside, 0);
});

test("on when JAI started and still on is a grant to use; a status that cannot be read is off", async () => {
  const { capture, state } = setup();
  assert.equal(capture.access(), "granted");
  state.access = "denied";
  assert.equal(capture.access(), "needs-access", "turned off while JAI runs");
  const broken = createScreenCapture({
    access: () => {
      throw new Error("no");
    },
    sources: async () => [],
  });
  assert.equal(broken.access(), "needs-access");
});

test("JAI steps aside for the request and comes back however it ended", async () => {
  for (const sources of [
    undefined,
    async () => {
      throw new Error("no");
    },
    async () => [],
  ]) {
    const { capture, state, aside } = setup({ sources });
    await capture.capture(display, { aside });
    assert.deepEqual([state.aside, state.restored], [1, 1]);
  }
});

test("a window that cannot step aside does not stop the picture", async () => {
  const { capture } = setup();
  const outcome = await capture.capture(display, {
    aside: async () => {
      throw new Error("no");
    },
  });
  assert.equal(outcome.kind, "ok");
});

test("a capture that does not return ends at the time limit as a failure; what arrives later is dropped", async () => {
  let late;
  const { capture, state } = setup({
    sources: () =>
      new Promise((resolve) => {
        late = () => resolve([{ display_id: "7", thumbnail: picture() }]);
      }),
  });
  const pending = capture.capture(display);
  await new Promise((r) => setImmediate(r));
  state.fire(30_000);
  assert.deepEqual(await pending, { kind: "failed" });
  late();
});

test("JAI's window comes back about a second after it stepped aside, whether or not macOS has answered, and the wait goes on", async () => {
  let late;
  const { capture, state, aside } = setup({
    sources: () =>
      new Promise((resolve) => {
        late = () => resolve([{ display_id: "7", thumbnail: picture() }]);
      }),
  });
  let slow = 0;
  const pending = capture.capture(display, { aside, onSlow: () => slow++ });
  await new Promise((r) => setImmediate(r));
  assert.equal(state.aside, 1);
  assert.deepEqual([state.restored, slow], [0, 0], "away for the moment");
  assert.ok(
    state.delays.includes(1200),
    "the return is set for about a second after the step-aside",
  );
  state.fire(1200);
  assert.deepEqual([state.restored, slow], [1, 1], "back, and the caller told");
  // The picture that arrives late is still the answer, and the window is not brought back a second time.
  late();
  const outcome = await pending;
  assert.equal(outcome.kind, "ok");
  assert.equal(state.restored, 1);
});

test("a picture that comes before the timer brings the window back once and the timer is cancelled", async () => {
  const { capture, state, aside } = setup();
  let slow = 0;
  const outcome = await capture.capture(display, { aside, onSlow: () => slow++ });
  assert.equal(outcome.kind, "ok");
  assert.deepEqual([state.restored, slow], [1, 0]);
  assert.equal(state.timers[state.delays.indexOf(1200)], null, "the timer is gone");
});

test("an abort brings the window back at once and ends the wait; the answer is dropped by the caller", async () => {
  const { capture, state, aside } = setup({ sources: () => new Promise(() => {}) });
  const controller = new AbortController();
  const pending = capture.capture(display, { aside, signal: controller.signal });
  await new Promise((r) => setImmediate(r));
  assert.equal(state.restored, 0);
  controller.abort();
  assert.deepEqual(await pending, { kind: "failed" });
  assert.equal(state.restored, 1);
  // One that is aborted before it starts takes nothing.
  const early = new AbortController();
  early.abort();
  const second = await capture.capture(display, { aside, signal: early.signal });
  assert.deepEqual(second, { kind: "failed" });
  assert.equal(state.restored, 2);
});

test("asking macOS: a one-pixel request that waits for the answer, then reads it", async () => {
  const { capture, state } = setup({ launch: "denied" });
  const first = capture.requestAccess();
  const second = capture.requestAccess();
  assert.equal(first, second, "the same question while it is up");
  assert.deepEqual(await first, { kind: "needs-access" });
  assert.deepEqual(state.requested, [{ width: 1, height: 1 }]);
  // Turned on while the question was up: a running JAI is given the grant only when it is opened again.
  state.access = "granted";
  assert.deepEqual(await capture.requestAccess(), { kind: "needs-reopen" });
});

test("a question nobody answers ends at the time limit, reading the status as it is then", async () => {
  const { capture, state } = setup({
    launch: "denied",
    sources: () => new Promise(() => {}),
  });
  const pending = capture.requestAccess();
  await new Promise((r) => setImmediate(r));
  state.fire(60_000);
  assert.deepEqual(await pending, { kind: "needs-access" });
  // And a fresh one can be asked afterwards.
  const again = capture.requestAccess();
  assert.notEqual(again, pending);
  await new Promise((r) => setImmediate(r));
  state.fire(60_000);
  await again;
});

test("a grant that came back while JAI ran, with JAI granted at launch, is not 'reopen'", async () => {
  const { capture, state } = setup();
  state.access = "granted";
  assert.deepEqual(await capture.requestAccess(), { kind: "failed" });
});

test("the file name is the time on the Mac's clock, to the minute, with no colon", () => {
  assert.equal(screenFileName(new Date(2026, 11, 9, 14, 2, 59)), "Screen 14.02.png");
  assert.equal(screenFileName(new Date(2026, 11, 9, 0, 5)), "Screen 00.05.png");
});
