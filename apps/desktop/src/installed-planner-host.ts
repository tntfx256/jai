import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ChatEngine, PluginInvocation } from "@jai/engine";
import { changeOf, fitChange } from "@jai/engine/planner-changes";
import { plannerOp } from "@jai/engine/tools/planner";
import { macZone, validZone } from "@jai/engine/zoned-time";
import type { Accounts } from "@jai/accounts/accounts";
import type { AccountView } from "@jai/accounts/google";
import type { AccountRequest } from "@jai/accounts/account-session";
import { createEmail, type MailLocator } from "@jai/accounts/email";
import {
  googleEvent,
  googleTodo,
  keyFor,
  microsoftEvent,
  microsoftTodo,
  type EventRow,
  type TodoRow,
} from "@jai/accounts/planner-sources";
import { createPlannerWrites, type WriteOptions } from "@jai/accounts/planner-writes";
import type { RemindersSource } from "@jai/accounts/reminders-types";
import type { PlannerChange, PlannerOp } from "@jai/plugin-api/contracts";
import {
  approvedRequest,
  type PlannerAccountRead,
  type PlannerApprovedRequest,
  type PlannerBlock,
} from "@jai/plugin-api/planner-wire";
import { toWire } from "@jai/plugin-api/wire-dto";
import {
  PlannerHostServices,
  plannerReadBlock,
  type PlannerProxyOptions,
  type PlannerNativeContext,
  type PlannerAdmission,
  type PlannerCall,
  type PlannerAdmissionRequest,
  type plannerProxy,
} from "@jai/plugin-host/planner-proxy";
import { PluginRpcError } from "@jai/plugin-host/wire";

type Organizer = ReturnType<typeof plannerProxy>;
type Method = "GET" | "POST" | "PATCH" | "DELETE";
type Request = AccountRequest & { zone?: string; prefer?: string[] };
type Located = { accountId: string; row: EventRow | TodoRow };
type LocatedMail = { accountId: string; row: MailLocator };
type WindowAction = { chatId: string; method: string; op?: PlannerOp; active: boolean };
type Approval = { check(): void };
export interface InstalledPlannerHostOptions {
  engine: () => ChatEngine;
  accounts: Accounts;
  /** Only the currently selected, verified organizer may be returned. */
  organizer(): Organizer | undefined;
  reminders?: RemindersSource;
  changed?(): void;
  now?: () => number;
  zone?: () => string;
}
const unavailable = "Install and enable the Planner plugin to use these accounts here.";
const denied = () => new PluginRpcError("PERMISSION_DENIED");
const equal = (a: unknown, b: unknown) => isDeepStrictEqual(toWire(a), toWire(b));
const text = (value: unknown) => (typeof value === "string" ? value : "");
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const blockOf = (request: PlannerApprovedRequest): PlannerBlock =>
  request.kind === "undo"
    ? request.change.kind === "event"
      ? "calendar"
      : request.change.kind === "todo"
        ? "tasks"
        : "mail"
    : request.op.op.startsWith("event.")
      ? "calendar"
      : request.op.op.startsWith("todo.")
        ? "tasks"
        : "mail";

/** The Mac host owns only account identity, the verified approval and the guarded writer.
 * The installed organizer owns its read domain, query composition, cards and durable cache.
 */
