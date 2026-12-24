import { randomUUID } from "node:crypto";
import {
  operationForCall,
  type OperationGrant,
  type PermissionContext,
} from "./operation-permissions.ts";
import type { PluginFailure } from "./plugin-failure.ts";
import { type Identity, type Value, PluginRpcError } from "./wire.ts";
import { type CallOptions, type Handler, type Invocation, type Method, RpcPeer } from "./rpc.ts";
import type { LaunchedPlugin, LaunchPlugin, PluginLauncher } from "./node-launcher.ts";

export type PluginStatus =
  | "off"
  | "starting"
  | "ready"
  | "stopping"
  | "unavailable"
  | "revoked"
  | "quarantined";
/** Constructed by the verified store, never accepted from a plugin message. */
export interface InstalledBinding extends Omit<LaunchPlugin, "identity"> {
  id: string;
  version: string;
  principal: string;
  sha256: string;
}
export interface Authority {
  chatId: string;
  turnId: string;
  ownerChatId: string;
  permissions: ReadonlySet<string>;
  accountId?: string;
  /** Host-generated invocation identifier for parallel scoped reverse services. */
  invocationId?: string;
  /** Host-only proof of a direct UI action. Never accepted from the plugin wire. */
  userPresent?: boolean;
}
export interface ServiceInvocation extends Invocation {
  /** Must be called at the actual host mutation boundary after asynchronous preparation. */
  check(): void;
}
export interface Service extends Method {
  /** Check current host grants and authoritative scope immediately before invoking the service. */
  allowed(binding: InstalledBinding, authority: Authority, args: Value): boolean;
  run(
    args: Value,
    invocation: ServiceInvocation,
    authority: Authority,
    binding: InstalledBinding,
  ): Value | Promise<Value>;
}
export interface PluginPolicy {
  /** Re-read verified store/trust state before starting and throughout the lifetime. */
  current(binding: InstalledBinding): boolean;
  /** The host selects allowed methods for the manifest and approved claims. */
  outbound(binding: InstalledBinding): ReadonlyMap<string, Method>;
  services(binding: InstalledBinding): ReadonlyMap<string, Service>;
  /**
   * The same few calls for every kind of plugin, each of which reaches only the calling plugin's own data. They need no permission,
   * neither from the part that called the plugin nor from the person, but like every call they work only while JAI calls the plugin.
   */
  base?(binding: InstalledBinding): ReadonlyMap<string, Service>;
  onStatus(binding: InstalledBinding, status: PluginStatus): void;
  /** A recorded failure appeared or cleared without a status change. */
  onFailure?(binding: InstalledBinding): void;
  permissionContext?(authority: Authority): PermissionContext;
  authorizeOperation?(
    binding: InstalledBinding,
    operation: string,
    context: PermissionContext,
    signal: AbortSignal,
  ): Promise<OperationGrant>;
  /** Observe only a validated actual method result. Host lifecycle accounting must not change its outcome. */
  onUse?(
    binding: InstalledBinding,
    authority: Authority,
    method: string,
    result: Value,
    qualified?: boolean,
  ): void;
}
interface CallScope {
  authority: Authority;
  controller: AbortController;
  permissionContext?: PermissionContext;
  grants: Map<string, Promise<OperationGrant>>;
  resolvedGrants: Set<OperationGrant>;
}
interface Active {
  binding: InstalledBinding;
  identity: Identity;
  process: LaunchedPlugin;
  peer: RpcPeer;
  status: PluginStatus;
  scopes: Map<string, CallScope>;
  leases: Set<AbortController>;
  idleListeners: Set<() => void>;
}
export interface PluginLease {
  call(
    method: string,
    args: Value,
    authority: Authority,
    options?: Omit<CallOptions, "handle">,
  ): Promise<Value>;
  release(): void;
}
/** A subordinate effect must still be authorized by every resolved enclosing semantic grant. */
function checkScopeGrants(scope: CallScope) {
  for (const grant of scope.resolvedGrants) grant.check();
}

function shareGrant(scope: CallScope, operation: string, approval: Promise<OperationGrant>) {
  const pending = approval.then((grant) => {
    scope.resolvedGrants.add(grant);
    return grant;
  });
  scope.grants.set(operation, pending);
  return pending;
}

