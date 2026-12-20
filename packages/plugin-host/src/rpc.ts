import {
  type ErrorCode,
  type Frame,
  type Identity,
  type Value,
  MAX_IN_FLIGHT,
  PluginRpcError,
  makeFrame,
  validIdentity,
  validateFrame,
} from "./wire.ts";

/** The process transport is owned by the supervisor. All messages crossing it must use the same wire. */
export interface Transport {
  send(frame: Frame): void | Promise<void>;
  onMessage(listener: (frame: unknown) => void): () => void;
  onClose(listener: () => void): () => void;
  close(): void;
}
export type Check = (value: Value) => boolean;
export interface Method {
  args: Check;
  result: Check;
  event?: Check;
  /** An initiated mutation may have committed when the connection or cancellation interrupted its reply. */
  mutates?: boolean;
  timeoutMs?: number;
}
export interface Invocation {
  handle: string | null;
  signal: AbortSignal;
  /** Resolves only after the caller has read the event. Only one unacknowledged event is allowed. */
  emit(value: Value): Promise<void>;
}
export interface Handler extends Method {
  run(args: Value, invocation: Invocation): Value | Promise<Value>;
}
export interface CallOptions {
  handle?: string;
  signal?: AbortSignal;
  onEvent?: (value: Value) => void | Promise<void>;
}
interface Pending {
  method: Method;
  options: CallOptions;
  sequence: number;
  reading: boolean;
  finish(error: Error | null, value?: Value): void;
}
interface Running {
  controller: AbortController;
  method: Handler;
  sequence: number;
  ack?: { resolve(): void; reject(error: Error): void };
  timer: ReturnType<typeof setTimeout>;
}
const DEFAULT_TIMEOUT = 30_000;
const MAX_TIMEOUT = 20 * 60_000;
const timeoutOf = (method: Method) => {
  const timeout = method.timeoutMs ?? DEFAULT_TIMEOUT;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > MAX_TIMEOUT)
    throw new Error("Invalid plugin method timeout");
  return timeout;
};
const interruption = (method: Method, code: ErrorCode) =>
  new PluginRpcError(method.mutates ? "OUTCOME_UNKNOWN" : code);

/** One peer per child process and activation generation. Reverse calls use the same protocol with their own increasing IDs. */
export class RpcPeer {
  readonly #transport: Transport;
  readonly #identity: Identity;
  readonly #outbound: ReadonlyMap<string, Method>;
  readonly #inbound: ReadonlyMap<string, Handler>;
  readonly #pending = new Map<number, Pending>();
  readonly #running = new Map<number, Running>();
  readonly #unlisten: (() => void)[];
  readonly #protocolFault: () => void;
  #issued = 0;
  #received = 0;
  #closed = false;

