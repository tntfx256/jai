import { writeSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { inspect } from "node:util";
import type { PluginRuntime } from "@jai/plugin-api/runtime";
import { RpcPeer, type Handler, type Method, type Transport } from "./rpc.ts";
import {
  type Identity,
  type Value,
  PluginRpcError,
  SIGN_IN_CALL_MS,
  validIdentity,
} from "./wire.ts";

const METHOD = /^[a-z][a-zA-Z0-9]*(?:\.[a-z][a-zA-Z0-9]*){1,5}$/;
const MAX_METHODS = 128;
/** Calls that wait for a person in the browser. The plugin need not say so itself. */
const WAITS = new Map([
  ["account.signIn", SIGN_IN_CALL_MS],
  ["signIn.finish", SIGN_IN_CALL_MS],
]);
const jsonMethod: Method = { args: () => true, result: () => true, mutates: true };

/**
 * Prints for the plugin's developer. The host throws it away unless it keeps a developer log for this plugin, and the RPC peer
 * still sends only a fixed code. It is written at once, since the process may exit right after: a full pipe gets a moment to
 * empty, and the first line end keeps the report off a line the plugin has not finished.
 */
function report(what: string, error?: unknown): void {
  try {
    const text =
      error === undefined ? "" : `: ${typeof error === "string" ? error : inspect(error)}`;
    let rest = Buffer.from(`\n${what}${text}\n`);
    for (let tries = 0; rest.length && tries < 50; tries++)
      try {
        rest = rest.subarray(writeSync(2, rest));
      } catch (failure) {
        if ((failure as NodeJS.ErrnoException).code !== "EAGAIN") return;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
  } catch {} // The report must not change what the plugin or the host does.
}
function refuse(what: string): never {
  report(what);
  throw new PluginRpcError("INVALID_ARGUMENT");
}
/** Runs one of the plugin's own checks and says which one refused a value. */
function reported(what: string, check: (value: any) => boolean): (value: any) => boolean {
  return (value) => {
    try {
      const accepted = check(value);
      if (!accepted) report(what);
      return accepted;
    } catch (error) {
      report(what, error);
      throw error;
    }
  };
}

/** Called only in the separate plugin process, never from the desktop or Core main process. */
export async function loadPluginRuntime(
  entry: string,
  identity: Identity,
  transport: Transport,
  onFault: () => void,
): Promise<RpcPeer> {
  if (!validIdentity(identity)) throw new PluginRpcError("INVALID_ARGUMENT");
  let imported: { activate?: unknown };
  try {
    imported = await import(pathToFileURL(entry).href);
  } catch (error) {
    report("The plugin could not be loaded", error);
    throw error;
  }
  if (typeof imported.activate !== "function") refuse("The entry file must export activate()");
  let runtime: PluginRuntime;
  try {
    runtime = await imported.activate();
  } catch (error) {
    report("activate() failed", error);
    throw error;
  }
  if (
    !runtime ||
    runtime.version !== 1 ||
    typeof runtime.methods !== "object" ||
    Array.isArray(runtime.methods) ||
    !Array.isArray(runtime.hostMethods)
  )
    refuse("activate() must return { version: 1, methods, hostMethods }");
  const names = Object.keys(runtime.methods);
  if (names.length > MAX_METHODS || runtime.hostMethods.length > MAX_METHODS)
    refuse(`A plugin can declare at most ${MAX_METHODS} methods and ${MAX_METHODS} host methods`);
  const outbound = new Map<string, Method>();
  for (const declaration of runtime.hostMethods) {
    const name = typeof declaration === "string" ? declaration : declaration?.name;
    if (
      typeof name !== "string" ||
      !METHOD.test(name) ||
      outbound.has(name) ||
      name.startsWith("runtime.")
    )
      refuse(`hostMethods has a wrong or repeated name: ${String(name)}`);
    const timeoutMs = typeof declaration === "string" ? WAITS.get(name) : declaration.timeoutMs;
    if (
      timeoutMs !== undefined &&
      (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 20 * 60_000)
    )
      refuse(`hostMethods has a wrong timeoutMs for ${name}`);
    outbound.set(name, { ...jsonMethod, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
  }
  const inbound = new Map<string, Handler>([
    [
      "runtime.ready",
      { args: (value) => value === null, result: (value) => value === true, run: () => true },
    ],
  ]);
  let peer: RpcPeer;
  for (const name of names) {
    const method = runtime.methods[name];
    if (
      !METHOD.test(name) ||
      name.startsWith("runtime.") ||
      !method ||
      typeof method.args !== "function" ||
      typeof method.result !== "function" ||
      typeof method.run !== "function" ||
      (method.event !== undefined && typeof method.event !== "function")
    )
      refuse(`Method ${name} needs a dotted name, args(), result() and run()`);
    inbound.set(name, {
      args: reported(`${name}: args() refused what JAI sent`, (value) => method.args(value)),
      result: reported(`${name}: result() refused what run() returned`, (value) =>
        method.result(value),
      ),
      event:
        method.event &&
        reported(`${name}: event() refused an event`, (value) => method.event!(value)),
      timeoutMs: method.timeoutMs ?? WAITS.get(name),
      mutates: method.mutates,
      run: async (args, invocation) => {
        try {
          const value = await method.run(args, {
            signal: invocation.signal,
            emit: invocation.emit,
            host: {
              call: (name: string, value: Value) => {
                if (!invocation.handle)
                  return Promise.reject(new PluginRpcError("PERMISSION_DENIED"));
                return peer.call(name, value, {
                  handle: invocation.handle,
                  signal: invocation.signal,
                });
              },
            },
          });
          if (value === undefined && !invocation.signal.aborted)
            report(`${name}: run() returned undefined. Return null when there is no result`);
          return value;
        } catch (error) {
          if (!invocation.signal.aborted) report(`${name} failed`, error);
          throw error;
        }
      },
    });
  }
  try {
    peer = new RpcPeer({ transport, identity, inbound, outbound, onProtocolFault: onFault });
  } catch (error) {
    report("JAI refused what activate() returned, such as a method's timeoutMs", error);
    throw error;
  }
  return peer;
}
