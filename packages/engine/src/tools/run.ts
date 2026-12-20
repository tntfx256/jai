import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { ContextSlot } from "@jai/plugin-api/context";
import { routeSupports } from "@jai/plugin-api/media";
import { TURN_TOOL_CALLS } from "./limits.ts";
import type { Route, SpillMeta, ToolCall, ToolHost, ToolResult } from "@jai/plugin-api/contracts";
import type { ToolBinding, ToolExecution, ToolTurn } from "./registry.ts";
import {
  KEPT_END,
  MAX_SPILL_BYTES,
  cleanHead,
  formatSpillPreview,
  maxResultChars,
  writeSpill,
  writeSpillSync,
} from "@jai/plugin-api/spill";
import type { ToolInput, ToolRole, ToolScope } from "@jai/plugin-api/tools";
import type { ToolDiscoveryHost } from "./discovery.ts";

export type { SpillMeta } from "@jai/plugin-api/contracts";
/** A tool call as a transport reports it: the model's ID for the call, the tool's name and its raw arguments. */
export type ToolCallRequest = ToolCall;
/** What a transport gets for one turn: the tools to advertise, and call() to run one the model asked for. */
export type ToolSession = ToolHost;
/** The engine hands a tool the capability its contract names, bound to one chat turn. */
export type ToolCapability = (context: {
  route: Route;
  toolCallId: string;
  signal: AbortSignal;
}) => unknown;
export interface TurnToolsOptions {
  bindings: readonly ToolBinding[];
  history: ToolHistory;
  transport?: unknown;
  chatId: string;
  ownerChatId?: string;
  messageId: string;
  workspaceFolder?: string;
  fallbackFolder?: () => string | null | undefined;
  spillRoot?: string;
  signal: AbortSignal;
  role?: ToolRole;
  turnId?: string;
  /** The turn as definitions may name it (registry.ts ToolTurn); left out, they read the clock and name the date. */
  turn?: ToolTurn;
  capabilities?: Record<string, ToolCapability>;
  /** Optional host-managed capability calls. The app supplies none until live adapters exist. */
  discovery?: ToolDiscoveryHost;
  currentBindings?: () => readonly ToolBinding[];
  maxCalls?: number;
  /** The context choice's own rule for a long result; the core's own limit and preview when absent. */
  resultRule?: { chars: number; shape?: ContextSlot["shapeResult"] };
  onActivity?: () => void;
  /** The text of a skill or memory a call read, by the stored call's ID: tool history keeps only a label of it. */
  onServed?: (callId: string, text: string) => void;
  /** The turn's log (logging.ts): each call as dispatched and its result as the model gets it. */
  onLog?: (kind: string, fields: Record<string, unknown>) => void;
}
/** How a call ended, and the result the model reads. */
interface ToolOutcome {
  status: "complete" | "error" | "interrupted";
  response: ToolResult;
  record?: string;
}

/** What a route must take for a tool that answers with a picture (`needsImages`): every picture is one of these two. */
const TOOL_IMAGE_NEEDS = {
  images: true,
  imageFormats: new Set(["image/png", "image/jpeg"]),
  pdf: false,
};
/**
 * Slots that read the workspace or chat attachments: offered only on a turn that has them, and their content is not copied into the
 * tool history or disk spills.
 */
const workspaceCapabilities: readonly string[] = [
  "knowledge",
  "skillSearch",
  "memory",
  "learning",
  "history",
  "chatRefs",
  "attachments",
];
/**
 * Slots whose results hold other people's text (events, todos, emails), fenced as data: never written to disk, where a command could read
 * them back without the fence.
 */
const unspilledCapabilities: readonly string[] = ["planner", "plannerWrite"];
/**
 * Slots that need a capability the turn may not have (one the host gives the engine, or skill_write, which the skill system gives):
 * offered only on a turn that has it, like those above, but
 * their results are not workspace text, so they keep disk spill and the stored result (a slot may name its own record).
 */
const hostCapabilities: readonly string[] = [
  "browser",
  "planner",
  "plannerWrite",
  "schedules",
  "scheduleRuns",
  "skillWrite",
];
const rejected = (content: string): ToolResult => ({ content, isError: true });
export const bounded = (text: string): string => {
  if (text.length <= maxResultChars) return text;
  const prefix = cleanHead(text, maxResultChars - 18);
  return prefix + "\n[output trimmed]";
};