export function createInstalledPlannerHost({
  engine,
  accounts,
  organizer,
  reminders,
  changed,
  now = Date.now,
  zone = macZone,
}: InstalledPlannerHostOptions) {
  const ui = new AsyncLocalStorage<WindowAction>();
  let snapshot = new Map<string, AccountView>(),
    refreshGeneration = 0;
  const rows = new Map<string, Located>();
  const mail = new Map<string, LocatedMail>();
  const busy = new Set<string>();
  const todoDone = new Map<string, { revision: number; done: boolean }>();
  let todoRevision = 0;
  function recordTodo(change: PlannerChange) {
    if (
      change.kind !== "todo" ||
      !["done", "undone"].includes(change.state) ||
      change.action === "create" ||
      change.action === "delete"
    )
      return;
    const done = (change.state === "undone" ? change.before : change.after)?.done;
    if (typeof done !== "boolean") return;
    const keys = change.copies?.map((copy) =>
      keyFor(change.provider, change.account, change.container, copy.id),
    ) ?? [change.key];
    if (!keys.length) return;
    const revision = ++todoRevision;
    for (const key of keys) {
      todoDone.delete(key);
      todoDone.set(key, { revision, done });
    }
    while (todoDone.size > 5000) todoDone.delete(todoDone.keys().next().value!);
  }
  function receipt(change: PlannerChange) {
    if (
      change.kind !== "todo" ||
      change.state !== "done" ||
      change.action === "create" ||
      change.action === "delete" ||
      typeof change.after?.done !== "boolean"
    )
      return;
    const keys = change.copies?.map((copy) =>
      keyFor(change.provider, change.account, change.container, copy.id),
    ) ?? [change.key];
    const revision = todoDone.get(keys[0])?.revision;
    if (revision && keys.every((key) => todoDone.get(key)?.revision === revision))
      return { revision, ...(change.copies ? { copies: keys } : {}) };
  }
  function cardWithReceipts(value: unknown) {
    if (!object(value)) return value;
    const stamp = (row: unknown, hidden = false) => {
      if (!object(row) || typeof row.key !== "string") return row;
      const mutation = todoDone.get(row.key);
      const done = hidden ? false : row.done;
      return mutation && mutation.done === done ? { ...row, doneRevision: mutation.revision } : row;
    };
    return {
      ...value,
      ...(Array.isArray(value.todos) ? { todos: value.todos.map((row) => stamp(row)) } : {}),
      ...(Array.isArray(value.hiddenTodoCopies)
        ? { hiddenTodoCopies: value.hiddenTodoCopies.map((row) => stamp(row, true)) }
        : {}),
    };
  }
  const liveOrganizer = () => {
    const installed = organizer();
    if (!installed) throw new Error(unavailable);
    return installed;
  };

  async function views() {
    const all = [...(await accounts.google.list()), ...(await accounts.microsoft.list())];
    // A writer resolves addresses, so two Microsoft tenants sharing an address must not be silently conflated.
    return all.filter(
      (view) =>
        all.filter(
          (other) =>
            other.provider === view.provider &&
            other.address.toLowerCase() === view.address.toLowerCase(),
        ).length === 1,
    );
  }
  async function refresh() {
    const generation = ++refreshGeneration;
    snapshot = new Map();
    const found = await views();
    if (generation !== refreshGeneration) return;
    snapshot = new Map(found.map((view) => [view.id, view]));
    for (const table of [rows, mail])
      for (const [key, item] of table) {
        const live = snapshot.get(item.accountId);
        if (!live || live.provider !== item.row.provider || live.address !== item.row.account)
          table.delete(key);
      }
  }
  async function scopedViews(ids: ReadonlySet<string>, address?: string) {
    return (await views()).filter((v) => {
      const admitted = snapshot.get(v.id);
      return (
        ids.has(v.id) &&
        admitted?.provider === v.provider &&
        admitted.address === v.address &&
        (!address || v.address.toLowerCase() === address.trim().toLowerCase())
      );
    });
  }
  function liveAccount(view: AccountView, block: PlannerBlock, context: PlannerNativeContext) {
    context.signal.throwIfAborted();
    context.check();
    const current = snapshot.get(view.id);
    if (
      !current ||
      current.provider !== view.provider ||
      current.address !== view.address ||
      current.state !== "connected" ||
      !current.blocks[block] ||
      !view.blocks[block]
    )
      throw denied();
  }
  async function send(
    view: AccountView,
    block: PlannerBlock,
    method: Method,
    url: string,
    request: Request | undefined,
    context: PlannerNativeContext,
  ) {
    const check = () => liveAccount(view, block, context);
    check();
    const signal = AbortSignal.any([context.signal, ...(request?.signal ? [request.signal] : [])]);
    const options = { ...request, signal, check };
    const reply =
      view.provider === "google"
        ? await accounts.google.send(view.address, method, url, options)
        : await accounts.microsoft.send(view.id, method, url, options);
    // A completed mutation may have landed even if authority was withdrawn during its transport.
    // Let the native writer record the confirmed result; the next mutation still rechecks at dispatch.
    if (method === "GET") check();
    return reply;
  }

  function remember<T extends Located | LocatedMail>(map: Map<string, T>, key: string, item: T) {
    map.delete(key);
    map.set(key, item);
    if (map.size > 5000) map.delete(map.keys().next().value!);
  }
  /** Observe only provider-origin item identities and the row fields needed by the existing native writer.
   * No notes, bodies, credentials or durable query cache are copied into the host index.
   */
  function observe(view: AccountView, request: PlannerAccountRead, body: unknown) {
    if (!object(body)) return;
    const path = new URL(request.url).pathname;
    let parts: string[];
    try {
      parts = path.split("/").map((part) => decodeURIComponent(part));
    } catch {
      return;
    }
    const block = plannerReadBlock(request);
    const list = Array.isArray(body.items)
      ? body.items
      : Array.isArray(body.value)
        ? body.value
        : [body];
    const calendarIndex = parts.indexOf("calendars");
    const listsIndex = parts.indexOf("lists");
    if (
      block === "calendar" &&
      calendarIndex >= 0 &&
      parts[calendarIndex + 1] &&
      ["events", "calendarView"].includes(parts[calendarIndex + 2])
    ) {
      const calendar = { id: parts[calendarIndex + 1], name: "", readOnly: false };
      for (const raw of list.slice(0, 5000)) {
        const row =
          view.provider === "google"
            ? googleEvent(raw, calendar, view.address, request.zone ?? zone())
            : microsoftEvent(raw, calendar, view.address, request.zone ?? zone());
        if (!row) continue;
        const { notes: _notes, ...safe } = row;
        remember(rows, row.key, { accountId: view.id, row: safe });
      }
    } else if (block === "tasks" && listsIndex >= 0 && parts[listsIndex + 2] === "tasks") {
      const listInfo = { id: parts[listsIndex + 1], name: "", shared: false };
      for (const raw of list.slice(0, 5000)) {
        const row =
          view.provider === "google"
            ? googleTodo(raw, view.address, listInfo)
            : microsoftTodo(raw, view.address, listInfo, request.zone ?? zone());
        if (!row) continue;
        const { notes: _notes, ...safe } = row;
        remember(rows, row.key, { accountId: view.id, row: safe });
      }
    } else if (block === "mail" && parts.includes("messages")) {
      const messages = Array.isArray(body.messages) ? body.messages : list;
      for (const raw of messages.slice(0, 5000)) {
        if (!object(raw) || !text(raw.id)) continue;
        const row = {
          provider: view.provider,
          account: view.address,
          id: text(raw.id),
          subject: "",
        };
        remember(mail, keyFor(view.provider, view.address, "mail", row.id), {
          accountId: view.id,
          row,
        });
      }
    }
  }

  const services = new PlannerHostServices({
    accounts: async () => scopedViews(new Set(snapshot.keys())),
    async read(account, request, context) {
      const block = plannerReadBlock(request);
      if (!block || !account.blocks[block] || (request.zone && !validZone(request.zone)))
        throw denied();
      const candidates = await scopedViews(new Set([account.id]));
      const view = candidates.find(
        (v) =>
          v.id === account.id &&
          v.provider === request.provider &&
          (v.provider === "google" ? v.address : v.id) === request.account,
      );
      if (!view) throw denied();
      const result = await send(
        view,
        block,
        "GET",
        request.url,
        { zone: request.zone, prefer: request.prefer },
        context,
      );
      if (result.status === 200) observe(view, request, result.body);
      return result;
    },
    defaults: () => accounts.settle(),
    ...(reminders
      ? {
          reminders: async (options, _authority, context) => {
            context.check();
            const result = await reminders.read(options);
            context.check();
            return result;
          },
        }
      : {}),
  });

  function checkChat(chatId: string, role: PlannerCall["role"]) {
    const core = engine();
    const who = core.agentIdentity(chatId);
    if (
      !who ||
      who.role !== role ||
      core.closed ||
      core.shuttingDown ||
      core.deletingChats.has(chatId) ||
      (who.parent && core.deletingChats.has(who.parent))
    )
      throw denied();
    return who;
  }
  function coreTurn(call: PlannerCall): PluginInvocation | undefined {
    const scope = engine().currentPluginInvocation();
    if (!scope || scope.chatId !== call.chatId || scope.signal.aborted) return;
    return scope;
  }
  function approval(request: PlannerApprovedRequest, call: PlannerCall): Approval | undefined {
    if (call.role !== "chat") return;
    const core = engine();
    const active = organizer();
    if (!active) return;
    const windowAction = ui.getStore();
    const check = () => {
      call.signal.throwIfAborted();
      if (windowAction?.chatId !== call.chatId) checkChat(call.chatId, "chat");
      else if (!windowAction.active) throw denied();
      if (organizer() !== active) throw denied();
    };
    check();
    if (
      windowAction?.active &&
      windowAction.chatId === call.chatId &&
      windowAction.method === "planner.commit" &&
      request.kind === "write" &&
      !request.expect &&
      equal(windowAction.op, request.op)
    ) {
      return {
        check: () => {
          check();
          if (!windowAction.active) throw denied();
        },
      };
    }
    const turn = coreTurn(call);
    if (
      turn &&
      request.kind === "write" &&
      !request.expect &&
      turn.userTurn &&
      core.isPlannerChat(call.chatId) &&
      core.plannerWrites(call.chatId, "chat")
    ) {
      return {
        check: () => {
          check();
          turn.signal.throwIfAborted();
        },
      };
    }
    if (!turn && request.kind === "write" && request.expect) {
      const proposal = core.plannerStore
        .ofChat(call.chatId)
        .find(
          (p) =>
            p.state === "applying" && equal(p.op, request.op) && equal(p.change, request.expect),
        );
      const applying = core.plannerApplying.get(call.chatId);
      if (!proposal || !applying || applying.signal.aborted) return;
      return {
        check: () => {
          check();
          const current = core.plannerStore.byDecision(proposal.decisionId);
          if (
            current?.id !== proposal.id ||
            current.state !== "applying" ||
            core.plannerApplying.get(call.chatId) !== applying ||
            applying.signal.aborted ||
            !equal(current.op, request.op)
          )
            throw denied();
        },
      };
    }
    if (!turn && request.kind === "undo") {
      for (const key of core.plannerBusy) {
        if (!key.startsWith(call.chatId + "|")) continue;
        const callId = key.slice(call.chatId.length + 1);
        const stored =
          core.plannerStore.byCall(call.chatId, callId)?.change ??
          changeOf(
            core.db
              .prepare(
                "SELECT t.result FROM tool_calls t JOIN messages m ON m.id=t.message_id WHERE t.id=? AND m.chat_id=?",
              )
              .get(callId, call.chatId)?.result,
          );
        if (stored && equal(stored, request.change))
          return {
            check: () => {
              check();
              if (!core.plannerBusy.has(key)) throw denied();
            },
          };
      }
    }
  }

  function authorize(call: PlannerAdmissionRequest): PlannerAdmission | undefined {
    if (!organizer() || call.signal.aborted) return;
    const action = ui.getStore();
    const windowRead =
      action?.active &&
      action.chatId === call.chatId &&
      action.method === call.method &&
      call.role === "chat";
    const who = windowRead ? undefined : checkChat(call.chatId, call.role);
    const turn = windowRead ? undefined : coreTurn(call);
    if (turn && turn.workspaceChatId !== (who?.parent ?? call.chatId)) throw denied();
    const commit =
      call.method === "planner.commit" &&
      approvedRequest(call.input) &&
      Boolean(approval(call.input, call));
    const turnRead =
      turn &&
      [
        "planner.calendar",
        "planner.todos",
        "planner.mailSearch",
        "planner.mailRead",
        "planner.propose",
      ].includes(call.method) &&
      (call.method !== "planner.propose" || engine().plannerWrites(call.chatId, call.role));
    if (!commit && !windowRead && !turnRead) return;
    const permissions = new Set([
      "planner.accounts",
      "planner.accountRead",
      "planner.defaults",
      "planner.reminders",
    ]);
    if (commit) permissions.add("planner.approved");
    return {
      authority: {
        chatId: call.chatId,
        ownerChatId: who?.parent ?? call.chatId,
        turnId: turn?.turnId ?? randomUUID(),
        userPresent: Boolean(windowRead || commit || turn?.userTurn),
        permissions,
      },
      accountIds: new Set(snapshot.keys()),
    };
  }

  async function nativeWrite(
    request: PlannerApprovedRequest,
    admitted: PlannerAdmission,
    context: PlannerNativeContext,
    callbacks: { sending?: WriteOptions["sending"]; progress?: WriteOptions["progress"] },
  ) {
    const ids = admitted.accountIds;
    const block = blockOf(request);
    const available = () => scopedViews(ids);
    const found = (key: string) => {
      const item = rows.get(key);
      return item && ids.has(item.accountId) && snapshot.has(item.accountId) ? item.row : null;
    };
    const mailFound = (key: string) => {
      const item = mail.get(key);
      return item && ids.has(item.accountId) && snapshot.has(item.accountId) ? item.row : undefined;
    };
    const scope = {
      ...context,
      check: () => {
        context.signal.throwIfAborted();
        context.check();
      },
    };
    const sendOf = (view: AccountView) => (method: Method, url: string, options?: Request) =>
      send(view, block, method, url, options, scope);
    const defaults = () => accounts.settle();
    const writer = createPlannerWrites({
      views: (address) => scopedViews(ids, address),
      defaults,
      send: sendOf,
      find: found,
      wrote: () => {},
      todoUndone: recordTodo,
      zone,
      now,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    });
    const email = createEmail({
      views: (address) => scopedViews(ids, address),
      defaults,
      send: sendOf,
      knownMail: mailFound,
    });
    const write = (op: PlannerOp, options: WriteOptions) =>
      op.op.startsWith("email.")
        ? email.write(op as Extract<PlannerOp, { op: `email.${string}` }>, zone(), options)
        : writer.write(op as Exclude<PlannerOp, { op: `email.${string}` }>, options);
    const change = request.kind === "undo" ? request.change : request.expect;
    if (change) {
      const matches = (await available()).filter(
        (view) =>
          view.provider === change.provider &&
          view.address === change.account &&
          view.blocks[block],
      );
      if (matches.length !== 1) throw denied();
      if (
        change.id &&
        change.key &&
        keyFor(
          change.provider,
          change.account,
          change.kind === "email" ? "mail" : change.container,
          change.id,
        ) !== change.key
      )
        throw denied();
      // A persisted ordinary-card approval can outlive the host's bounded identity index. Re-read the precise
      // provider id, with the same independent GET whitelist, before restoring a locator.
      if (
        request.kind === "write" &&
        "key" in request.op &&
        change.kind !== "email" &&
        !found(request.op.key)
      ) {
        if (change.key !== request.op.key || !change.id || !change.container) throw denied();
        const [view] = matches;
        const container = encodeURIComponent(change.container),
          id = encodeURIComponent(change.id);
        const url =
          change.kind === "event"
            ? view.provider === "google"
              ? `https://www.googleapis.com/calendar/v3/calendars/${container}/events/${id}`
              : `https://graph.microsoft.com/v1.0/me/calendars/${container}/events/${id}`
            : view.provider === "google"
              ? `https://tasks.googleapis.com/tasks/v1/lists/${container}/tasks/${id}`
              : `https://graph.microsoft.com/v1.0/me/todo/lists/${container}/tasks/${id}`;
        const read = {
          provider: view.provider,
          account: view.provider === "google" ? view.address : view.id,
          url,
          zone: change.zone,
        };
        if (plannerReadBlock(read) !== block) throw denied();
        const result = await send(view, block, "GET", url, { zone: change.zone }, scope);
        if (result.status !== 200) throw denied();
        observe(view, read, result.body);
        if (!found(request.op.key)) throw denied();
      }
    }
    scope.check();
    if (request.kind === "undo")
      return request.change.kind === "email"
        ? email.undo(request.change)
        : writer.undo(request.change);
    if ("key" in request.op && block !== "mail") {
      const row = found(request.op.key);
      if (!row || (block === "calendar") !== "calendarId" in row) throw denied();
    }
    // A signed organizer's proposal is a preview. Recompute its exact native change before sending.
    if (request.expect) {
      const preview = await write(request.op, {
        dry: true,
        expect: request.expect,
        signal: context.signal,
      });
      if (!equal(fitChange(preview), request.expect)) throw denied();
    }
    return write(request.op, { expect: request.expect, ...callbacks, signal: context.signal });
  }
  const approve: NonNullable<PlannerProxyOptions["approve"]> = (
    request,
    call,
    admission,
    callbacks,
  ) => {
    const admitted = approval(request, call);
    if (!admitted) return;
    const exact = structuredClone(request);
    return async (context) => {
      const check = () => {
        context.check();
        admitted.check();
      };
      check();
      const key =
        exact.kind === "undo"
          ? exact.change.key || exact.change.id
          : "key" in exact.op
            ? exact.op.key
            : JSON.stringify(exact);
      if (busy.has(key)) throw new Error("JAI is still saving that. Try again in a moment.");
      busy.add(key);
      try {
        const change = await nativeWrite(
          exact,
          admission,
          { signal: context.signal, check },
          callbacks,
        );
        if (exact.kind === "write") recordTodo(change);
        return change;
      } finally {
        busy.delete(key);
        changed?.();
      }
    };
  };

  async function windowCall<T>(
    method: string,
    run: (selected: Organizer, call: PlannerCall) => Promise<T>,
    op?: PlannerOp,
  ): Promise<T> {
    const selected = liveOrganizer();
    const chatId = `planner-window:${randomUUID()}`;
    const action = { chatId, method, op, active: true };
    const call: PlannerCall = { chatId, role: "chat", signal: new AbortController().signal };
    try {
      return await ui.run(action, () => run(selected, call));
    } finally {
      action.active = false;
    }
  }
  const window = {
    async windowWrite(tool: unknown, args: unknown) {
      try {
        const op = plannerOp(tool, args);
        const result = await windowCall(
          "planner.commit",
          (selected, call) => selected.factory(call).write!(op),
          op,
        );
        engine().plannerUserChanged(result);
        const saved = receipt(result);
        return {
          ok: true,
          ...(result.of ? { message: result.reason } : {}),
          ...(saved ? { todoReceipt: saved } : {}),
        };
      } catch (error) {
        return {
          ok: false,
          message: String((error as Error)?.message ?? error),
          ...((error as { unsure?: boolean }).unsure ? { unsure: true } : {}),
        };
      }
    },
    async windowItem(key: unknown) {
      try {
        return await windowCall("planner.item", (selected, call) =>
          selected.item(call, String(key)),
        );
      } catch (error) {
        return { ok: false, message: String((error as Error)?.message ?? error) };
      }
    },
    async windowChoices() {
      if (!organizer())
        return {
          calendars: [],
          lists: [],
          unavailable: { calendar: unavailable, tasks: unavailable },
        };
      return windowCall("planner.choices", (selected, call) => selected.choices(call));
    },
    async windowCard(tool: unknown, args: unknown, freshTodos?: unknown) {
      if (tool !== "calendar_read" && tool !== "todo_read") throw new Error("Unknown card.");
      return cardWithReceipts(
        await windowCall("planner.card", (selected, call) =>
          selected.card(
            call,
            tool,
            object(args) ? args : {},
            Array.isArray(freshTodos)
              ? freshTodos.filter((id): id is string => typeof id === "string")
              : null,
          ),
        ),
      );
    },
  };
  return {
    planner: { services, authorize, approve },
    window,
    async refresh() {
      await refresh();
      if (organizer())
        await windowCall("planner.accountsChanged", (selected, call) =>
          selected.accountsChanged(call),
        );
      changed?.();
    },
    /** Initial snapshot before the installed registry is available. */
    refreshAccounts: refresh,
  };
}
