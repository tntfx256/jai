import type {
  ToolCapabilityAccess,
  ToolCapabilityContext,
  ToolDescriptor,
  ToolDiscoveryService,
  ToolFailure,
  ToolIdentity,
  ToolOperation,
  ToolReadRef,
  ToolScope,
  ToolSearchRequest,
  ToolSearchReply,
  ToolReadReply,
} from "@jai/plugin-api/tools";
import type { ToolBinding, ToolExecution } from "./registry.ts";

export interface ToolDiscoveryAudit {
  operation: ToolOperation | "grant" | "revoke";
  outcome: "ok" | ToolFailure["status"];
  duration: number;
  count: number;
}
interface Clock {
  now(): number;
  schedule(delayMs: number, callback: () => void): () => void;
}
interface Origin {
  current(): unknown;
  run<T>(token: object, fn: () => T): T;
}
interface Grant {
  consumer: ToolIdentity;
  target: ToolIdentity;
  operation: ToolOperation;
  scope: Readonly<ToolScope>;
  descriptor: Readonly<Omit<ToolDescriptor, "handle">>;
}
interface Handle {
  binding: ToolBinding;
  grant: Grant;
  revision: string;
  operation: ToolOperation;
}
interface Ref {
  handle: Handle;
  key: string;
  producer?: Handle;
  producerKey?: string;
}
type FailureStatus = ToolFailure["status"];
const failure = (status: FailureStatus): ToolFailure => ({ status });
const identity = (binding: ToolBinding): ToolIdentity => ({
  name: binding.definition.name,
  id: binding.id,
  version: binding.version,
});
const same = (a: ToolIdentity, b: ToolIdentity) =>
  a.name === b.name && a.id === b.id && a.version === b.version;
const sameScope = (a: Readonly<ToolScope>, b: Readonly<ToolScope>) =>
  a.account === b.account && a.workspace === b.workspace;
const key = (consumer: ToolIdentity, target: ToolIdentity, operation: ToolOperation) =>
  JSON.stringify([
    consumer.name,
    consumer.id,
    consumer.version,
    target.name,
    target.id,
    target.version,
    operation,
  ]);
const bytes = (value: unknown): number => {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).length;
  } catch {
    return Infinity;
  }
};
// Copy bounded data once so later validation and serialization see the same values.
const snapshot = <T>(value: T): T | undefined => {
  let remaining = 65536;
  let nodes = 0;
  const seen = new Set<object>();
  const invalid = () => {
    throw Error("Invalid exchange");
  };
  const visit = (v: unknown, depth: number): unknown => {
    if (++nodes > 512 || depth > 8) return invalid();
    if (typeof v === "string") {
      remaining -= v.length;
      return remaining >= 0 ? v : invalid();
    }
    if (v === null || typeof v === "boolean") return v;
    if (typeof v === "number") return Number.isFinite(v) ? v : invalid();
    if (typeof v !== "object" || seen.has(v)) return invalid();
    seen.add(v);
    if (Array.isArray(v)) {
      if (Object.getPrototypeOf(v) !== Array.prototype) return invalid();
      const descriptors = Object.getOwnPropertyDescriptors(v);
      const length: unknown = Object.getOwnPropertyDescriptor(v, "length")?.value;
      if (typeof length !== "number" || !Number.isInteger(length) || length < 0 || length > 64)
        return invalid();
      if (
        Reflect.ownKeys(descriptors).some(
          (k) =>
            typeof k !== "string" ||
            (k !== "length" && (!/^(0|[1-9][0-9]*)$/.test(k) || Number(k) >= length)),
        )
      )
        return invalid();
      const copy: unknown[] = [];
      for (let i = 0; i < length; i++) {
        const descriptor = descriptors[String(i)];
        if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) return invalid();
        copy.push(visit(descriptor.value, depth + 1));
      }
      return copy;
    }
    const prototype = Object.getPrototypeOf(v);
    if (prototype !== Object.prototype && prototype !== null) return invalid();
    const descriptors = Object.getOwnPropertyDescriptors(v);
    const entries = Reflect.ownKeys(descriptors);
    if (entries.length > 16) return invalid();
    const copy: Record<string, unknown> = Object.create(null);
    for (const k of entries) {
      if (typeof k !== "string") return invalid();
      const d = descriptors[k];
      remaining -= k.length;
      if (remaining < 0 || !d?.enumerable || !("value" in d)) return invalid();
      copy[k] = visit(d.value, depth + 1);
    }
    return copy;
  };
  try {
    return visit(value, 0) as T;
  } catch {
    return undefined;
  }
};
const shape = (value: unknown, keys: readonly string[]): boolean =>
  !!value &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  Object.keys(value).every((key) => keys.includes(key));
