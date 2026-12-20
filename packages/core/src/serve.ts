import { createHash } from "node:crypto";
import { CoreError } from "@tntfx/jai-core-client";
import {
  MAX_FRAME_BYTES,
  MAX_REQUESTS,
  MAX_SENDS,
  PROTOCOL_VERSION,
  type Request,
} from "@tntfx/jai-core-client/protocol";
import type { CoreChangeEvent } from "@tntfx/jai-core-client";
import type { openRuntime } from "./runtime.ts";

type Runtime = ReturnType<typeof openRuntime>;
function safeError(error: unknown) {
  if (error instanceof CoreError) return error;
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "MODEL_PLUGIN_REQUIRED")
    return new CoreError(
      "CAPABILITY_UNAVAILABLE",
      "Install and connect a Models plugin before sending.",
    );
  if (code === "CONTEXT_PLUGIN_REQUIRED")
    return new CoreError("CAPABILITY_UNAVAILABLE", "Install a Context plugin before sending.");
  if (code === "MODEL_SELECTION_REQUIRED")
    return new CoreError(
      "INVALID_ARGUMENT",
      "Choose a model or install a Router plugin to use Automatic.",
    );
  return new CoreError(
    "INVALID_ARGUMENT",
    "The operation could not be completed. Check its arguments and current state.",
  );
}
/** JSON lines over inherited pipes only. Input and output are bounded; no automatic mutation retries. */
export async function serve(open: () => Runtime) {
  let runtime: Runtime | undefined;
  let sequence = 0;
  let active = 0;
  let sends = 0;
  let pendingWrites = 0;
  const activeIds = new Set<number>();
  let closed = false;
  let stop: (() => void) | undefined;
  const pending = new Set<Promise<void>>();
  const write = (value: unknown) => {
    const line = JSON.stringify(value);
    if (Buffer.byteLength(line) > MAX_FRAME_BYTES)
      throw new CoreError("PAYLOAD_TOO_LARGE", "The result is too large. Read it in pages.");
    if (
      process.stdout.writableLength + Buffer.byteLength(line) > MAX_FRAME_BYTES ||
      pendingWrites >= 1024
    ) {
      closed = true;
      process.stdin.destroy();
      throw new CoreError("RESYNC_REQUIRED", "Connection interrupted. Refreshing chat.");
    }
    pendingWrites++;
    process.stdout.write(`${line}\n`, () => pendingWrites--);
  };
  const error = (id: number | null, cause: unknown) => {
    const result = safeError(cause);
    write({
      jsonrpc: "2.0",
      id,
      error: { code: -32000, message: result.message, data: { code: result.code } },
    });
  };
  const notify = (event: CoreChangeEvent) => {
    if (closed || !runtime) return;
    const envelope = (event: CoreChangeEvent & { invalidated?: boolean }) => ({
      jsonrpc: "2.0",
      method: "core.change",
      params: { instanceId: runtime!.hello.instanceId, sequence: ++sequence, event },
    });
    try {
      if (
        event.type === "delta" &&
        event.delta &&
        event.offset !== undefined &&
        Buffer.byteLength(event.delta) > 64 * 1024
      ) {
        let position = 0;
        while (position < event.delta.length) {
          let end = Math.min(event.delta.length, position + 16 * 1024);
          if (end < event.delta.length && /[\uD800-\uDBFF]/.test(event.delta[end - 1])) end--;
          write(
            envelope({
              chatId: event.chatId,
              type: event.type,
              messageId: event.messageId,
              pending: event.pending,
              offset: event.offset + position,
              delta: event.delta.slice(position, end),
            }),
          );
          position = end;
        }
        return;
      }
      const next = envelope(event);
      if (Buffer.byteLength(JSON.stringify(next)) <= 1024 * 1024) write(next);
      else {
        // Preserve each transition's bounded authoritative state while the full chat is reread.
        const chat = event.chat;
        const reply = chat?.messages.findLast((message) => message.role === "assistant");
        const transition = chat
          ? {
              draftCleared: chat.draft === "",
              chatStatus: chat.status,
              reply: reply ? { id: reply.id, status: reply.status } : null,
              decisionId: chat.decision?.id ?? null,
              queuedCount: chat.queuedMessages?.length ?? 0,
            }
          : undefined;
        const invalidation = {
          chatId: event.chatId,
          type: event.type,
          invalidated: true,
          transition,
        };
        if (Buffer.byteLength(JSON.stringify(invalidation)) > 64 * 1024)
          throw new CoreError("RESYNC_REQUIRED", "Connection interrupted. Refreshing chat.");
        write({ ...next, params: { ...next.params, event: invalidation } });
      }
    } catch {
      closed = true;
      process.stdin.destroy();
    }
  };
  async function receive(request: Request) {
    const { id, method, params } = request;
    if (
      !Number.isSafeInteger(id) ||
      request.jsonrpc !== "2.0" ||
      typeof method !== "string" ||
      !Array.isArray(params)
    ) {
      error(null, new CoreError("INVALID_ARGUMENT", "Invalid Core request."));
      return;
    }
    if (method === "core.hello") {
      if (
        runtime ||
        params.length !== 1 ||
        params[0] === null ||
        typeof params[0] !== "object" ||
        (params[0] as { major?: number }).major !== PROTOCOL_VERSION.major ||
        !Number.isSafeInteger((params[0] as { minor?: number }).minor) ||
        (params[0] as { minor: number }).minor < 0 ||
        (params[0] as { minor: number }).minor > PROTOCOL_VERSION.minor
      ) {
        error(id, new CoreError("VERSION_UNSUPPORTED", "Update your Core client."));
        return;
      }
      try {
        runtime = open();
        write({ jsonrpc: "2.0", id, result: runtime.hello });
        stop = runtime.onChange(notify);
      } catch (cause) {
        error(id, cause);
      }
      return;
    }
    if (!runtime) {
      error(id, new CoreError("VERSION_UNSUPPORTED", "Connect to Core first."));
      return;
    }
    if (activeIds.has(id)) {
      error(id, new CoreError("INVALID_ARGUMENT", "A request with this ID is already active."));
      return;
    }
    if (active >= MAX_REQUESTS || (method === "send" && sends >= MAX_SENDS)) {
      error(id, new CoreError("BUSY", "Core is busy. Wait for a request to finish."));
      return;
    }
    active++;
    activeIds.add(id);
    if (method === "send") sends++;
    try {
      if (method === "core.getValuePage") {
        const [name, cursor] = params as [string, { revision: string; offset: number } | null];
        if (!["listChatSummaries", "chatPreviews", "layout"].includes(name))
          throw new CoreError("INVALID_ARGUMENT", "Invalid paged value.");
        const data = JSON.stringify(await runtime.call(name, []));
        const revision = createHash("sha256").update(data).digest("hex");
        if (cursor && cursor.revision !== revision)
          throw new CoreError("RESYNC_REQUIRED", "Value changed. Refresh it to continue.");
        const offset = cursor?.offset ?? 0;
        if (!Number.isSafeInteger(offset) || offset < 0 || offset > data.length)
          throw new CoreError("INVALID_ARGUMENT", "Invalid value cursor.");
        let end = Math.min(data.length, offset + 128 * 1024);
        if (end < data.length && /[\uD800-\uDBFF]/.test(data[end - 1])) end--;
        write({
          jsonrpc: "2.0",
          id,
          result: {
            revision,
            fragment: data.slice(offset, end),
            next: end < data.length ? { revision, offset: end } : null,
          },
        });
        return;
      }
      let result =
        method === "core.getChatPage"
          ? await runtime.page(params[0] as string, params[1] as never)
          : await runtime.call(method, params);
      if (
        result &&
        typeof result === "object" &&
        "messages" in result &&
        "id" in result &&
        Buffer.byteLength(JSON.stringify(result)) > 1024 * 1024
      )
        result = {
          paged: true,
          chatId: result.id,
          ...("queued" in result && result.queued ? { queued: true } : {}),
        };
      const valueMethod = ["listChatSummaries", "chatPreviews", "layout"].includes(method)
        ? method
        : [
              "createFolder",
              "renameFolder",
              "removeFolder",
              "restoreFolder",
              "moveFolder",
              "moveChat",
            ].includes(method)
          ? "layout"
          : null;
      if (valueMethod && Buffer.byteLength(JSON.stringify(result)) > 1024 * 1024)
        result = { pagedValue: true, method: valueMethod };
      write({ jsonrpc: "2.0", id, result: result ?? null });
    } catch (cause) {
      if (!closed) error(id, cause);
    } finally {
      active--;
      activeIds.delete(id);
      if (method === "send") sends--;
    }
  }
  let bytes = 0;
  let chunks: Buffer[] = [];
  try {
    for await (const chunk of process.stdin) {
      if (closed) break;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      let start = 0;
      while (start < buffer.length) {
        const end = buffer.indexOf(10, start);
        const part = buffer.subarray(start, end < 0 ? buffer.length : end);
        bytes += part.length;
        if (bytes > MAX_FRAME_BYTES) {
          error(null, new CoreError("PAYLOAD_TOO_LARGE", "Core request is too large."));
          closed = true;
          break;
        }
        chunks.push(part);
        if (end < 0) break;
        try {
          const value = JSON.parse(Buffer.concat(chunks, bytes).toString("utf8"));
          if (!value || typeof value !== "object" || Array.isArray(value))
            throw new Error("invalid");
          const work = receive(value).finally(() => pending.delete(work));
          pending.add(work);
          void work.catch(() => {
            closed = true;
            process.stdin.destroy();
          });
        } catch {
          error(null, new CoreError("INVALID_ARGUMENT", "Invalid Core request."));
        }
        chunks = [];
        bytes = 0;
        start = end + 1;
      }
    }
  } finally {
    closed = true;
    stop?.();
    await runtime?.close();
    await Promise.allSettled(pending);
  }
}
export function profileArgument(args: string[]) {
  if (args.length !== 2 || args[0] !== "--profile" || !args[1])
    throw new Error("Usage: jai-core --profile <folder>");
  return args[1];
}
