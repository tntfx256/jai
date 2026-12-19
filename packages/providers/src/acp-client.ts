import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

export class AcpError extends Error {
  readonly code?: number;
  /** agy's own error message, kept short: read to tell a usage limit apart, never shown as is. */
  readonly detail?: string;

  constructor(method: string, code?: number, detail?: unknown) {
    super(`Antigravity could not complete ${method}.`);
    this.code = code;
    if (typeof detail === "string") this.detail = detail.slice(0, 500);
  }
}

type RpcId = string | number;
type Pending = { method: string; resolve(value: unknown): void; reject(error: Error): void };

const maxMessageBytes = 32 * 1024 * 1024;

export class AcpClient {
  private child: ChildProcessWithoutNullStreams;
  private pending = new Map<RpcId, Pending>();
  private nextId = 0;
  private failure?: Error;
  private stopped = false;
  private decoder = new StringDecoder("utf8");
  private buffer = "";
  /** Settles once the child has gone (close() kills it within about half a second). */
  readonly exited: Promise<void>;
  onUpdate?: (params: unknown) => void;
  onRequest?: (method: string, params: unknown) => Promise<unknown>;
  /** The turn's log: each JSON-RPC message in both directions. A client serves one turn, so it is never another chat's. */
  onTrace?: (event: { dir: "out" | "in"; kind: string; message: unknown }) => void;

  constructor(command: string, cwd: string, env: NodeJS.ProcessEnv, args: string[] = []) {
    this.child = spawn(command, ["acp", "--sandbox", ...args], { cwd, env, stdio: "pipe" });
    this.exited = new Promise((resolve) => {
      this.child.once("close", () => resolve());
      this.child.once("error", () => resolve());
    });
    this.child.stderr.resume();
    this.child.stdout.on("data", (chunk: Buffer) => this.read(chunk));
    this.child.stdout.on("error", () => this.fail(new Error("Antigravity's output pipe closed.")));
    this.child.stdin.on("error", () => this.fail(new Error("Antigravity's input pipe closed.")));
    this.child.on("error", () => this.fail(new Error("Could not start Antigravity CLI.")));
    this.child.on("close", () => this.fail(new Error("Antigravity CLI closed the connection.")));
  }

  request<T>(method: string, params: object): Promise<T> {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      this.pending.set(id, { method, resolve: (value) => resolve(value as T), reject });
      this.write({ id, method, params });
    });
  }

  notify(method: string, params: object): void {
    this.write({ method, params });
  }

  close(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.fail(new Error("Antigravity's connection was closed."));
    this.child.stdin.end();
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    this.child.kill("SIGTERM");
    const kill = setTimeout(() => this.child.kill("SIGKILL"), 500);
    kill.unref();
    this.child.once("close", () => clearTimeout(kill));
  }

  private fail(error: Error): void {
    this.failure ??= error;
    for (const value of this.pending.values()) value.reject(this.failure);
    this.pending.clear();
  }

  private write(message: object): void {
    if (this.failure) return;
    const sent = { jsonrpc: "2.0", ...message };
    this.onTrace?.({ dir: "out", kind: "jsonrpc", message: sent });
    this.child.stdin.write(JSON.stringify(sent) + "\n");
  }

  private read(chunk: Buffer): void {
    if (this.failure) return;
    this.buffer += this.decoder.write(chunk);
    let end: number;
    while ((end = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 1);
      if (!line.trim()) continue;
      try {
        if (Buffer.byteLength(line) > maxMessageBytes) throw new Error();
        const message = JSON.parse(line);
        if (message?.jsonrpc !== "2.0") throw new Error();
        try {
          this.onTrace?.({ dir: "in", kind: "jsonrpc", message });
        } catch {
          // A log never breaks the connection.
        }
        this.receive(message);
      } catch {
        this.fail(new Error("Antigravity returned an invalid ACP message."));
        return;
      }
    }
    if (Buffer.byteLength(this.buffer) > maxMessageBytes)
      this.fail(new Error("Antigravity returned an oversized ACP message."));
  }

  private receive(message: {
    id?: RpcId;
    method?: string;
    params?: unknown;
    result?: unknown;
    error?: { code?: number; message?: unknown };
  }): void {
    const { id, method, params } = message;
    if (method && id !== undefined) {
      const handler = this.onRequest;
      if (method !== "session/request_permission") {
        this.write({ id, error: { code: -32601, message: "Method not supported" } });
      } else if (!handler) {
        this.write({ id, result: { outcome: { outcome: "cancelled" } } });
      } else {
        void handler(method, params).then(
          (result) => this.write({ id, result }),
          () => this.write({ id, result: { outcome: { outcome: "cancelled" } } }),
        );
      }
    } else if (method === "session/update") {
      this.onUpdate?.(params);
    } else if (id !== undefined) {
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      if (message.error)
        pending.reject(new AcpError(pending.method, message.error.code, message.error.message));
      else pending.resolve(message.result);
    }
  }
}

/**
 * The turn's log for an ACP connection: every message as it is, except the agent's text chunks, which are joined into one
 * "agent_message" event per run of chunks, so the log holds what the model wrote without a line per token. flush() writes what is held.
 */
export function acpTrace(
  trace: (event: { dir: "in" | "out"; kind: string; [field: string]: unknown }) => void,
) {
  let text = "",
    sessionId: unknown;
  const flush = () => {
    if (!text) return;
    trace({ dir: "in", kind: "agent_message", sessionId, text });
    text = "";
  };
  const on = (event: { dir: "out" | "in"; kind: string; message: unknown }) => {
    const message = event.message as { method?: string; params?: Record<string, any> } | null;
    const update = message?.params?.update;
    if (
      event.dir === "in" &&
      message?.method === "session/update" &&
      update?.sessionUpdate === "agent_message_chunk" &&
      update.content?.type === "text" &&
      typeof update.content.text === "string"
    ) {
      // Chunks of another session (agy may send them) are a run of their own.
      if (text && message.params?.sessionId !== sessionId) flush();
      sessionId = message.params?.sessionId;
      text += update.content.text;
      return;
    }
    flush();
    trace(event);
  };
  return Object.assign(on, { flush });
}