const validIdentity = (v: ToolIdentity) =>
  !!v &&
  [v.name, v.id, v.version].every((s) => typeof s === "string" && s.length > 0 && s.length <= 256);
const validScope = (s: ToolScope) =>
  !!s &&
  typeof s === "object" &&
  !Array.isArray(s) &&
  Object.keys(s).every((k) => k === "account" || k === "workspace") &&
  [s.account, s.workspace].every(
    (v) => v === undefined || (typeof v === "string" && v.length > 0 && v.length <= 1024),
  );
const validKey = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= 4096;
const token = () => globalThis.crypto.randomUUID();
const clip = (s: string, limit: number) => {
  let out = "";
  let size = 0;
  for (const c of s) {
    const n = new TextEncoder().encode(c).length;
    if (size + n > limit) break;
    out += c;
    size += n;
  }
  return out;
};

export class ToolDiscoveryHost {
  private grants = new Map<string, Grant>();
  private mutations = new Map<string, number>();
  private active = 0;
  private readonly clock: Clock;
  private readonly audit: (event: ToolDiscoveryAudit) => void | Promise<void>;
  private readonly origin: Origin;
  constructor(options: {
    audit: (event: ToolDiscoveryAudit) => void | Promise<void>;
    origin: Origin;
    clock?: Clock;
  }) {
    this.audit = options.audit;
    this.origin = options.origin;
    this.clock = options.clock ?? {
      now: () => Date.now(),
      schedule: (delay, callback) => {
        const timer = setTimeout(callback, delay);
        return () => clearTimeout(timer);
      },
    };
  }
  async grant(
    input: {
      consumer: ToolIdentity;
      target: ToolIdentity;
      operation: ToolOperation;
      scope: ToolScope;
    },
    bindings: readonly ToolBinding[],
  ): Promise<{ status: "ok" } | ToolFailure> {
    if (
      !validIdentity(input?.consumer) ||
      !validIdentity(input?.target) ||
      !validScope(input?.scope) ||
      (input.operation !== "search" && input.operation !== "read") ||
      same(input.consumer, input.target)
    )
      return failure("invalid_request");
    if (!bindings.some((b) => same(identity(b), input.consumer))) return failure("unavailable");
    const binding = bindings.find((b) => same(identity(b), input.target));
    if (!binding?.provides?.[input.operation]) return failure("unavailable");
    const k = key(input.consumer, input.target, input.operation);
    const mutation = (this.mutations.get(k) ?? 0) + 1;
    this.mutations.set(k, mutation);
    const grant: Grant = {
      consumer: { ...input.consumer },
      target: { ...input.target },
      operation: input.operation,
      scope: Object.freeze({ ...input.scope }),
      descriptor: Object.freeze({
        ...identity(binding),
        description: binding.definition.description,
        operation: input.operation,
        apiVersion: 1,
      }),
    };
    const fits = () => {
      const prospective = [...this.grants.values()].filter(
        (g) => same(g.consumer, grant.consumer) && key(g.consumer, g.target, g.operation) !== k,
      );
      prospective.push(grant);
      return (
        prospective.length <= 32 &&
        bytes({
          status: "ok",
          tools: prospective.map((g) => ({
            ...g.descriptor,
            handle: "00000000-0000-0000-0000-000000000000",
          })),
        }) <= 8192
      );
    };
    if (!fits()) return failure("capacity");
    const start = this.clock.now();
    try {
      await this.audit({
        operation: "grant",
        outcome: "ok",
        duration: Math.max(0, this.clock.now() - start),
        count: 1,
      });
    } catch {
      return failure("unavailable");
    }
    if (this.mutations.get(k) !== mutation) return failure("denied");
    // Another grant may have completed while audit was pending.
    if (!fits()) return failure("capacity");
    this.grants.set(k, grant);
    return { status: "ok" };
  }
  async revoke(input: {
    consumer: ToolIdentity;
    target: ToolIdentity;
    operation: ToolOperation;
  }): Promise<{ status: "ok" } | ToolFailure> {
    if (
      !validIdentity(input?.consumer) ||
      !validIdentity(input?.target) ||
      (input.operation !== "search" && input.operation !== "read")
    )
      return failure("invalid_request");
    const k = key(input.consumer, input.target, input.operation);
    this.mutations.set(k, (this.mutations.get(k) ?? 0) + 1);
    this.grants.delete(k);
    try {
      void Promise.resolve(
        this.audit({ operation: "revoke", outcome: "ok", duration: 0, count: 1 }),
      ).catch(() => {});
    } catch {
      /* Revocation cannot be blocked by audit. */
    }
    return { status: "ok" };
  }
  settings(
    consumer: ToolIdentity,
    bindings: readonly ToolBinding[],
  ): Array<Omit<ToolDescriptor, "handle"> & { enabled: boolean; scope?: Readonly<ToolScope> }> {
    return bindings
      .filter((binding) => !same(identity(binding), consumer))
      .flatMap((binding) =>
        (["search", "read"] as const)
          .filter((op) => !!binding.provides?.[op])
          .map((operation) => ({
            ...identity(binding),
            description: binding.definition.description,
            operation,
            apiVersion: 1 as const,
            enabled: this.grants.has(key(consumer, identity(binding), operation)),
            ...(this.grants.has(key(consumer, identity(binding), operation))
              ? {
                  scope: { ...this.grants.get(key(consumer, identity(binding), operation))!.scope },
                }
              : {}),
          })),
      );
  }
  begin(input: {
    consumer: ToolBinding;
    bindings: readonly ToolBinding[];
    currentBindings: () => readonly ToolBinding[];
    context: ToolCapabilityContext;
    signal: AbortSignal;
    available: (binding: ToolBinding, scope: Readonly<ToolScope>) => boolean;
    execution: (
      binding: ToolBinding,
      scope: Readonly<ToolScope>,
      signal: AbortSignal,
    ) => ToolExecution;
  }): {
    tools: ToolDiscoveryService;
    run<T>(fn: () => T): T;
    close(): void;
    selectItem(readerHandle: string, itemKey: string): ToolReadRef | null;
  } {
    const root = {};
    const leaf = {};
    const consumer = identity(input.consumer);
    const handles = new Map<string, Handle>();
    const refs = new Map<string, Ref>();
    const invalidHandles = new WeakSet<Handle>();
    const invalidRefs = new WeakSet<Ref>();
    let closed = false;
    let calls = 0;
    let active = 0;
    const closeListeners = new Set<() => void>();
    const byBinding = new Map<string, string>();
    const providerAccess = (binding: ToolBinding, grant: Grant): ToolCapabilityAccess | null =>
      this.origin.run(leaf, () => {
        const value = binding.provides?.[grant.operation]?.access(grant.scope, input.context);
        if (!value) return null;
        const { revision, contains } = value;
        if (typeof revision !== "string" || typeof contains !== "function") return null;
        return { revision, contains: (item) => contains.call(value, item) };
      });
    const access = (h: Handle): ToolCapabilityAccess | null => {
      try {
        if (invalidHandles.has(h)) return null;
        if (
          closed ||
          input.signal.aborted ||
          this.grants.get(key(consumer, identity(h.binding), h.operation)) !== h.grant ||
          !input.currentBindings().includes(h.binding) ||
          !input.currentBindings().includes(input.consumer) ||
          !input.available(h.binding, h.grant.scope)
        ) {
          invalidHandles.add(h);
          return null;
        }
        // Revisions must be monotonic and never reused after access changes or restoration.
        const a = providerAccess(h.binding, h.grant);
        if (!a || a.revision !== h.revision) {
          invalidHandles.add(h);
          return null;
        }
        return a;
      } catch {
        invalidHandles.add(h);
        return null;
      }
    };
    const contains = (h: Handle, item: string) => {
      try {
        return this.origin.run(leaf, () => access(h)?.contains(item) === true);
      } catch {
        return false;
      }
    };
    const issueHandle = (binding: ToolBinding, operation: ToolOperation): string | null => {
      if (same(identity(binding), consumer)) return null;
      const grant = this.grants.get(key(consumer, identity(binding), operation));
      if (!grant || !binding.provides?.[operation] || !input.currentBindings().includes(binding))
        return null;
      try {
        if (!input.available(binding, grant.scope)) return null;
        const a = providerAccess(binding, grant);
        if (!a) return null;
        const existing = byBinding.get(key(consumer, identity(binding), operation));
        if (existing) {
          const old = handles.get(existing);
          if (
            old &&
            !invalidHandles.has(old) &&
            old.binding === binding &&
            old.grant === grant &&
            old.revision === a.revision
          )
            return existing;
        }
        const id = token();
        handles.set(id, { binding, grant, revision: a.revision, operation });
        byBinding.set(key(consumer, identity(binding), operation), id);
        return id;
      } catch {
        return null;
      }
    };
    const issueRef = (
      h: Handle,
      item: string,
      producer?: Handle,
      producerKey?: string,
    ): ToolReadRef | null => {
      if (
        h.operation !== "read" ||
        !validKey(item) ||
        !contains(h, item) ||
        (producer &&
          (!producerKey ||
            !sameScope(h.grant.scope, producer.grant.scope) ||
            !contains(producer, producerKey)))
      )
        return null;
      const handle = [...handles].find(([, v]) => v === h)?.[0];
      if (!handle) return null;
      const ref = token();
      refs.set(ref, { handle: h, key: item, producer, producerKey });
      return { readerHandle: handle, itemRef: ref };
    };
    const isRoot = () => !closed && !input.signal.aborted && this.origin.current() === root;
    const dispatch = async <
      T,
      R extends Extract<ToolSearchReply | ToolReadReply, { status: "ok" }>,
    >(
      operation: ToolOperation,
      h: Handle,
      validate: () => boolean,
      work: (signal: AbortSignal) => Promise<T>,
      build: (value: T) => R | null,
    ): Promise<R | ToolFailure> => {
      const start = this.clock.now();
      if (!isRoot() || !access(h) || !validate())
        return auditFailure(
          operation,
          input.signal.aborted || closed ? "cancelled" : "denied",
          start,
        );
      if (calls >= 8 || active >= 3 || this.active >= 8)
        return auditFailure(operation, "capacity", start);
      calls++;
      active++;
      this.active++;
      const controller = new AbortController();
      let finished = false;
      let cancelWait: () => void = () => {};
      let stopTimer: () => void = () => {};
      const interrupted = new Promise<ToolFailure>((resolve) => {
        const abort = () => {
          controller.abort();
          resolve(failure("cancelled"));
        };
        input.signal.addEventListener("abort", abort, { once: true });
        closeListeners.add(abort);
        if (input.signal.aborted || closed) abort();
        cancelWait = () => {
          input.signal.removeEventListener("abort", abort);
          closeListeners.delete(abort);
        };
        stopTimer = this.clock.schedule(2000, () => {
          controller.abort();
          resolve(failure("timed_out"));
        });
      });
      const task = (async () => {
        try {
          // The consumer may have queued this call just before returning. Give its completion
          // handler a chance to close the root before beginning any native work.
          await Promise.resolve();
          if (controller.signal.aborted || closed || input.signal.aborted)
            return failure("cancelled");
          if (!access(h) || !validate()) return failure("denied");
          const value = await this.origin.run(leaf, () => work(controller.signal));
          const copy = this.origin.run(leaf, () => snapshot(value));
          if (copy === undefined || bytes(copy) > 65536) return failure("unavailable");
          const result = this.origin.run(leaf, () => build(copy));
          if (!result) return failure("denied");
          await this.origin.run(leaf, () =>
            this.audit({
              operation,
              outcome: "ok",
              duration: Math.max(0, this.clock.now() - start),
              count: "hits" in result ? result.hits.length : 1,
            }),
          );
          if (
            closed ||
            input.signal.aborted ||
            controller.signal.aborted ||
            this.clock.now() - start >= 2000 ||
            !access(h) ||
            !validate()
          )
            return failure(
              input.signal.aborted || closed
                ? "cancelled"
                : this.clock.now() - start >= 2000
                  ? "timed_out"
                  : "denied",
            );
          return result;
        } catch {
          return failure("unavailable");
        }
      })();
      // Keep the slot until the target and required audit have settled, even if the caller stopped waiting.
      void task.finally(() => {
        finished = true;
        active--;
        this.active--;
      });
      let result = await Promise.race([task, interrupted]);
      if (
        result.status === "ok" &&
        (closed ||
          input.signal.aborted ||
          controller.signal.aborted ||
          this.clock.now() - start >= 2000 ||
          !access(h) ||
          !validate())
      ) {
        result = failure(
          closed || input.signal.aborted
            ? "cancelled"
            : this.clock.now() - start >= 2000
              ? "timed_out"
              : "denied",
        );
      }
      cancelWait();
      stopTimer();
      if (!finished && result.status !== "ok") controller.abort();
      if (result.status !== "ok") auditFailure(operation, result.status, start);
      return result;
    };
    const auditFailure = (operation: ToolOperation, status: FailureStatus, started: number) => {
      try {
        void Promise.resolve(
          this.origin.run(leaf, () =>
            this.audit({
              operation,
              outcome: status,
              duration: Math.max(0, this.clock.now() - started),
              count: 0,
            }),
          ),
        ).catch(() => {});
      } catch {
        /* A failed audit cannot produce evidence. */
      }
      return failure(status);
    };
    const tools: ToolDiscoveryService = {
      discoverTools: async (operation) => {
        if (!isRoot()) return failure(input.signal.aborted || closed ? "cancelled" : "denied");
        if (!input.currentBindings().includes(input.consumer)) return failure("denied");
        if (operation !== "search" && operation !== "read") return failure("invalid_request");
        const list: ToolDescriptor[] = [];
        for (const binding of input.bindings) {
          const handle = issueHandle(binding, operation);
          const issued = handle && handles.get(handle);
          if (handle && issued) list.push({ ...issued.grant.descriptor, handle });
        }
        if (list.length > 32 || bytes({ status: "ok", tools: list }) > 8192)
          return failure("capacity");
        return { status: "ok", tools: list };
      },
      search: async (handle, request: ToolSearchRequest) => {
        const started = this.clock.now();
        const copy = snapshot(request);
        if (
          typeof handle !== "string" ||
          handle.length > 128 ||
          !copy ||
          !shape(copy, ["query", "limit"]) ||
          typeof copy.query !== "string" ||
          copy.query.length > 1024 ||
          !copy.query.trim() ||
          [...copy.query].length > 512 ||
          (copy.limit !== undefined &&
            (!Number.isInteger(copy.limit) || copy.limit < 1 || copy.limit > 10)) ||
          bytes({ handle, request: copy }) > 4096
        )
          return auditFailure("search", "invalid_request", started);
        const query = copy.query;
        const limit = copy.limit ?? 6;
        const h = handles.get(handle);
        if (!h || h.operation !== "search") return auditFailure("search", "denied", started);
        const checked: Array<{ h: Handle; item: string }> = [];
        return dispatch(
          "search",
          h,
          () => checked.every((v) => contains(v.h, v.item)),
          async (signal) => {
            const execution = input.execution(h.binding, h.grant.scope, signal);
            delete execution.tools;
            return h.binding.provides!.search!.run({ query, limit }, h.grant.scope, execution);
          },
          (value) => {
            if (
              !shape(value, ["hits", "hasMore"]) ||
              !Array.isArray(value.hits) ||
              typeof value.hasMore !== "boolean" ||
              value.hits.length > 10
            )
              return null;
            const hits: Array<{ excerpt: string; attribution: string; readRef?: ToolReadRef }> = [];
            let truncated = value.hasMore || value.hits.length > limit;
            for (const hit of value.hits) {
              if (
                !shape(hit, ["itemKey", "excerpt", "attribution", "reader"]) ||
                !validKey(hit.itemKey) ||
                typeof hit.excerpt !== "string" ||
                typeof hit.attribution !== "string" ||
                !contains(h, hit.itemKey)
              )
                return null;
              checked.push({ h, item: hit.itemKey });
              if (
                hit.reader !== undefined &&
                (!shape(hit.reader, ["name", "itemKey"]) ||
                  typeof hit.reader.name !== "string" ||
                  !validKey(hit.reader.itemKey))
              )
                return null;
            }
            for (const hit of value.hits.slice(0, limit)) {
              const excerpt = clip(hit.excerpt, 2048);
              if (excerpt !== hit.excerpt) truncated = true;
              const entry: { excerpt: string; attribution: string; readRef?: ToolReadRef } = {
                excerpt,
                attribution: hit.attribution,
              };
              if (hit.reader) {
                const binding = input.bindings.find((b) => b.definition.name === hit.reader!.name);
                const id = binding && issueHandle(binding, "read");
                const reader = id && handles.get(id);
                if (
                  reader &&
                  sameScope(h.grant.scope, reader.grant.scope) &&
                  contains(reader, hit.reader.itemKey)
                ) {
                  checked.push({ h: reader, item: hit.reader.itemKey });
                  const ref = issueRef(reader, hit.reader.itemKey, h, hit.itemKey);
                  if (ref) entry.readRef = ref;
                }
              }
              if (bytes({ status: "ok", hits: [...hits, entry], truncated: true }) > 8192) {
                truncated = true;
                break;
              }
              hits.push(entry);
            }
            if (bytes({ status: "ok", hits, truncated }) > 8192) {
              hits.pop();
              truncated = true;
            }
            return { status: "ok", hits, truncated };
          },
        );
      },
      read: async (readerHandle, itemRef) => {
        const started = this.clock.now();
        if (
          typeof readerHandle !== "string" ||
          readerHandle.length > 128 ||
          typeof itemRef !== "string" ||
          itemRef.length > 128 ||
          bytes({ readerHandle, itemRef }) > 4096
        )
          return auditFailure("read", "invalid_request", started);
        const h = handles.get(readerHandle);
        const ref = refs.get(itemRef);
        if (!h || h.operation !== "read" || !ref || ref.handle !== h)
          return auditFailure("read", "denied", started);
        const validate = () => {
          if (invalidRefs.has(ref)) return false;
          const allowed =
            contains(h, ref.key) &&
            (!ref.producer || (!!ref.producerKey && contains(ref.producer, ref.producerKey)));
          if (!allowed) invalidRefs.add(ref);
          return allowed;
        };
        return dispatch(
          "read",
          h,
          validate,
          async (signal) => {
            const execution = input.execution(h.binding, h.grant.scope, signal);
            delete execution.tools;
            return h.binding.provides!.read!.run(ref.key, h.grant.scope, execution);
          },
          (value) => {
            if (
              !shape(value, ["itemKey", "text", "attribution", "truncated"]) ||
              value.itemKey !== ref.key ||
              typeof value.text !== "string" ||
              typeof value.attribution !== "string" ||
              typeof value.truncated !== "boolean"
            )
              return null;
            let text = value.text;
            let truncated = value.truncated;
            if (bytes({ status: "ok", text, attribution: value.attribution, truncated }) > 8192) {
              const budget =
                8192 -
                bytes({ status: "ok", text: "", attribution: value.attribution, truncated: true });
              if (budget < 0) return null;
              const chars = [...clip(text, budget)];
              let low = 0;
              let high = Math.min(chars.length, [...text].length - 1);
              while (low < high) {
                const mid = Math.ceil((low + high) / 2);
                if (
                  bytes({
                    status: "ok",
                    text: chars.slice(0, mid).join(""),
                    attribution: value.attribution,
                    truncated: true,
                  }) <= 8192
                )
                  low = mid;
                else high = mid - 1;
              }
              text = chars.slice(0, low).join("");
              truncated = true;
            }
            return { status: "ok", text, attribution: value.attribution, truncated };
          },
        );
      },
    };
    return {
      tools: Object.freeze(tools),
      run: (fn) => this.origin.run(root, fn),
      close: () => {
        closed = true;
        for (const abort of closeListeners) abort();
        handles.clear();
        byBinding.clear();
        refs.clear();
      },
      selectItem: (readerHandle, itemKey) => {
        if (closed || input.signal.aborted) return null;
        const h = handles.get(readerHandle);
        return h ? issueRef(h, itemKey) : null;
      },
    };
  }
}
