/** The global fetch, so a bridge can be given a replacement for tests. */
export type Fetch = typeof globalThis.fetch;

export type {
  ChatMessage,
  CodedError,
  ImagePart,
  JsonSchema,
  Route,
  RouteQuota,
  RunRequest,
  RunResult,
  SpillMeta,
  ToolCall,
  ToolDefinition,
  ToolHost,
  ToolResult,
  Usage,
} from "@jai/plugin-api/contracts";
import type { JsonSchema, Route, RunRequest, RunResult, ToolHost } from "@jai/plugin-api/contracts";

/** The part of a provider the transport uses: its routes and a way to run a turn. */
export interface RouteProvider {
  routes(options?: {
    timeoutMs?: number;
    signal?: AbortSignal;
    matchesPin?: (route: Route) => boolean;
  }): Promise<Route[]>;
  run(request: RunRequest): Promise<RunResult>;
}

export {
  OutputLimitError,
  CHECKPOINT_PROMPT,
  ContextExhaustedError,
  DOOM_LOOP_THRESHOLD,
  canonicalJson,
  createContextBudget,
  createToolBudget,
  doomLoopPrompt,
  formatMaskedToolResult,
  invokeTool,
  isTransient,
  maxResultChars,
  maxToolArgumentBytes,
  maxToolCalls,
  maxToolFragments,
  maxToolRounds,
  minRoomChars,
  pause,
  runRounds,
  validateTools,
} from "@jai/engine/rounds";
export type {
  ContextBudget,
  ContextBudgetOptions,
  MaskOptions,
  ModelSession,
  RetryOptions,
  RoundCall,
  RoundOutcome,
  RoundResult,
  SendOptions,
  ToolBudget,
} from "@jai/engine/rounds";

/** Marks a failure worth sending the same request again for: a server error, an overloaded service, a dropped connection or a stalled stream. */
export function transient<E extends Error>(error: E): E & { transient: true } {
  return Object.assign(error, { transient: true as const });
}

/** HTTP statuses that say the service, not the request, failed. A 429 that is a usage limit carries its own code and is not retried. */
export const transientStatus = (status: number | undefined): boolean =>
  status === 408 || status === 409 || status === 429 || (status !== undefined && status >= 500);

export interface StreamTimeout {
  /** Pass to fetch: aborts on the caller's signal, on a slow connection or on a stalled stream. */
  signal: AbortSignal;
  /** Call for every chunk received: bytes show the connection is alive, not that the model answered. */
  touch(): void;
  /** Call for every event of the model's answer, never for a comment or a keep-alive: the stream may run as long as it keeps producing. */
  progress(): void;
  done(): void;
}

/**
 * Deadlines for one streamed request that never cut a stream that is still producing. Two clocks run. The connection's:
 * connectMs until the first chunk, then idleMs between chunks, whatever they hold. The model's: stallMs from the start
 * until the first event of its answer, then stallMs between events. A stream of comments or keep-alives alone keeps the
 * connection's clock quiet but not the model's, so it still ends; stallMs is long because a model may think for minutes
 * while its service only sends keep-alives. A timeout on the whole response would end a long answer at a fixed length.
 */
export function streamTimeout(
  signal: AbortSignal | undefined,
  {
    connectMs = 120_000,
    idleMs = 120_000,
    stallMs = Math.max(idleMs, 900_000),
  }: { connectMs?: number; idleMs?: number; stallMs?: number } = {},
): StreamTimeout {
  const controller = new AbortController();
  const timers: { bytes?: ReturnType<typeof setTimeout>; model?: ReturnType<typeof setTimeout> } =
    {};
  const arm = (clock: "bytes" | "model", ms: number, what: string) => {
    clearTimeout(timers[clock]);
    timers[clock] = setTimeout(
      () =>
        controller.abort(
          transient(
            Object.assign(
              new Error(`The model service ${what} for ${Math.round(ms / 1000)} seconds.`),
              { name: "TimeoutError" },
            ),
          ),
        ),
      ms,
    );
    timers[clock]!.unref?.();
  };
  arm("bytes", connectMs, "did not answer");
  arm("model", stallMs, "sent no part of an answer");
  return {
    signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    touch: () => arm("bytes", idleMs, "sent nothing"),
    progress: () => arm("model", stallMs, "sent no part of an answer"),
    done: () => {
      clearTimeout(timers.bytes);
      clearTimeout(timers.model);
    },
  };
}

/** A stream that ended before the event that completes it: the connection or the service dropped it, so the same request is worth sending again. */
export const cutShort = (message: string) => transient(new Error(message));

