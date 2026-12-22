---
name: jai-plugin-benchmark
description: Measure the effect of a change on what JAI sends to a model. Use when asked to benchmark, measure or compare the performance or cost of a JAI plugin or engine change.
metadata:
  version: "1.0.0"
---

# Benchmark

Read [Benchmarking](../../../docs/public/developers/benchmarking.md).

`pnpm bench` measures the engine's code in `packages/`. It does not load installed plugins, so it cannot benchmark a packaged plugin. Say that plainly; never present its numbers as a plugin's.

For a change under `packages/`:

1. Run `pnpm --filter @jai/engine bench --json <absolute>/before.json` on the base revision, and `after.json` on the change.
2. Compare `modelRequests`, `requestChars`, `freshChars` and `repeatedShare`. Treat `ms` as noise unless repeated runs agree.
3. Report both numbers and the tasks run.

For a packaged plugin, check its methods' behavior and time them directly with fixed synthetic input, and label the result as that.
