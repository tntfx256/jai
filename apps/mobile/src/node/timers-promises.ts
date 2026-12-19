// `node:timers/promises`, which `@jai/providers`' transport takes `setTimeout` from (`wait(ms, late, { ref: false })`). `ref` has no
// meaning in a Worker, where a pending timer never holds a process open.
export function setTimeout<T = void>(
  ms = 1,
  value?: T,
  options: { ref?: boolean; signal?: AbortSignal } = {},
): Promise<T> {
  const { signal } = options;
  const aborted = () =>
    Object.assign(new Error("The operation was aborted", { cause: signal?.reason }), {
      name: "AbortError",
      code: "ABORT_ERR",
    });
  if (signal?.aborted) return Promise.reject(aborted());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      globalThis.clearTimeout(timer);
      reject(aborted());
    };
    const timer = globalThis.setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(value as T);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