/**
 * Reads a server-sent event stream and yields the data of each event. onChunk runs for every chunk received, before it is parsed.
 * maxEventBytes bounds one event; missing is the error for a response without a body (none: the stream is empty).
 */
export async function* sseEvents(
  body: Response["body"],
  {
    onChunk,
    maxEventBytes,
    tooLarge = "Stream event is too large.",
    missing,
  }: { onChunk?: () => void; maxEventBytes?: number; tooLarge?: string; missing?: string } = {},
): AsyncGenerator<string> {
  if (!body) {
    if (missing) throw new Error(missing);
    return;
  }
  let pending = "",
    data: string[] = [],
    size = 0;
  for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
    onChunk?.();
    pending += chunk;
    if (maxEventBytes !== undefined && Buffer.byteLength(pending) + size > maxEventBytes)
      throw new Error(tooLarge);
    let at;
    while ((at = pending.indexOf("\n")) !== -1) {
      const line = pending.slice(0, at).replace(/\r$/, "");
      pending = pending.slice(at + 1);
      if (line.startsWith("data:")) {
        const part = line.slice(5).replace(/^ /, "");
        data.push(part);
        size += Buffer.byteLength(part);
      }
      if (!line && data.length) {
        yield data.join("\n");
        data = [];
        size = 0;
      }
    }
  }
  const last = pending.replace(/\r$/, "");
  if (last.startsWith("data:")) data.push(last.slice(5).replace(/^ /, ""));
  if (data.length) yield data.join("\n");
}

/** Checks a model's tool arguments against the subset of JSON Schema the tool contracts use. The value is JSON of any shape. */
export function matchesSchema(schema: JsonSchema | undefined, value: any): boolean {
  if (!schema || typeof schema !== "object") return false;
  if (schema.enum && !schema.enum.includes(value)) return false;
  if (schema.type === "object")
    return (
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      (schema.required ?? []).every((k) => Object.hasOwn(value, k)) &&
      Object.entries(value).every(([k, v]) =>
        Object.hasOwn(schema.properties ?? {}, k)
          ? matchesSchema(schema.properties![k], v)
          : schema.additionalProperties !== false,
      )
    );
  if (schema.type === "string")
    return (
      typeof value === "string" &&
      (!Number.isFinite(schema.maxLength) || [...value].length <= schema.maxLength!)
    );
  if (schema.type === "integer")
    return (
      Number.isSafeInteger(value) &&
      (!Number.isFinite(schema.minimum) || value >= schema.minimum!) &&
      (!Number.isFinite(schema.maximum) || value <= schema.maximum!)
    );
  if (schema.type === "boolean") return typeof value === "boolean";
  if (schema.type === "array")
    return (
      Array.isArray(value) &&
      (!Number.isFinite(schema.maxItems) || value.length <= schema.maxItems!) &&
      value.every((v) => matchesSchema(schema.items, v))
    );
  return false;
}

/** What the model reads when its call cannot run as written: it can correct the arguments and call again. */
export function invalidCall(
  tools: ToolHost | undefined,
  name: string,
  args: unknown,
  parsed = true,
): string | undefined {
  const definition = tools?.definitions.find((d) => d.name === name);
  if (!definition) return `Unknown or unavailable tool: ${String(name).slice(0, 100)}`;
  if (!parsed)
    return `The arguments for ${name} were not valid JSON. Call it again with a JSON object that matches: ${JSON.stringify(definition.inputSchema)}`;
  if (!matchesSchema(definition.inputSchema, args))
    return `Invalid arguments for ${name}. Call it again with arguments that match: ${JSON.stringify(definition.inputSchema)}`;
}

/**
 * A Retry-After header as the time it names, in seconds since 1970: delay seconds after `current`, or an HTTP date. undefined when it
 * names no time, or one that is not ahead of `current` and within a year of it.
 */
export function retryAfterTime(raw: string | null | undefined, current: number) {
  const value = raw?.trim();
  if (!value) return;
  const at = /^\d+(?:\.\d+)?$/.test(value) ? current + Number(value) : Date.parse(value) / 1000;
  if (at > current && at < current + 366 * 86400) return at;
}

/** Safe, bounded timing metadata from a Retry-After header. */
export function limitMetadata(
  status: number,
  source: "http" | "stream",
  headers: Headers | undefined,
  now: () => number,
  providerCode?: string,
) {
  const retryAt = retryAfterTime(headers?.get("retry-after"), now() / 1000);
  return {
    status,
    source,
    ...(providerCode ? { providerCode } : {}),
    ...(retryAt !== undefined ? { retryAt } : {}),
  };
}
