import type { RuntimeContext } from "@jai/plugin-api/runtime";
import type { NativeProvider, NativeMode } from "./native-model-services.ts";
import type { Value } from "./wire.ts";
import { PluginRpcError } from "./wire.ts";
import { dto, object } from "./provider-wire.ts";

export interface NativeDescription {
  provider: NativeProvider;
  mode: NativeMode;
  billing: "subscription" | "api-key";
  accountId: string;
  models: string[];
}
export const nativeModelHostMethods = [
  "nativeModel.describe",
  { name: "nativeModel.start", timeoutMs: 60_000 },
  { name: "nativeModel.discover", timeoutMs: 60_000 },
  "nativeModel.read",
  "nativeModel.write",
  "nativeModel.close",
  { name: "nativeModel.permission", timeoutMs: 600_000 },
] as const;
export async function describeNative(context: RuntimeContext): Promise<NativeDescription> {
  const result = await context.host.call("nativeModel.describe", null);
  if (
    !object(result) ||
    (result.provider !== "claude" && result.provider !== "antigravity") ||
    (result.mode !== "native-login" && result.mode !== "api-key") ||
    (result.billing !== "subscription" && result.billing !== "api-key") ||
    typeof result.accountId !== "string" ||
    !Array.isArray(result.models) ||
    !result.models.every((x) => typeof x === "string")
  )
    throw new PluginRpcError("CAPABILITY_UNAVAILABLE");
  return result as unknown as NativeDescription;
}
/** Plugin side of a host-owned CLI process. The host checks every write/read/close against its exact turn and binding. */
export class NativeModelProcess {
  #context: RuntimeContext;
  #id: string;
  readonly cwd: string;
  #lines: string[] = [];
  #done = false;
  #closed = false;
  #exitCode: number | null = null;
  private constructor(context: RuntimeContext, id: string, cwd: string) {
    this.#context = context;
    this.#id = id;
    this.cwd = cwd;
  }
  static async start(
    context: RuntimeContext,
    operation: "claude.status" | "claude.reply" | "agy.status" | "agy.acp" | "agy.discovery",
    options: Record<string, unknown> = {},
  ): Promise<NativeModelProcess> {
    const method =
      operation === "claude.reply" || operation === "agy.acp"
        ? "nativeModel.start"
        : "nativeModel.discover";
    const started = await context.host.call(method, dto({ operation, ...options }));
    if (!object(started) || typeof started.job !== "string" || typeof started.cwd !== "string")
      throw new PluginRpcError("CAPABILITY_UNAVAILABLE");
    return new NativeModelProcess(context, started.job, started.cwd);
  }
  get exitCode(): number | null {
    return this.#exitCode;
  }
  async write(message: Value): Promise<void> {
    if (this.#done || this.#closed) throw new PluginRpcError("CAPABILITY_UNAVAILABLE");
    await this.#context.host.call("nativeModel.write", { job: this.#id, message });
  }
  async read(): Promise<string | null> {
    while (!this.#lines.length && !this.#done) {
      this.#context.signal.throwIfAborted();
      const result = await this.#context.host.call("nativeModel.read", { job: this.#id });
      if (
        !object(result) ||
        !Array.isArray(result.lines) ||
        !result.lines.every((x) => typeof x === "string") ||
        typeof result.done !== "boolean" ||
        !(result.exitCode === null || typeof result.exitCode === "number")
      )
        throw new PluginRpcError("CAPABILITY_UNAVAILABLE");
      this.#lines.push(...(result.lines as string[]));
      this.#done = result.done;
      this.#exitCode = result.exitCode;
    }
    return this.#lines.shift() ?? null;
  }
  async permission(request: string | number): Promise<boolean> {
    return (
      (await this.#context.host.call("nativeModel.permission", { job: this.#id, request })) === true
    );
  }
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    try {
      await this.#context.host.call("nativeModel.close", { job: this.#id });
    } catch (error) {
      if (!this.#context.signal.aborted) throw error;
    }
  }
}