/** Races a promise against an abort signal, so work that ignores the signal cannot outlive it. */
export function abortable<T>(promise: T | PromiseLike<T>, signal: AbortSignal): Promise<Awaited<T>>;
export async function abortable(promise: any, signal: AbortSignal) {
  promise = Promise.resolve(promise);
  promise.catch(() => {});
  if (signal.aborted) throw signal.reason;
  let listener: () => void = () => {};
  const aborted = new Promise((_, reject) => {
    listener = () => reject(signal.reason);
    signal.addEventListener("abort", listener, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener("abort", listener);
  }
}

export class ToolHistory {
  declare start: StatementSync;
  declare finish: StatementSync;
  declare setSpill: StatementSync;
  declare list: StatementSync;
  declare activity: StatementSync;
  constructor(db: DatabaseSync) {
    this.start =
      db.prepare(`INSERT INTO tool_calls(id,message_id,parent_call_id,invocation_id,call_id,name,implementation,version,arguments,status,started_at)
      VALUES(?,?,?,?,?,?,?,?,?,'running',?)`);
    // The engine can commit an agent start's receipt with the agent itself.
    this.finish = db.prepare(
      "UPDATE tool_calls SET status=?,result=?,spill=?,finished_at=? WHERE id=? AND status='running'",
    );
    this.setSpill = db.prepare("UPDATE tool_calls SET spill=? WHERE id=? AND spill IS NULL");
    this.list =
      db.prepare(`SELECT t.id,t.message_id AS messageId,t.parent_call_id AS parentCallId,t.name,t.implementation,t.version,
      t.status,t.arguments,t.result,t.spill,t.started_at AS startedAt,t.finished_at AS finishedAt
      FROM tool_calls t JOIN messages m ON m.id=t.message_id WHERE m.chat_id=? ORDER BY t.rowid`);
    this.activity =
      db.prepare(`SELECT t.id,t.message_id AS messageId,t.name,t.status,t.started_at AS startedAt,t.finished_at AS finishedAt,
      CASE WHEN t.name='work_in' AND t.status='complete' AND json_valid(t.result) THEN t.result END AS moved,
      CASE WHEN t.name='work_in' AND t.status='error' AND json_valid(t.arguments) THEN json_extract(t.arguments,'$.folder') END AS refused,
      CASE WHEN t.name='agent_start' AND json_valid(t.result) THEN json_extract(t.result,'$.agentId') END AS agentId,
      CASE WHEN t.name='bash' AND json_valid(t.arguments) THEN CASE WHEN json_extract(t.arguments,'$.action')='start' AND json_valid(t.result) THEN json_extract(t.result,'$.jobId') END END AS jobId,
      CASE WHEN t.name='bash' AND json_valid(t.arguments) THEN CASE WHEN json_extract(t.arguments,'$.action')='start' OR t.result LIKE '%${KEPT_END}' THEN substr(json_extract(t.arguments,'$.command'),1,200) END END AS jobCommand,
      CASE WHEN t.name='bash' AND t.result LIKE '%${KEPT_END}' THEN substr(t.result,-400) END AS keptNote,
      CASE WHEN t.name IN ('calendar_read','todo_read') AND t.status='complete' AND json_valid(t.arguments) THEN t.arguments END AS plannerArguments
      FROM tool_calls t JOIN messages m ON m.id=t.message_id
      WHERE m.chat_id=? ORDER BY t.rowid`);
    db.prepare(
      "UPDATE tool_calls SET status='interrupted',finished_at=? WHERE status='running'",
    ).run(new Date().toISOString());
  }
}

// One selection and budget span the turn and any pre-dispatch route retry.
export class TurnTools {
  #count = 0;
  dispatched = false;
  /** True once a call was refused because the cap was spent; bridges then ask the model for a final answer. */
  exhausted = false;
  declare bindings: readonly ToolBinding[];
  declare history: ToolHistory;
  declare transport: unknown;
  declare chatId: string;
  declare ownerChatId: string;
  declare messageId: string;
  declare workspaceFolder: string | undefined;
  /** The folder to go back to when the working folder is no longer there: a chat that removed the worktree it had moved to. */
  declare fallbackFolder: (() => string | null | undefined) | undefined;
  declare spillRoot: string | undefined;
  declare signal: AbortSignal;
  declare role: ToolRole;
  declare turnId: string;
  declare turn: ToolTurn | undefined;
  declare capabilities: Record<string, ToolCapability>;
  declare discovery: ToolDiscoveryHost | undefined;
  declare currentBindings: (() => readonly ToolBinding[]) | undefined;
  declare maxCalls: number;
  declare resultRule: TurnToolsOptions["resultRule"];
  declare onActivity: (() => void) | undefined;
  declare onServed: ((callId: string, text: string) => void) | undefined;
  declare onLog: ((kind: string, fields: Record<string, unknown>) => void) | undefined;

  /**
   * chatId is the workspace identity passed to tools (a hidden agent uses its starter's workspace and jobs);
   * messageId is the reply that owns the audit rows. role selects which slots are advertised and dispatchable.
   */
  constructor({
    bindings,
    history,
    transport,
    chatId,
    ownerChatId = chatId,
    workspaceFolder,
    fallbackFolder,
    spillRoot,
    messageId,
    signal,
    role = "chat",
    turnId = messageId,
    turn,
    capabilities = {},
    discovery,
    currentBindings,
    maxCalls = TURN_TOOL_CALLS,
    resultRule,
    onActivity,
    onServed,
    onLog,
  }: TurnToolsOptions) {
    Object.assign(this, {
      bindings,
      history,
      transport,
      chatId,
      ownerChatId,
      workspaceFolder,
      fallbackFolder,
      spillRoot,
      messageId,
      signal,
      role,
      turnId,
      turn,
      capabilities,
      discovery,
      currentBindings,
      maxCalls,
      resultRule,
      onActivity,
      onServed,
      onLog,
    });
  }

  async withTools<R>(
    route: Route,
    invoke: (tools: ToolSession, signal: AbortSignal) => R | Promise<R>,
  ): Promise<R> {
    // The role policy filters what is advertised; dispatch checks it again, so a forged call to a hidden slot fails.
    const role = this.role;
    const bindings =
      route.supportsTools === false
        ? []
        : this.bindings.filter((binding) => this.#available(binding, route));
    const byName = new Map(bindings.map((binding) => [binding.definition.name, binding]));
    const scope = new AbortController();
    const signal = AbortSignal.any([this.signal, scope.signal]);
    // Ends only with a stop while the turn runs: `signal` also ends with the turn, and an agent's own signal with its deadline after it.
    const stopped = new AbortController();
    const onStop = () => stopped.abort();
    this.signal.addEventListener("abort", onStop, { once: true });
    const invocationId = randomUUID(),
      seen = new Map(),
      pending = new Set();
    const callToLocal = new Map<string, { localId: string; skipSpill: boolean }>();
    const call = async (request: ToolCallRequest | null | undefined): Promise<ToolResult> => {
      signal.throwIfAborted();
      const { id, name, arguments: args } = (request || {}) as ToolCallRequest;
      if (typeof id !== "string" || !id.length || id.length > 256)
        return rejected("Invalid tool call ID.");
      const binding = byName.get(name);
      if (!binding || !binding.roles.includes(role))
        return rejected("Unknown or unavailable tool: " + String(name).slice(0, 100));
      let input;
      try {
        input = binding.parse(args);
      } catch (error) {
        return rejected(String((error as Error).message));
      }
      const encoded = JSON.stringify(input);
      const cached = seen.get(id);
      if (cached) {
        if (cached.name !== name || cached.encoded !== encoded)
          return rejected("Conflicting reuse of a tool call ID.");
        return cached.promise;
      }
      if (this.#count + 1 > this.maxCalls) {
        this.exhausted = true;
        return rejected(
          `This turn has used its ${this.maxCalls} tool calls. Finish with the available results.`,
        );
      }
      this.#count++;
      const localId = randomUUID();
      const skipSpill = Boolean(
        binding.capability && workspaceCapabilities.includes(binding.capability),
      );
      callToLocal.set(id, {
        localId,
        skipSpill: skipSpill || unspilledCapabilities.includes(binding.capability ?? ""),
      });
      this.history.start.run(
        localId,
        this.messageId,
        null,
        invocationId,
        id,
        name,
        binding.id,
        binding.version,
        encoded,
        new Date().toISOString(),
      );
      this.onActivity?.();
      this.onLog?.("tool_call", { id: localId, callId: id, name, arguments: input });
      this.dispatched = true;
      const promise = Promise.resolve().then(async () => {
        const outcome = await this.#execute(binding, input, localId, route, signal, stopped.signal);
        // Workspace text stays out of tool history: reads keep a label, and a tool can name its own record.
        const storedResult =
          outcome.record ??
          (skipSpill && outcome.status === "complete" && binding.capability !== "learning"
            ? binding.capability === "memory"
              ? binding.definition.name === "memory_search"
                ? "Workspace memory search"
                : "Workspace memory read"
              : binding.capability === "history"
                ? "Chat history search"
                : binding.capability === "chatRefs"
                  ? "Referenced chat read"
                  : binding.capability === "skillSearch"
                    ? "Workspace skill search"
                    : "Workspace skill read"
            : outcome.response.content);
        const storedSpill =
          !skipSpill && outcome.response.spill ? JSON.stringify(outcome.response.spill) : null;
        this.history.finish.run(
          outcome.status,
          storedResult,
          storedSpill,
          new Date().toISOString(),
          localId,
        );
        if (
          outcome.status === "complete" &&
          (binding.capability === "knowledge" || binding.capability === "memory")
        )
          this.onServed?.(localId, outcome.response.content);
        this.onActivity?.();
        this.onLog?.("tool_result", {
          id: localId,
          callId: id,
          name,
          status: outcome.status,
          content: outcome.response.content,
          ...(outcome.response.spill ? { spill: outcome.response.spill } : {}),
        });
        return outcome.response;
      });
      seen.set(id, { name, encoded, promise });
      pending.add(promise);
      try {
        return await promise;
      } finally {
        pending.delete(promise);
      }
    };
    try {
      signal.throwIfAborted();
      const isExhausted = () => this.exhausted;
      const spill = this.spillRoot
        ? (toolName: string, content: string, callId?: string): SpillMeta | null => {
            const meta = callId ? callToLocal.get(callId) : undefined;
            if (meta?.skipSpill) return null;
            try {
              const written = writeSpillSync(this.spillRoot!, this.chatId, toolName, content);
              if (meta) {
                try {
                  this.history.setSpill.run(JSON.stringify(written), meta.localId);
                } catch {}
              }
              return written;
            } catch {
              return null;
            }
          }
        : undefined;
      return await invoke(
        Object.freeze({
          definitions: Object.freeze(
            bindings.map(
              (binding) => binding.definitionFor?.(role, this.turn) ?? binding.definition,
            ),
          ),
          call,
          ...(spill ? { spill } : {}),
          get exhausted() {
            return isExhausted();
          },
        }),
        signal,
      );
    } finally {
      this.signal.removeEventListener("abort", onStop);
      scope.abort();
      await Promise.allSettled(pending);
    }
  }

  #available(binding: ToolBinding, route: Route): boolean {
    return (
      binding.roles.includes(this.role) &&
      (!binding.definition.needsImages || routeSupports(route, TOOL_IMAGE_NEEDS)) &&
      (!(
        workspaceCapabilities.includes(binding.capability!) ||
        hostCapabilities.includes(binding.capability!)
      ) ||
        Boolean(this.capabilities[binding.capability!]))
    );
  }

  #managedAvailable(binding: ToolBinding, route: Route, scope: Readonly<ToolScope>): boolean {
    return (
      this.#available(binding, route) &&
      (!binding.capability || Boolean(this.capabilities[binding.capability])) &&
      (!binding.usesWorkspace ||
        Boolean(
          scope.workspace &&
          scope.workspace === this.workspaceFolder &&
          fs.existsSync(scope.workspace),
        ))
    );
  }

  async #managedExecution(
    binding: ToolBinding,
    route: Route,
    scope: Readonly<ToolScope>,
    signal: AbortSignal,
  ): Promise<ToolExecution> {
    if (!this.#managedAvailable(binding, route, scope) || signal.aborted)
      throw Error("This tool is unavailable here.");
    const toolCallId = randomUUID();
    const execution: ToolExecution = {
      chatId: this.chatId,
      ownerChatId: this.ownerChatId,
      ...(binding.usesWorkspace ? { workspaceFolder: scope.workspace } : {}),
      role: this.role,
      turnId: this.turnId,
      toolCallId,
      signal,
      resultChars: this.resultRule?.chars ?? maxResultChars,
    };
    if (binding.capability)
      Object.assign(execution, {
        [binding.capability]: await this.capabilities[binding.capability]({
          route,
          toolCallId,
          signal,
        }),
      });
    return execution;
  }

  async #execute(
    binding: ToolBinding,
    input: ToolInput,
    localId: string,
    route: Route,
    signal: AbortSignal,
    turnSignal: AbortSignal,
  ): Promise<ToolOutcome> {
    // The folder the chat moved to can go while a turn runs. Nothing meant for it runs elsewhere: commands and agents are refused until
    // the model moves back. A folder that is itself missing is left to the tool's own error.
    if (
      this.workspaceFolder &&
      this.fallbackFolder &&
      (binding.usesWorkspace || binding.capability === "agents") &&
      !fs.existsSync(this.workspaceFolder)
    ) {
      const back = this.fallbackFolder();
      if (back && back !== this.workspaceFolder && fs.existsSync(back))
        return {
          status: "error",
          response: rejected(
            `The folder you were working in, ${this.workspaceFolder}, is gone. Nothing ran. Call work_in with ${back} to go back there.`,
          ),
        };
    }
    const limit = this.resultRule?.chars ?? maxResultChars;
    // A narrow capability object: identity, the turn and only the capability the slot's contract names. Never the engine.
    const execution: ToolExecution = {
      chatId: this.chatId,
      ownerChatId: this.ownerChatId,
      ...(binding.usesWorkspace && this.workspaceFolder
        ? { workspaceFolder: this.workspaceFolder }
        : {}),
      ...(this.spillRoot ? { spillRoot: this.spillRoot } : {}),
      role: this.role,
      turnId: this.turnId,
      toolCallId: localId,
      signal,
      turnSignal,
      resultChars: limit,
    };
    const capability = binding.capability ? this.capabilities[binding.capability] : null;
    if (binding.capability && !capability)
      return { status: "error", response: rejected("This tool is unavailable here.") };
    const capabilityScope = capability ? new AbortController() : null;
    let managed: ReturnType<ToolDiscoveryHost["begin"]> | undefined;
    try {
      signal.throwIfAborted();
      if (capabilityScope) {
        Object.assign(execution, {
          [binding.capability!]: await capability!({
            route,
            toolCallId: localId,
            signal: AbortSignal.any([signal, capabilityScope.signal]),
          }),
        });
      }
      if (this.discovery) {
        managed = this.discovery.begin({
          consumer: binding,
          bindings: this.bindings,
          currentBindings: this.currentBindings ?? (() => this.bindings),
          context: {
            chatId: this.chatId,
            ownerChatId: this.ownerChatId,
            role: this.role,
            workspaceFolder: this.workspaceFolder,
          },
          signal,
          available: (target, scope) => this.#managedAvailable(target, route, scope),
          execution: (target, scope, childSignal) =>
            this.#managedExecution(target, route, scope, childSignal),
        });
        execution.tools = managed.tools;
      }
      const work = Promise.resolve().then(() => {
        if (!managed) return binding.execute(input, execution);
        const root = managed;
        try {
          const result = root.run(() => binding.execute(input, execution));
          if (result instanceof Promise) return result.finally(root.close);
          root.close();
          return result;
        } catch (error) {
          root.close();
          throw error;
        }
      });
      // An agent turn has a deadline, so its tools are raced against the signal too.
      const result = this.role === "agent" ? await abortable(work, signal) : await work;
      managed?.close();
      signal.throwIfAborted();
      if (typeof result?.content !== "string") throw Error("The tool returned an invalid result.");
      let content = result.content;
      let spill = result.spill;
      const skipSpill = Boolean(
        binding.capability && workspaceCapabilities.includes(binding.capability),
      );
      if (content.length > limit) {
        const unspilled = unspilledCapabilities.includes(binding.capability ?? "");
        // The whole goes to a file before any cut: a later cut for room (rounds.ts bound) and later turns name this file.
        if (!spill && this.spillRoot && !skipSpill && !unspilled) {
          try {
            spill = await writeSpill(this.spillRoot, this.chatId, binding.definition.name, content);
          } catch {
            spill = undefined;
          }
        }
        if (this.resultRule?.shape) {
          content = this.resultRule.shape(content, () => spill?.path);
          // A choice's preview calls the file the whole output, which it is not past the file's own cap.
          if (spill?.capped && content.includes(spill.path))
            content += `\n[That file holds only the first ${MAX_SPILL_BYTES} bytes.]`;
        } else if (!this.resultRule) {
          content = spill
            ? formatSpillPreview(binding.definition.name, content, spill, maxResultChars)
            : bounded(content);
        }
      }
      const response: ToolResult = {
        content,
        isError: result.isError === true,
        ...(spill ? { spill } : {}),
        ...(result.isError !== true && result.images?.length ? { images: result.images } : {}),
        ...(result.isError !== true && result.proposalCard
          ? { proposalCard: result.proposalCard }
          : {}),
      };
      return {
        status: response.isError ? "error" : "complete",
        response,
        ...(typeof result.record === "string" ? { record: bounded(result.record) } : {}),
      };
    } catch (error) {
      const status = signal.aborted ? "interrupted" : "error";
      return {
        status,
        response: rejected(
          bounded(
            status === "interrupted"
              ? "Tool call interrupted."
              : String((error as Error | undefined)?.message || error),
          ),
        ),
      };
    } finally {
      managed?.close();
      capabilityScope?.abort();
    }
  }
}
