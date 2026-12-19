// A clock the test drives: sleeping costs no real time. `run(promise)` lets the code under test run, and whenever it is only waiting
// moves time to the next timer, so a 10 s cap takes milliseconds and the same inputs always give the same answer.
export function fakeClock(start = 1_000_000) {
  let now = start;
  const timers = [];
  const clock = {
    now: () => now,
    sleep: (ms) => new Promise((resolve) => timers.push({ at: now + ms, fn: resolve })),
    /** Runs `fn` when time reaches `ms` from now. */
    after(ms, fn) {
      timers.push({ at: now + ms, fn });
    },
    pending: () => timers.length,
    /** Drives time until `promise` settles; returns its value or throws its error. */
    async run(promise) {
      let state = null;
      promise.then(
        (value) => (state = { value }),
        (error) => (state = { error }),
      );
      for (let guard = 0; !state; guard++) {
        if (guard > 200_000) throw new Error("fake clock: the code under test never finished");
        await new Promise((resolve) => setImmediate(resolve));
        if (state) break;
        if (timers.length) {
          timers.sort((a, b) => a.at - b.at);
          const next = timers.shift();
          now = Math.max(now, next.at);
          next.fn();
        }
      }
      if ("error" in state) throw state.error;
      return state.value;
    },
    /** Lets already-resolved work run without moving time. */
    async settle() {
      for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    },
  };
  return clock;
}
