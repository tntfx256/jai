import { pathToFileURL } from "node:url";
import type { PluginRuntime } from "@jai/plugin-api/runtime";
import { RpcPeer, type Handler, type Method, type Transport } from "./rpc.ts";
import { type Identity, type Value, PluginRpcError, validIdentity } from "./wire.ts";

const METHOD = /^[a-z][a-zA-Z0-9]*(?:\.[a-z][a-zA-Z0-9]*){1,5}$/;
const MAX_METHODS = 128;
const jsonMethod: Method = { args: () => true, result: () => true, mutates: true };

/** Called only in the separate plugin process, never from the desktop or Core main process. */
export async function loadPluginRuntime(
  entry: string,
  identity: Identity,
  transport: Transport,
  onFault: () => void,
): Promise<RpcPeer> {
  if (!validIdentity(identity)) throw new PluginRpcError("INVALID_ARGUMENT");
  const imported = await import(pathToFileURL(entry).href);
  if (typeof imported.activate !== "function") throw new PluginRpcError("INVALID_ARGUMENT");
  const runtime: PluginRuntime = await imported.activate();
  if (
    !runtime ||
    runtime.version !== 1 ||
    typeof runtime.methods !== "object" ||
    Array.isArray(runtime.methods) ||
    !Array.isArray(runtime.hostMethods)
  )
    throw new PluginRpcError("INVALID_ARGUMENT");
  const names = Object.keys(runtime.methods);
  if (names.length > MAX_METHODS || runtime.hostMethods.length > MAX_METHODS)
    throw new PluginRpcError("INVALID_ARGUMENT");
  const outbound = new Map<string, Method>();
  for (const declaration of runtime.hostMethods) {
    const name = typeof declaration === "string" ? declaration : declaration?.name;
    if (
      typeof name !== "string" ||
      !METHOD.test(name) ||
      outbound.has(name) ||
      name.startsWith("runtime.")
    )
      throw new PluginRpcError("INVALID_ARGUMENT");
    const timeoutMs = typeof declaration === "string" ? undefined : declaration.timeoutMs;
    if (
      timeoutMs !== undefined &&
      (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 20 * 60_000)
    )
      throw new PluginRpcError("INVALID_ARGUMENT");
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
      throw new PluginRpcError("INVALID_ARGUMENT");
    inbound.set(name, {
      args: method.args,
      result: method.result,
      event: method.event,
      timeoutMs: method.timeoutMs,
      mutates: method.mutates,
      run: (args, invocation) =>
        method.run(args, {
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
        }),
    });
  }
  peer = new RpcPeer({ transport, identity, inbound, outbound, onProtocolFault: onFault });
  return peer;
}
