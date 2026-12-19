// Hooks for `pnpm --filter @jai/desktop bench:scale` (apps/desktop/scripts/bench-scale.mjs). They count how often a component's body runs
// and time a piece of code, and keep both on `globalThis.__jaiBench` for the benchmark page to read.
//
// They do nothing unless the build-time constant `__JAI_BENCH__` is true. `build.mjs` defines it `false` for the shipped renderer, and
// the benchmark builds its own bundle with it `true`. A bundle that defines nothing (a test bundle) reads it as undefined and stays off.
//
// A call site repeats the guard, so that with the constant `false` the minifier removes the whole statement:
//
//   if (typeof __JAI_BENCH__ !== "undefined" && __JAI_BENCH__) benchRender("JaiApp");
//
// (esbuild keeps a call to a function that `define` has emptied, and a /* @__PURE__ */ mark would drop the call from the benchmark's
// bundle too.) What that buys: built with the identifier minifier off, the shipped renderer and the design preview are byte-identical
// to a build without these calls. Built with it on, as `pnpm build` does, the files have the same size and differ only in the short
// names the minifier picks (why it picks different ones was not traced). __JAI_BENCH__ is declared in src/bench-env.d.ts.

type Store = {
  /** Times each counted component body ran. */
  renders: Record<string, number>;
  /** Milliseconds of each timed run, in order. */
  times: Record<string, number[]>;
  /** Start time of a timed run that has begun and not ended (benchStart / benchEnd). */
  open: Record<string, number>;
};
const enabled = () => typeof __JAI_BENCH__ !== "undefined" && __JAI_BENCH__;
// The page replaces `globalThis.__jaiBench` to reset the numbers, so it is read on every call.
function store(): Store {
  const holder = globalThis as { __jaiBench?: Store };
  return (holder.__jaiBench ??= { renders: {}, times: {}, open: {} });
}

/** Counts one run of the component body called `name`. Call it first in the body. */
export function benchRender(name: string): void {
  if (!enabled()) return;
  const { renders } = store();
  renders[name] = (renders[name] ?? 0) + 1;
}

/**
 * Times a piece of code under `name`: `benchStart(name)` before it, `benchEnd(name)` after. Not a function that takes the code as a
 * callback, which would allocate a closure each time in the shipped bundle (BrowserHost's tick runs every animation frame). One run per
 * name at a time.
 */
export function benchStart(name: string): void {
  if (enabled()) store().open[name] = performance.now();
}
export function benchEnd(name: string): void {
  if (!enabled()) return;
  const { times, open } = store();
  const started = open[name];
  if (started !== undefined) (times[name] ??= []).push(performance.now() - started);
}
