import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AccountDefaults, PlannerChange, PlannerOp } from "@jai/plugin-api/contracts";
import {
  accountList,
  accountRead,
  accountReadResult,
  approvedRequest,
  defaultsResult,
  remindersInput,
  remindersResult,
  changeOutcome,
  plannerChangeOutcome,
  type PlannerChangeOutcome,
  plannerWireMethods,
  type PlannerAccountRead,
  type PlannerAccountView,
  type PlannerApprovedRequest,
  type PlannerBlock,
} from "@jai/plugin-api/planner-wire";
import { toWire } from "@jai/plugin-api/wire-dto";
import type { PlannerCapability, PlannerFactory } from "@jai/engine/tools/planner";
import type {
  Authority,
  InstalledBinding,
  PluginSupervisor,
  Service,
  ServiceInvocation,
} from "./supervisor.ts";
import type { Method } from "./rpc.ts";
import { PluginRpcError, type Value } from "./wire.ts";

export const plannerMethods: ReadonlyMap<string, Method> = plannerWireMethods;
const deny = () => new PluginRpcError("PERMISSION_DENIED");
const ID = "[A-Za-z0-9_-]+";
const CALENDAR = "[A-Za-z0-9._~@=+%-]+";
const GRAPH_ID = "[A-Za-z0-9_=%-]+";
/** The broker only accepts Planner's GET routes, excluding identity, history/watchers and sending endpoints. */
const routes: ReadonlyArray<{
  host: string;
  path: RegExp;
  block: PlannerBlock;
  provider: PlannerAccountView["provider"];
}> = [
  {
    provider: "google",
    host: "www.googleapis.com",
    path: new RegExp(
      `^/calendar/v3/(?:users/me/calendarList|calendars/${CALENDAR}/events(?:/${ID})?)$`,
    ),
    block: "calendar",
  },
  {
    provider: "google",
    host: "tasks.googleapis.com",
    path: new RegExp(`^/tasks/v1/(?:users/@me/lists|lists/${ID}/tasks(?:/${ID})?)$`),
    block: "tasks",
  },
  {
    provider: "google",
    host: "gmail.googleapis.com",
    path: new RegExp(`^/gmail/v1/users/me/(?:messages(?:/${ID})?|labels)$`),
    block: "mail",
  },
  {
    provider: "microsoft",
    host: "graph.microsoft.com",
    path: new RegExp(`^/v1\\.0/me/calendars(?:/${GRAPH_ID}/(?:calendarView|events/${GRAPH_ID}))?$`),
    block: "calendar",
  },
  {
    provider: "microsoft",
    host: "graph.microsoft.com",
    path: new RegExp(`^/v1\\.0/me/todo/lists(?:/${GRAPH_ID}/tasks(?:/${GRAPH_ID})?)?$`),
    block: "tasks",
  },
  {
    provider: "microsoft",
    host: "graph.microsoft.com",
    path: new RegExp(
      `^/v1\\.0/me/(?:messages(?:/${GRAPH_ID})?|mailFolders(?:/${GRAPH_ID}(?:/messages)?)?)$`,
    ),
    block: "mail",
  },
];
export function plannerReadBlock(request: PlannerAccountRead): PlannerBlock | undefined {
  const raw = request.url;
  if (!/^[\x21-\x7e]+$/.test(raw)) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  const rawPath = raw.slice(raw.indexOf("//") + 2).split(/[?#]/)[0];
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    url.hash ||
    /%(?:2e|2f|5c|00)/i.test(url.pathname) ||
    rawPath.includes("\\") ||
    rawPath.includes("//") ||
    rawPath.split("/").some((p) => p === "." || p === "..")
  )
    return undefined;
  // Graph can expand attachments' names on a selected mail only. Other expansions can read outside the requested block.
  if (
    url.searchParams.has("$expand") &&
    (url.searchParams.getAll("$expand").length !== 1 ||
      url.searchParams.get("$expand") !== "attachments($select=name)" ||
      !new RegExp(`^/v1\\.0/me/messages/${GRAPH_ID}$`).test(url.pathname))
  )
    return undefined;
  if (/\/(?:send|sendMail|import|insert|batch[A-Za-z]*)$/i.test(url.pathname)) return undefined;
  return routes.find(
    (route) =>
      route.provider === request.provider &&
      route.host === url.hostname &&
      route.path.test(url.pathname),
  )?.block;
}
const blockFor = (op: PlannerOp): PlannerBlock =>
  op.op.startsWith("event.") ? "calendar" : op.op.startsWith("todo.") ? "tasks" : "mail";
interface PlannerScope {
  authority: Authority;
  accountIds: ReadonlySet<string>;
  blocks: ReadonlySet<PlannerBlock>;
  approval?: { request: Value; run: PlannerNativeExecution; used: boolean };
  active: boolean;
}
export interface PlannerAdmission {
  authority: Authority;
  /** Exact accounts permitted by the native host for this invocation. */
  accountIds: ReadonlySet<string>;
}
export interface PlannerNativeContext {
  signal: AbortSignal;
  check(): void;
}
/** A native confirmation yields this single-use execution. It must recheck authority at the account mutation boundary. */
export type PlannerNativeExecution = (context: PlannerNativeContext) => Promise<PlannerChange>;
export interface PlannerAccountHost {
  accounts(authority: Authority): Promise<PlannerAccountView[]>;
  /** Existing host account clients provide this GET, including their independent provider request guard. */
  read(
    account: PlannerAccountView,
    request: PlannerAccountRead,
    context: PlannerNativeContext,
  ): Promise<{ status: number; body: unknown }>;
  defaults?(authority: Authority): Promise<AccountDefaults>;
  reminders?(
    options: { done?: boolean; fresh?: boolean },
    authority: Authority,
    context: PlannerNativeContext,
  ): Promise<unknown>;
}
/** Reverse account services accept an opaque host invocation ID, exact binding and the scoped account grants. */
export class PlannerHostServices {
  readonly #scopes = new Map<string, PlannerScope>();
  readonly #host: PlannerAccountHost;
  constructor(host: PlannerAccountHost) {
    this.#host = host;
  }
  #key(binding: InstalledBinding, authority: Authority) {
    return JSON.stringify([
      binding.id,
      binding.principal,
      binding.sha256,
      authority.chatId,
      authority.ownerChatId,
      authority.turnId,
      authority.invocationId,
    ]);
  }
  register(
    binding: InstalledBinding,
    admission: PlannerAdmission,
    blocks: ReadonlySet<PlannerBlock>,
    approval?: { request: PlannerApprovedRequest; run: PlannerNativeExecution },
  ) {
    const authority = { ...admission.authority, invocationId: randomUUID() };
    const key = this.#key(binding, authority);
    const scope: PlannerScope = {
      authority,
      accountIds: new Set(admission.accountIds),
      blocks: new Set(blocks),
      active: true,
      ...(approval
        ? { approval: { request: toWire(approval.request), run: approval.run, used: false } }
        : {}),
    };
    this.#scopes.set(key, scope);
    return {
      authority,
      close: () => {
        scope.active = false;
        this.#scopes.delete(key);
      },
    };
  }
  #scope(binding: InstalledBinding, authority: Authority) {
    const scope = this.#scopes.get(this.#key(binding, authority));
    if (!scope?.active) throw deny();
    return scope;
  }
  async #accounts(scope: PlannerScope) {
    const views = await this.#host.accounts(scope.authority);
    // Explicit projection closes over no credential or provider session object.
    return views
      .filter((view) => scope.accountIds.has(view.id))
      .map(({ id, provider, address, state, blocks, missing }) => ({
        id,
        provider,
        address,
        state,
        blocks: {
          calendar: blocks.calendar && scope.blocks.has("calendar"),
          tasks: blocks.tasks && scope.blocks.has("tasks"),
          mail: blocks.mail && scope.blocks.has("mail"),
        },
        missing,
      }));
  }
  services(): ReadonlyMap<string, Service> {
    const make = (
      name: string,
      args: Method["args"],
      result: Method["result"],
      run: (scope: PlannerScope, args: Value, invocation: ServiceInvocation) => Promise<Value>,
    ): Service => ({
      args,
      result,
      allowed: (binding, authority) => {
        try {
          return this.#scope(binding, authority).active && authority.permissions.has(name);
        } catch {
          return false;
        }
      },
      run: async (args, invocation, authority, binding) => {
        invocation.check();
        const scope = this.#scope(binding, authority);
        const value = await run(scope, args, invocation);
        invocation.check();
        this.#scope(binding, authority);
        return value;
      },
    });
    return new Map([
      [
        "planner.accounts",
        make(
          "planner.accounts",
          (v) => v === null,
          accountList,
          async (scope) => toWire(await this.#accounts(scope)),
        ),
      ],
      [
        "planner.accountRead",
        make(
          "planner.accountRead",
          accountRead,
          accountReadResult,
          async (scope, raw, invocation) => {
            const request = raw as unknown as PlannerAccountRead;
            const block = plannerReadBlock(request);
            if (!block || !scope.blocks.has(block)) throw deny();
            const account = (await this.#accounts(scope)).find(
              (view) =>
                view.provider === request.provider &&
                view.state === "connected" &&
                view.blocks[block] &&
                (view.provider === "google"
                  ? view.address === request.account
                  : view.id === request.account),
            );
            if (!account) throw deny();
            invocation.check();
            const result = await this.#host.read(account, request, {
              ...invocation,
              signal: AbortSignal.any([invocation.signal, AbortSignal.timeout(20_000)]),
            });
            return toWire(result);
          },
        ),
      ],
      [
        "planner.defaults",
        make(
          "planner.defaults",
          (v) => v === null,
          defaultsResult,
          async (scope) => {
            const views = await this.#accounts(scope);
            const ids = new Set(views.map((view) => view.id));
            const stored = await this.#host.defaults?.(scope.authority);
            const defaults: AccountDefaults = {
              order: (stored?.order ?? views.map((v) => v.id)).filter((id) => ids.has(id)),
            };
            if (stored?.google)
              defaults.google = ids.has(stored.google) ? stored.google : "unavailable:google";
            if (stored?.microsoft)
              defaults.microsoft = ids.has(stored.microsoft)
                ? stored.microsoft
                : "unavailable:microsoft";
            if (stored?.provider) defaults.provider = stored.provider;
            return toWire(defaults);
          },
        ),
      ],
      [
        "planner.reminders",
        make(
          "planner.reminders",
          remindersInput,
          remindersResult,
          async (scope, raw, invocation) => {
            if (!scope.blocks.has("tasks") || !this.#host.reminders) throw deny();
            invocation.check();
            return toWire(
              await this.#host.reminders(
                raw as { done?: boolean; fresh?: boolean },
                scope.authority,
                invocation,
              ),
            );
          },
        ),
      ],
      [
        "planner.approved",
        make("planner.approved", approvedRequest, changeOutcome, async (scope, raw, invocation) => {
          const approval = scope.approval;
          if (!approval || approval.used || !isDeepStrictEqual(raw, approval.request)) throw deny();
          approval.used = true; // A lost reply never reopens a native approval.
          invocation.check();
          return toWire(await plannerChangeOutcome(() => approval.run(invocation)));
        }),
      ],
    ]);
  }
}
export interface PlannerCall {
  chatId: string;
  role: "chat" | "agent";
  signal: AbortSignal;
}
export interface PlannerAdmissionRequest extends PlannerCall {
  method: string;
  input: Value;
}
export interface PlannerProxyOptions {
  supervisor: PluginSupervisor;
  binding: InstalledBinding;
  services: PlannerHostServices;
  authorize: (call: PlannerAdmissionRequest) => PlannerAdmission | undefined;
  /** Returns an already-approved, single-use native operation bound to this exact request. No default authorizer. */
  approve?: (
    request: PlannerApprovedRequest,
    call: PlannerCall,
    admission: PlannerAdmission,
    callbacks: {
      sending?: (change: PlannerChange) => void;
      progress?: (change: PlannerChange) => void;
    },
  ) => PlannerNativeExecution | undefined;
  onProgress?: (call: PlannerCall, event: Value) => void | Promise<void>;
}
export function plannerProxy(options: PlannerProxyOptions) {
  const { supervisor, binding, services, authorize, approve, onProgress } = options;
  const all = new Set<PlannerBlock>(["calendar", "tasks", "mail"]);
  const forMethod = (method: string, input: Value): ReadonlySet<PlannerBlock> => {
    if (method === "planner.calendar") return new Set(["calendar"]);
    if (method === "planner.todos") return new Set(["tasks"]);
    if (method === "planner.mailRead" || method === "planner.mailSearch") return new Set(["mail"]);
    if (method === "planner.propose") return new Set([blockFor(input as unknown as PlannerOp)]);
    if (method === "planner.commit") {
      const approved = input as unknown as PlannerApprovedRequest;
      return new Set([
        approved.kind === "write"
          ? blockFor(approved.op)
          : approved.change.kind === "event"
            ? "calendar"
            : approved.change.kind === "todo"
              ? "tasks"
              : "mail",
      ]);
    }
    return method === "planner.accountsChanged" ? all : new Set(["calendar", "tasks"]);
  };
  async function call<T>(
    name: string,
    input: unknown,
    context: PlannerCall,
    callbacks: {
      sending?: (change: PlannerChange) => void;
      progress?: (change: PlannerChange) => void;
    } = {},
  ): Promise<T> {
    const method = `planner.${name}`;
    const body = toWire(input);
    if (!plannerMethods.get(method)?.args(body)) throw new PluginRpcError("INVALID_ARGUMENT");
    context.signal.throwIfAborted();
    const admission = authorize({ ...context, method, input: body });
    if (!admission || admission.authority.chatId !== context.chatId) throw deny();
    const blocks = forMethod(method, body);
    let approval: { request: PlannerApprovedRequest; run: PlannerNativeExecution } | undefined;
    if (name === "commit") {
      if (context.role !== "chat" || !admission.authority.permissions.has("planner.approved"))
        throw deny();
      const request = input as PlannerApprovedRequest;
      const run = approve?.(request, context, admission, callbacks);
      if (!run) throw deny();
      approval = { request, run };
    }
    const registered = services.register(binding, admission, blocks, approval);
    let lease;
    try {
      lease = supervisor.acquire(binding.id, binding);
      return (await lease.call(method, body, registered.authority, {
        signal: context.signal,
        ...(plannerMethods.get(method)?.event
          ? { onEvent: (event: Value) => onProgress?.(context, event) }
          : {}),
      })) as unknown as T;
    } catch (error) {
      if (name === "commit" && lease) Object.assign(error as object, { unsure: true });
      throw error;
    } finally {
      registered.close();
      lease?.release();
    }
  }
  async function change(
    name: "propose" | "commit",
    input: unknown,
    context: PlannerCall,
    callbacks: {
      sending?: (change: PlannerChange) => void;
      progress?: (change: PlannerChange) => void;
    } = {},
  ) {
    const outcome = await call<PlannerChangeOutcome>(name, input, context, callbacks);
    if (outcome.ok) return outcome.change;
    throw Object.assign(new Error(outcome.message), {
      ...(outcome.change ? { change: outcome.change } : {}),
      ...(outcome.unsure ? { unsure: true } : {}),
    });
  }
  const factory: PlannerFactory = (context) => {
    const scoped = (signal: AbortSignal) => ({
      ...context,
      signal: AbortSignal.any([context.signal, signal]),
    });
    const capability: PlannerCapability = {
      calendar: (input, signal) => call("calendar", input, scoped(signal)),
      todos: (input, signal) => call("todos", input, scoped(signal)),
      mailSearch: (input, signal) => call("mailSearch", input, scoped(signal)),
      mailRead: (input, signal) => call("mailRead", input, scoped(signal)),
      // Core still opens and records native cards; only its approved operation reaches the host execution callback.
      write: (op, opts) =>
        opts?.dry
          ? change("propose", op, opts.signal ? scoped(opts.signal) : context)
          : change(
              "commit",
              { kind: "write", op, expect: opts?.expect },
              opts?.signal ? scoped(opts.signal) : context,
              opts,
            ),
      undo: (stored) => change("commit", { kind: "undo", change: stored }, context),
    };
    return capability;
  };
  return {
    factory,
    card: (context: PlannerCall, tool: string, args: unknown, freshTodos: string[] | null = null) =>
      call("card", { tool, args, freshTodos }, context),
    item: (context: PlannerCall, key: string) => call("item", key, context),
    choices: (context: PlannerCall) => call("choices", null, context),
    accountsChanged: (context: PlannerCall) => call("accountsChanged", null, context),
  };
}
