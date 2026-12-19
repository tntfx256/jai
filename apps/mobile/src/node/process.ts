// The slice of `process` the code reads. Nothing runs here, so what it asks is answered as "nothing".
export const process = {
  platform: "phone",
  arch: "wasm",
  pid: 1,
  env: {} as Record<string, string | undefined>,
  versions: {} as Record<string, string>,
  argv: [] as string[],
  cwd: () => "/",
  nextTick: (fn: (...args: any[]) => void, ...args: unknown[]) => queueMicrotask(() => fn(...args)),
  on: () => process,
  off: () => process,
  once: () => process,
  emitWarning: () => {},
  kill: (): never => {
    throw new Error("Not on this device (process.kill).");
  },
};
export const {
  platform,
  arch,
  pid,
  env,
  versions,
  argv,
  cwd,
  nextTick,
  on,
  off,
  once,
  emitWarning,
  kill,
} = process;
export default process;