  constructor(options: {
    transport: Transport;
    identity: Identity;
    outbound: ReadonlyMap<string, Method>;
    inbound: ReadonlyMap<string, Handler>;
    onProtocolFault: () => void;
  }) {
    if (!validIdentity(options.identity)) throw new Error("Invalid plugin session identity");
    this.#transport = options.transport;
    this.#identity = { ...options.identity };
    this.#outbound = new Map(options.outbound);
    this.#inbound = new Map(options.inbound);
    this.#protocolFault = options.onProtocolFault;
    for (const method of [...this.#outbound.values(), ...this.#inbound.values()]) timeoutOf(method);
    this.#unlisten = [
      this.#transport.onMessage((input) => {
        void this.#receive(input).catch(() => this.#fault());
      }),
      this.#transport.onClose(() => this.close()),
    ];
  }

  call(methodName: string, args: Value, options: CallOptions = {}): Promise<Value> {
    if (this.#closed) return Promise.reject(new PluginRpcError("CAPABILITY_UNAVAILABLE"));
    const method = this.#outbound.get(methodName);
    if (!method || !method.args(args) || (options.onEvent && !method.event))
      return Promise.reject(new PluginRpcError("INVALID_ARGUMENT"));
    if (options.signal?.aborted) return Promise.reject(new PluginRpcError("CANCELLED"));
    if (this.#pending.size >= MAX_IN_FLIGHT) return Promise.reject(new PluginRpcError("BUSY"));
    const id = ++this.#issued;
    let frame: Frame;
    try {
      frame = makeFrame(this.#identity, {
        kind: "request",
        id,
        method: methodName,
        args,
        handle: options.handle ?? null,
      });
    } catch {
      return Promise.reject(new PluginRpcError("INVALID_ARGUMENT"));
    }
    return new Promise((resolve, reject) => {
      const finish = (error: Error | null, value?: Value) => {
        if (!this.#pending.delete(id)) return;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", abort);
        if (error) reject(error);
        else resolve(value!);
      };
      const cancel = (code: ErrorCode) => {
        if (!this.#pending.has(id)) return;
        finish(interruption(method, code));
        this.#send(makeFrame(this.#identity, { kind: "cancel", id }));
      };
      const abort = () => cancel("CANCELLED");
      const timer = setTimeout(() => cancel("TIMED_OUT"), timeoutOf(method));
      this.#pending.set(id, { method, options, sequence: 0, reading: false, finish });
      options.signal?.addEventListener("abort", abort, { once: true });
      this.#send(frame);
    });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const off of this.#unlisten) off();
    for (const pending of this.#pending.values())
      pending.finish(interruption(pending.method, "CAPABILITY_UNAVAILABLE"));
    for (const id of this.#running.keys()) this.#end(id);
    this.#transport.close();
  }

  #fault(): void {
    if (this.#closed) return;
    this.close();
    this.#protocolFault();
  }

  #send(frame: Frame): void {
    if (this.#closed) return;
    try {
      Promise.resolve(this.#transport.send(frame)).catch(() => this.close());
    } catch {
      this.close();
    }
  }

  #end(id: number): Running | undefined {
    const running = this.#running.get(id);
    if (!running) return undefined;
    this.#running.delete(id);
    clearTimeout(running.timer);
    running.controller.abort();
    running.ack?.reject(new PluginRpcError("CANCELLED"));
    return running;
  }

  async #receive(input: unknown): Promise<void> {
    if (this.#closed) return;
    const frame = validateFrame(input, this.#identity);
    if (frame.kind === "request") {
      this.#request(frame);
      return;
    }
    if (frame.kind === "cancel" || frame.kind === "ack") {
      const running = this.#running.get(frame.id);
      if (!running) {
        if (frame.id <= this.#received) return; // previously cancelled or completed
        throw new PluginRpcError("INVALID_ARGUMENT");
      }
      if (frame.kind === "cancel") {
        this.#end(frame.id);
        return;
      }
      if (!running.ack || frame.sequence !== running.sequence)
        throw new PluginRpcError("INVALID_ARGUMENT");
      const ack = running.ack;
      delete running.ack;
      ack.resolve();
      return;
    }
    const pending = this.#pending.get(frame.id);
    if (!pending) {
      if (frame.id <= this.#issued) return; // quarantined late replies after cancellation cannot start work again
      throw new PluginRpcError("INVALID_ARGUMENT");
    }
    if (pending.reading) throw new PluginRpcError("INVALID_ARGUMENT");
    if (frame.kind === "result") {
      if (!pending.method.result(frame.value)) throw new PluginRpcError("INVALID_ARGUMENT");
      pending.finish(null, frame.value);
    } else if (frame.kind === "error") {
      pending.finish(new PluginRpcError(frame.code));
    } else {
      if (!pending.method.event?.(frame.value) || frame.sequence !== pending.sequence + 1)
        throw new PluginRpcError("INVALID_ARGUMENT");
      pending.sequence = frame.sequence;
      pending.reading = true;
      try {
        await pending.options.onEvent?.(frame.value);
      } catch {
        pending.finish(interruption(pending.method, "CANCELLED"));
        this.#send(makeFrame(this.#identity, { kind: "cancel", id: frame.id }));
        return;
      }
      pending.reading = false;
      if (this.#pending.get(frame.id) !== pending) return;
      this.#send(
        makeFrame(this.#identity, { kind: "ack", id: frame.id, sequence: frame.sequence }),
      );
    }
  }

  #request(frame: Extract<Frame, { kind: "request" }>): void {
    if (frame.id <= this.#received) throw new PluginRpcError("INVALID_ARGUMENT");
    this.#received = frame.id;
    const replyError = (code: ErrorCode) =>
      this.#send(makeFrame(this.#identity, { kind: "error", id: frame.id, code }));
    const method = this.#inbound.get(frame.method);
    if (!method) {
      replyError("PERMISSION_DENIED");
      return;
    }
    if (!method.args(frame.args)) {
      replyError("INVALID_ARGUMENT");
      return;
    }
    if (this.#running.size >= MAX_IN_FLIGHT) {
      replyError("BUSY");
      return;
    }
    const controller = new AbortController();
    const running: Running = {
      method,
      controller,
      sequence: 0,
      timer: setTimeout(() => {
        if (this.#end(frame.id)) replyError(interruption(method, "TIMED_OUT").code);
      }, timeoutOf(method)),
    };
    this.#running.set(frame.id, running);
    const done = () => this.#running.get(frame.id) !== running;
    const emit = async (value: Value) => {
      if (done() || controller.signal.aborted) throw new PluginRpcError("CANCELLED");
      if (!method.event?.(value) || running.ack) throw new PluginRpcError("INVALID_ARGUMENT");
      const event = makeFrame(this.#identity, {
        kind: "event",
        id: frame.id,
        sequence: ++running.sequence,
        value,
      });
      await new Promise<void>((resolve, reject) => {
        running.ack = { resolve, reject };
        this.#send(event);
      });
    };
    void Promise.resolve()
      .then(() => {
        controller.signal.throwIfAborted();
        return method.run(frame.args, { signal: controller.signal, handle: frame.handle, emit });
      })
      .then((value) => {
        if (done()) return;
        if (running.ack || !method.result(value)) throw new PluginRpcError("INVALID_ARGUMENT");
        const result = makeFrame(this.#identity, { kind: "result", id: frame.id, value });
        this.#end(frame.id);
        this.#send(result);
      })
      .catch((error: unknown) => {
        if (done()) return;
        this.#end(frame.id);
        // Errors cross the wire as fixed codes. Never transmit an arbitrary exception, path or secret.
        replyError(error instanceof PluginRpcError ? error.code : "INTERNAL_ERROR");
      });
  }
}