const readyMethod: Method = {
  args: (value) => value === null,
  result: (value) => value === true,
  timeoutMs: 10_000,
};

/** A verified generation is pinned until its leases end. Trust revocation immediately closes admission and aborts work. */
export class PluginSupervisor {
  readonly #launcher: PluginLauncher;
  readonly #policy: PluginPolicy;
  readonly #active = new Map<string, Active>();
  readonly #generation = new Map<string, number>();
  readonly #status = new Map<string, PluginStatus>();
  readonly #operations = new Map<string, Promise<unknown>>();
  readonly #failures = new Map<string, PluginFailure>();
  /** Methods whose latest call failed, so one method's success cannot hide another's failure. */
  readonly #failedCalls = new Map<string, Set<string>>();
  readonly #lifecycleRevision = new Map<string, number>();
  #closed = false;

  constructor(launcher: PluginLauncher, policy: PluginPolicy) {
    this.#launcher = launcher;
    this.#policy = policy;
  }
  status(id: string): PluginStatus {
    return this.#status.get(id) ?? "off";
  }
  failure(id: string): PluginFailure | null {
    return this.#failures.get(id) ?? (this.#failedCalls.get(id)?.size ? "call-failed" : null);
  }
  #forgetFailures(id: string): void {
    this.#failures.delete(id);
    this.#failedCalls.delete(id);
  }

  activate(binding: InstalledBinding): Promise<void> {
    const revision = this.#lifecycleRevision.get(binding.id) ?? 0;
    return this.#serial(binding.id, async () => {
      if (
        this.#closed ||
        (this.#lifecycleRevision.get(binding.id) ?? 0) !== revision ||
        this.status(binding.id) === "quarantined"
      )
        throw new PluginRpcError("CAPABILITY_UNAVAILABLE");
      const running = this.#active.get(binding.id);
      if (running) {
        if (
          running.status === "ready" &&
          running.binding.sha256 === binding.sha256 &&
          running.binding.principal === binding.principal &&
          this.#policy.current(running.binding)
        )
          return;
        throw new PluginRpcError("BUSY");
      }
      this.#forgetFailures(binding.id);
      if (!this.#policy.current(binding)) {
        this.#set(binding, "unavailable");
        throw new PluginRpcError("CAPABILITY_UNAVAILABLE");
      }
      this.#set(binding, "starting");
      const generation = (this.#generation.get(binding.id) ?? 0) + 1;
      this.#generation.set(binding.id, generation);
      const identity = { generation, session: randomUUID() };
      const scopes = new Map<string, CallScope>();
      let outbound: Map<string, Method>;
      let base: ReadonlyMap<string, Service>;
      let reviewedServices: ReadonlyMap<string, Service>;
      try {
        outbound = new Map(this.#policy.outbound(binding));
        base = this.#policy.base?.(binding) ?? new Map();
        reviewedServices = new Map([...this.#policy.services(binding), ...base]);
      } catch (error) {
        this.#failures.set(binding.id, "start-failed");
        this.#set(binding, "unavailable");
        throw error;
      }
      outbound.set("runtime.ready", readyMethod);
      let active: Active;
      const services = new Map<string, Handler>();
      for (const [name, service] of reviewedServices) {
        services.set(name, {
          ...service,
          run: async (args, invocation) => {
            const scope = invocation.handle ? scopes.get(invocation.handle) : undefined;
            const check = () => {
              if (
                !scope ||
                !invocation.handle ||
                scopes.get(invocation.handle) !== scope ||
                scope.controller.signal.aborted ||
                invocation.signal.aborted ||
                !this.#usable(active, true) ||
                (!base.has(name) && !scope.authority.permissions.has(name)) ||
                !service.allowed(binding, scope.authority, args)
              ) {
                throw new PluginRpcError("PERMISSION_DENIED");
              }
            };
            check();
            checkScopeGrants(scope!);
            const signal = AbortSignal.any([invocation.signal, scope!.controller.signal]);
            const operation =
              this.#policy.authorizeOperation && !base.has(name)
                ? operationForCall(name, args, "in")
                : null;
            const shared = operation ? scope!.grants.get(operation) : undefined;
            let grant: OperationGrant | undefined;
            let own = false;
            if (operation && this.#policy.authorizeOperation && scope!.permissionContext) {
              if (shared) grant = await shared;
              else {
                const approval = this.#policy.authorizeOperation(
                  binding,
                  operation,
                  scope!.permissionContext,
                  operation === "planner.read" ? scope!.controller.signal : signal,
                );
                // The intended Planner read may need several account queries in one scoped invocation.
                // Share its grant only inside that invocation; each service still checks its exact scope.
                if (operation === "planner.read") {
                  grant = await shareGrant(scope!, operation, approval);
                } else {
                  own = true;
                  grant = await approval;
                }
              }
            }
            const checkEffect = () => {
              check();
              checkScopeGrants(scope!);
              grant?.check();
            };
            try {
              checkEffect();
              const value = await service.run(
                args,
                { ...invocation, signal, check: checkEffect },
                scope!.authority,
                binding,
              );
              // A committed close/sign-out can consume its own service scope. Recheck the
              // operation permit and generation without requiring the consumed resource again.
              signal.throwIfAborted();
              if (!this.#usable(active, true)) throw new PluginRpcError("PERMISSION_DENIED");
              checkScopeGrants(scope!);
              grant?.check();
              if (own) grant?.finish(true);
              return value;
            } catch (error) {
              if (own) grant?.finish(false);
              throw error;
            }
          },
        });
      }
      let process: LaunchedPlugin;
      try {
        process = this.#launcher.launch({
          ...binding,
          identity,
          serviceName: `${binding.id} ${binding.version}`,
        });
      } catch (error) {
        this.#failures.set(binding.id, "start-failed");
        this.#set(binding, "unavailable");
        throw error;
      }
      let peer: RpcPeer;
      try {
        peer = new RpcPeer({
          transport: process.transport,
          identity,
          outbound,
          inbound: services,
          onProtocolFault: () => {
            if (active)
              this.#quarantine(active, active.status === "starting" ? "start-failed" : "protocol");
          },
        });
      } catch (error) {
        await process.stop();
        this.#failures.set(binding.id, "start-failed");
        this.#set(binding, "unavailable");
        throw error;
      }
      active = {
        binding,
        identity,
        process,
        peer,
        status: "starting",
        scopes,
        leases: new Set(),
        idleListeners: new Set(),
      };
      this.#active.set(binding.id, active);
      void process.exited.then(() => {
        if (active.status === "ready" || active.status === "starting")
          this.#quarantine(active, active.status === "starting" ? "start-failed" : "stopped");
      });
      try {
        await peer.call("runtime.ready", null);
        if (active.status !== "starting" || !this.#policy.current(binding) || this.#closed)
          throw new PluginRpcError("CAPABILITY_UNAVAILABLE");
        active.status = "ready";
        this.#set(binding, "ready");
      } catch (error) {
        const timedOut = error instanceof PluginRpcError && error.code === "TIMED_OUT";
        this.#quarantine(active, timedOut ? "start-timeout" : "start-failed");
        await process.stop();
        throw error;
      }
    });
  }

  acquire(id: string, expected?: Pick<InstalledBinding, "principal" | "sha256">): PluginLease {
    const active = this.#active.get(id);
    if (
      !active ||
      (expected &&
        (active.binding.principal !== expected.principal ||
          active.binding.sha256 !== expected.sha256)) ||
      !this.#usable(active)
    )
      throw new PluginRpcError("CAPABILITY_UNAVAILABLE");
    const lease = new AbortController();
    active.leases.add(lease);
    let released = false;
    return {
      call: async (method, args, authority, options = {}) => {
        if (released || lease.signal.aborted || !this.#usable(active, true))
          throw new PluginRpcError("CAPABILITY_UNAVAILABLE");
        if (method === "runtime.ready") throw new PluginRpcError("PERMISSION_DENIED");
        const handle = randomUUID();
        // Snapshot the permitted host claims for this invocation and bind the handle to this exact peer.
        const signal = options.signal
          ? AbortSignal.any([options.signal, lease.signal])
          : lease.signal;
        const controller = new AbortController();
        const scopeSignal = AbortSignal.any([signal, controller.signal]);
        const scope: CallScope = {
          authority: { ...authority, permissions: new Set(authority.permissions) },
          controller,
          permissionContext: this.#policy.authorizeOperation
            ? {
                ...(this.#policy.permissionContext?.(authority) ?? {
                  chatId: authority.chatId,
                  planner: false,
                  present: false,
                }),
                callId: handle,
                turnId: authority.turnId,
                invocationId: authority.invocationId ?? handle,
                activationGeneration: active.identity.generation,
              }
            : undefined,
          grants: new Map(),
          resolvedGrants: new Set(),
        };
        active.scopes.set(handle, scope);
        const abortScope = () => controller.abort();
        signal.addEventListener("abort", abortScope, { once: true });
        let ok = false;
        try {
          if (this.#policy.authorizeOperation && scope.permissionContext) {
            const operation = operationForCall(method, args, "out");
            if (operation) {
              const validator = this.#policy.outbound(active.binding).get(method);
              if (!validator?.args(args)) throw new PluginRpcError("INVALID_ARGUMENT");
              const approval = this.#policy.authorizeOperation(
                active.binding,
                operation,
                scope.permissionContext,
                scopeSignal,
              );
              await shareGrant(scope, operation, approval);
              checkScopeGrants(scope);
              if (released || scopeSignal.aborted || !this.#usable(active, true))
                throw new PluginRpcError("PERMISSION_DENIED");
            }
          }
          let result: Value;
          try {
            result = await active.peer.call(method, args, {
              ...options,
              signal: scopeSignal,
              handle,
            });
          } catch (error) {
            if (!scopeSignal.aborted && active.status === "ready")
              this.#recordCall(active.binding, method, args, error);
            throw error;
          }
          const failed = this.#failedCalls.get(id);
          if (failed?.delete(method) && !failed.size) this.#reportFailure(active.binding);
          for (const approval of scope.grants.values()) await approval;
          scopeSignal.throwIfAborted();
          if (!this.#usable(active, true)) throw new PluginRpcError("PERMISSION_DENIED");
          checkScopeGrants(scope);
          try {
            this.#policy.onUse?.(active.binding, scope.authority, method, result);
          } catch {}
          ok = true;
          return result;
        } finally {
          if (!ok) controller.abort();
          for (const approval of scope.grants.values()) {
            // A rejected approval is already recorded; no operation ran under it.
            try {
              (await approval).finish(ok);
            } catch {}
          }
          signal.removeEventListener("abort", abortScope);
          controller.abort();
          active.scopes.delete(handle);
        }
      },
      release: () => {
        if (released) return;
        released = true;
        lease.abort();
        active.leases.delete(lease);
        if (!active.leases.size)
          for (const listener of Array.from(active.idleListeners)) listener();
      },
    };
  }

  /** Host adapters call this only after semantic result checks succeed. */
  recordUse(
    binding: Pick<InstalledBinding, "id" | "principal" | "sha256">,
    authority: Authority,
    method: string,
    result: Value,
  ): void {
    const active = this.#active.get(binding.id);
    if (
      !active ||
      active.binding.principal !== binding.principal ||
      active.binding.sha256 !== binding.sha256 ||
      !this.#usable(active, true)
    )
      return;
    try {
      this.#policy.onUse?.(active.binding, authority, method, result, true);
    } catch {}
  }
  /** Close admission first, then let pinned work finish within its bounded grace period. */
  stop(id: string, graceMs = 20_000): Promise<void> {
    if (!Number.isSafeInteger(graceMs) || graceMs < 0 || graceMs > 20_000)
      throw new Error("Invalid drain limit");
    this.#lifecycleRevision.set(id, (this.#lifecycleRevision.get(id) ?? 0) + 1);
    const active = this.#active.get(id);
    // A quarantine lasts until restart, so its reason does too.
    if (this.status(id) !== "quarantined") this.#forgetFailures(id);
    if (active?.status === "ready") {
      active.status = "stopping";
      this.#set(active.binding, "stopping");
    }
    return this.#serial(id, async () => {
      const running = this.#active.get(id);
      if (!running) return;
      if (running.status !== "revoked" && running.status !== "quarantined")
        running.status = "stopping";
      await this.#drain(running, graceMs);
      await this.#stop(running, "off");
    });
  }

  revoke(id: string): Promise<void> {
    this.#lifecycleRevision.set(id, (this.#lifecycleRevision.get(id) ?? 0) + 1);
    const active = this.#active.get(id);
    if (!active) {
      this.#status.set(id, "revoked");
      return Promise.resolve();
    }
    // No wait for the queue or a voluntary plugin acknowledgment on revocation.
    active.status = "revoked";
    this.#set(active.binding, "revoked");
    this.#abort(active);
    active.peer.close();
    return this.#serial(id, () => this.#stop(active, "revoked"));
  }

  async close(): Promise<void> {
    this.#closed = true;
    await Promise.all([...this.#active.keys()].map((id) => this.stop(id, 0)));
  }

  #serial<T>(id: string, work: () => Promise<T>): Promise<T> {
    const previous = this.#operations.get(id) ?? Promise.resolve();
    const result = previous.catch(() => {}).then(work);
    this.#operations.set(id, result);
    void result
      .finally(() => {
        if (this.#operations.get(id) === result) this.#operations.delete(id);
      })
      .catch(() => {});
    return result;
  }
  #set(binding: InstalledBinding, status: PluginStatus): void {
    this.#status.set(binding.id, status);
    this.#policy.onStatus(binding, status);
  }
  #usable(active: Active, pinned = false): boolean {
    if (
      !active ||
      this.#closed ||
      (active.status !== "ready" && !(pinned && active.status === "stopping"))
    )
      return false;
    if (!this.#policy.current(active.binding)) {
      void this.revoke(active.binding.id);
      return false;
    }
    return true;
  }
  #abort(active: Active): void {
    for (const lease of active.leases) lease.abort();
    active.leases.clear();
    for (const { controller } of active.scopes.values()) controller.abort();
    active.scopes.clear();
    for (const listener of Array.from(active.idleListeners)) listener();
  }
  /** A refused or cancelled call says nothing about the plugin, so only its own errors and deadlines count. */
  #recordCall(binding: InstalledBinding, method: string, args: Value, error: unknown): void {
    const code = error instanceof PluginRpcError ? error.code : null;
    // INVALID_ARGUMENT is the plugin's only when the host sent valid arguments: its result was not.
    let counted = code === "TIMED_OUT" || code === "OUTCOME_UNKNOWN" || code === "INTERNAL_ERROR";
    if (code === "INVALID_ARGUMENT")
      try {
        counted = Boolean(this.#policy.outbound(binding).get(method)?.args(args));
      } catch {} // The call's own error must still reach the caller.
    if (!counted) return;
    const failed = this.#failedCalls.get(binding.id) ?? new Set<string>();
    // Only a change is reported: a refresh that calls the plugin again must not start the next one.
    const first = !failed.size;
    this.#failedCalls.set(binding.id, failed.add(method));
    if (first) this.#reportFailure(binding);
  }
  #reportFailure(binding: InstalledBinding): void {
    try {
      this.#policy.onFailure?.(binding);
    } catch {}
  }
  #quarantine(active: Active, reason: PluginFailure): void {
    if (
      !active ||
      active.status === "revoked" ||
      active.status === "off" ||
      active.status === "quarantined"
    )
      return;
    active.status = "quarantined";
    this.#failures.set(active.binding.id, reason);
    this.#set(active.binding, "quarantined");
    this.#abort(active);
    active.peer.close();
    void active.process.stop();
  }
  async #stop(active: Active, status: PluginStatus): Promise<void> {
    this.#abort(active);
    active.peer.close();
    await active.process.stop();
    if (this.#active.get(active.binding.id) === active) this.#active.delete(active.binding.id);
    if (active.status === "revoked") status = "revoked";
    if (active.status === "quarantined") status = "quarantined";
    active.status = status;
    this.#set(active.binding, status);
  }
  #drain(active: Active, graceMs: number): Promise<void> {
    if (!active.leases.size || !graceMs) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        active.idleListeners.delete(done);
        resolve();
      };
      const timer = setTimeout(done, graceMs);
      active.idleListeners.add(done);
    });
  }
}
