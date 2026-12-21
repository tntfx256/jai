import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { InstalledBinding, Authority, Service, ServiceInvocation } from "./supervisor.ts";
import { PluginRpcError, type Value } from "./wire.ts";

export type NativeProvider = "claude" | "antigravity";
export type NativeMode = "native-login" | "api-key";
/** Host-owned, verified executable/configuration. The plugin never supplies a path, an environment map, or arbitrary flags. */
export interface NativeModelConfiguration {
  provider: NativeProvider;
  mode: NativeMode;
  billing: "subscription" | "api-key";
  accountId: string;
  command: string;
  /** Native CLI auth uses this explicit existing HOME; API-key mode uses an empty private HOME instead. */
  home: string;
  tmp: string;
  path: string[];
  models?: readonly string[];
  readKey?(): Promise<string | null>;
}
export interface NativeModelPermission {
  title: string;
  detail: string;
  cwd: string;
  signal: AbortSignal;
}
export interface NativeModelPolicy {
  /** Return the same immutable instance until the approved configuration changes. */
  configuration(binding: InstalledBinding): NativeModelConfiguration | undefined;
  allowed(binding: InstalledBinding, authority: Authority, method: string): boolean;
  /** Host checks the exact model picked for this turn; a plugin cannot select a different configured model. */
  modelAllowed(binding: InstalledBinding, authority: Authority, model: string): boolean;
  askPermission(
    binding: InstalledBinding,
    authority: Authority,
    request: NativeModelPermission,
  ): Promise<boolean>;
}
const object = (v: unknown): v is Record<string, Value> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const string = (v: unknown, max = 512): v is string =>
  typeof v === "string" && v.length > 0 && Buffer.byteLength(v) <= max;
const exact = (v: Record<string, Value>, fields: string[], optional: string[] = []) =>
  fields.every((k) => Object.hasOwn(v, k)) &&
  Object.keys(v).every((k) => fields.includes(k) || optional.includes(k));
const deny = () => new PluginRpcError("PERMISSION_DENIED");
const unavailable = () => new PluginRpcError("CAPABILITY_UNAVAILABLE");
const MAX_LINE = 3 * 1024 * 1024;
const MAX_QUEUE = 8 * 1024 * 1024;
const MAX_BATCH = 3 * 1024 * 1024;
const JOB_LIMIT = 16;
const MODEL = /^[a-zA-Z0-9][a-zA-Z0-9._:/%-]{0,179}$/;
const EFFORT = new Set(["low", "medium", "high", "xhigh", "max"]);
const ACP_METHODS = new Set([
  "initialize",
  "authenticate",
  "session/new",
  "session/set_config_option",
  "session/set_model",
  "session/prompt",
  "session/cancel",
]);
const discoveryOperations = ["claude.status", "agy.status", "agy.discovery"] as const;
const turnOperations = ["claude.reply", "agy.acp"] as const;
type Operation = (typeof discoveryOperations)[number] | (typeof turnOperations)[number];
interface Permission {
  request: string | number;
  session: string;
  options: { optionId: string; kind: string }[];
  title: string;
  detail: string;
  approved?: boolean;
  asking: boolean;
}
interface Job {
  binding: InstalledBinding;
  authority: Authority;
  config: NativeModelConfiguration;
  operation: Operation;
  directory: string;
  child: ChildProcessWithoutNullStreams;
  exited: Promise<void>;
  done: boolean;
  exitCode: number | null;
  failed: boolean;
  lines: string[];
  bytes: number;
  waiter?: () => void;
  stopping?: Promise<void>;
  session?: string;
  initialized?: boolean;
  modelOption?: string;
  model?: string;
  promptStarted?: boolean;
  tools: Map<string, Record<string, Value>>;
  pending: Map<string | number, { method: string; model?: string }>;
  permissions: Map<string | number, Permission>;
}
const sameScope = (a: Authority, b: Authority) =>
  a.chatId === b.chatId &&
  a.ownerChatId === b.ownerChatId &&
  a.turnId === b.turnId &&
  a.accountId === b.accountId;
const sameBinding = (a: InstalledBinding, b: InstalledBinding) =>
  a.id === b.id && a.principal === b.principal && a.sha256 === b.sha256;
const promptPart = (part: unknown): boolean => {
  if (!object(part)) return false;
  if (part.type === "text") return exact(part, ["type", "text"]) && typeof part.text === "string";
  if (part.type === "image")
    return (
      exact(part, ["type", "mimeType", "data"]) &&
      ["image/png", "image/jpeg", "image/gif", "image/webp"].includes(String(part.mimeType)) &&
      string(part.data, MAX_LINE)
    );
  if (part.type === "resource" && object(part.resource)) {
    const r = part.resource;
    return (
      exact(part, ["type", "resource"]) &&
      exact(r, ["uri", "mimeType", "blob"]) &&
      typeof r.uri === "string" &&
      r.uri.startsWith("jai:attachment/") &&
      r.mimeType === "application/pdf" &&
      string(r.blob, MAX_LINE)
    );
  }
  return false;
};
const rpcId = (v: unknown): v is string | number =>
  (typeof v === "string" && v.length <= 128) || (typeof v === "number" && Number.isSafeInteger(v));

/** Host owns all subprocess lifetimes and validates the ordinary native CLI protocol, including ACP allow-once responses. */
export class NativeModelServices {
  readonly #policy: NativeModelPolicy;
  readonly #jobs = new Map<string, Job>();
  #starting = 0;
  constructor(policy: NativeModelPolicy) {
    this.#policy = policy;
  }
  #config(binding: InstalledBinding, authority: Authority, name: string): NativeModelConfiguration {
    const config = this.#policy.configuration(binding);
    if (
      !config ||
      !authority.permissions.has(name) ||
      authority.accountId !== config.accountId ||
      !this.#policy.allowed(binding, authority, name) ||
      (config.mode === "api-key") !== (config.billing === "api-key")
    )
      throw deny();
    return config;
  }
  #job(id: Value, binding: InstalledBinding, authority: Authority, name: string): Job {
    this.#config(binding, authority, name);
    const job = typeof id === "string" ? this.#jobs.get(id) : undefined;
    if (
      !job ||
      !sameBinding(job.binding, binding) ||
      !sameScope(job.authority, authority) ||
      this.#policy.configuration(binding) !== job.config
    )
      throw deny();
    return job;
  }
  services(): ReadonlyMap<string, Service> {
    const services = new Map<string, Service>();
    const add = (
      name: string,
      args: Service["args"],
      result: Service["result"],
      run: Service["run"],
      mutates = false,
      timeoutMs = 30_000,
    ) => {
      services.set(name, {
        args,
        result,
        mutates,
        timeoutMs,
        allowed: (binding, authority, value) => {
          try {
            if (!args(value)) return false;
            this.#config(binding, authority, name);
            if (
              !["nativeModel.describe", "nativeModel.start", "nativeModel.discover"].includes(name)
            )
              this.#job((value as Record<string, Value>).job, binding, authority, name);
            return true;
          } catch {
            return false;
          }
        },
        run,
      });
    };
    add(
      "nativeModel.describe",
      (v) => v === null,
      object,
      (_args, invocation, authority, binding) => {
        invocation.check();
        const { provider, mode, billing, accountId, models } = this.#config(
          binding,
          authority,
          "nativeModel.describe",
        );
        return { provider, mode, billing, accountId, models: [...(models ?? [])] };
      },
    );
    add(
      "nativeModel.start",
      (v) =>
        object(v) &&
        exact(v, ["operation"], ["model", "effort", "system", "schema"]) &&
        turnOperations.includes(v.operation as (typeof turnOperations)[number]) &&
        (v.operation === "claude.reply"
          ? typeof v.model === "string" &&
            MODEL.test(v.model) &&
            (v.effort === undefined || (typeof v.effort === "string" && EFFORT.has(v.effort))) &&
            typeof v.system === "string" &&
            Buffer.byteLength(v.system) <= 512 * 1024 &&
            (v.schema === undefined ||
              (object(v.schema) && Buffer.byteLength(JSON.stringify(v.schema)) <= 128 * 1024))
          : Object.keys(v).length === 1),
      object,
      (args, invocation, authority, binding) =>
        this.#start(
          args as Record<string, Value>,
          invocation,
          authority,
          binding,
          "nativeModel.start",
        ),
      true,
      60_000,
    );
    add(
      "nativeModel.discover",
      (v) =>
        object(v) &&
        exact(v, ["operation"]) &&
        discoveryOperations.includes(v.operation as (typeof discoveryOperations)[number]),
      object,
      (args, invocation, authority, binding) =>
        this.#start(
          args as Record<string, Value>,
          invocation,
          authority,
          binding,
          "nativeModel.discover",
        ),
      true,
      60_000,
    );
    add(
      "nativeModel.read",
      (v) => object(v) && exact(v, ["job"]) && string(v.job),
      object,
      async (args, invocation, authority, binding) => {
        const id = String((args as Record<string, Value>).job);
        const job = this.#job(id, binding, authority, "nativeModel.read");
        invocation.check();
        try {
          if (!job.lines.length && !job.done && !job.failed)
            await this.#wait(job, invocation.signal);
          invocation.check();
        } catch (error) {
          void this.#stop(id, job).catch(() => {});
          throw error;
        }
        if (job.failed) throw unavailable();
        const lines: string[] = [];
        let bytes = 0;
        while (job.lines.length && bytes + Buffer.byteLength(job.lines[0]) <= MAX_BATCH) {
          const line = job.lines.shift()!;
          const size = Buffer.byteLength(line);
          lines.push(line);
          bytes += size;
          job.bytes -= size;
        }
        return { lines, done: job.done && !job.lines.length, exitCode: job.exitCode };
      },
      false,
      30_000,
    );
    add(
      "nativeModel.write",
      (v) =>
        object(v) &&
        exact(v, ["job", "message"]) &&
        string(v.job) &&
        object(v.message) &&
        Buffer.byteLength(JSON.stringify(v.message)) <= MAX_LINE,
      (v) => v === null,
      async (args, invocation, authority, binding) => {
        const { job: id, message } = args as Record<string, Value>;
        const job = this.#job(id, binding, authority, "nativeModel.write");
        invocation.check();
        if (
          !object(message) ||
          job.done ||
          job.failed ||
          job.stopping ||
          !this.#acceptInput(job, message)
        )
          throw deny();
        const text = JSON.stringify(message) + "\n";
        invocation.check();
        await new Promise<void>((resolve, reject) =>
          job.child.stdin.write(text, (error) => (error ? reject(unavailable()) : resolve())),
        );
        return null;
      },
      true,
    );
    add(
      "nativeModel.permission",
      (v) => object(v) && exact(v, ["job", "request"]) && string(v.job) && rpcId(v.request),
      (v) => typeof v === "boolean",
      async (args, invocation, authority, binding) => {
        const { job: id, request } = args as Record<string, Value>;
        const job = this.#job(id, binding, authority, "nativeModel.permission");
        if (job.operation !== "agy.acp") throw deny();
        invocation.check();
        const permission = job.permissions.get(request as string | number);
        if (
          !permission ||
          permission.asking ||
          permission.approved !== undefined ||
          !permission.options.some((o) => o.kind === "allow_once")
        )
          throw deny();
        permission.asking = true;
        try {
          const allowed = await this.#policy.askPermission(binding, authority, {
            title: permission.title,
            detail: permission.detail,
            cwd: job.directory,
            signal: invocation.signal,
          });
          invocation.check();
          if (job.done || job.permissions.get(permission.request) !== permission) throw deny();
          permission.approved = allowed === true;
          return permission.approved;
        } finally {
          permission.asking = false;
        }
      },
      true,
      10 * 60_000,
    );
    add(
      "nativeModel.close",
      (v) => object(v) && exact(v, ["job"]) && string(v.job),
      (v) => v === null,
      async (args, invocation, authority, binding) => {
        const id = String((args as Record<string, Value>).job);
        const job = this.#job(id, binding, authority, "nativeModel.close");
        invocation.check();
        await this.#stop(id, job);
        return null;
      },
      true,
      10_000,
    );
    return services;
  }
  async #start(
    args: Record<string, Value>,
    invocation: ServiceInvocation,
    authority: Authority,
    binding: InstalledBinding,
    service: "nativeModel.start" | "nativeModel.discover",
  ): Promise<Value> {
    const config = this.#config(binding, authority, service);
    invocation.check();
    const operation = args.operation as Operation;
    if ((config.provider === "claude") !== operation.startsWith("claude.")) throw deny();
    if (
      operation === "claude.reply" &&
      (!config.models?.includes(String(args.model)) ||
        !this.#policy.modelAllowed(binding, authority, String(args.model)))
    )
      throw deny();
    if (this.#jobs.size + this.#starting >= JOB_LIMIT) throw new PluginRpcError("BUSY");
    if (
      !isAbsolute(config.command) ||
      realpathSync(config.command) !== config.command ||
      !statSync(config.command).isFile() ||
      !isAbsolute(config.home) ||
      !isAbsolute(config.tmp) ||
      !config.path.every(isAbsolute)
    )
      throw deny();
    accessSync(config.command, constants.X_OK);
    this.#starting++;
    let directory: string | undefined;
    let launched = false;
    try {
      directory = await mkdtemp(join(config.tmp, "jai-native-model-"));
      const env: NodeJS.ProcessEnv = {
        HOME: config.home,
        TMPDIR: directory,
        PATH: config.path.join(delimiter),
        LANG: "en_US.UTF-8",
      };
      if (config.mode === "api-key") {
        const key = await config.readKey?.();
        invocation.check();
        if (!key || !/^[\x21-\x7e]{1,512}$/.test(key)) throw unavailable();
        env.HOME = join(directory, "home");
        await mkdir(env.HOME, { mode: 0o700 });
        if (config.provider === "antigravity") {
          // Documented Gemini API-key mode requires modelProvider=gemini; the key alone has no effect.
          const settings = join(env.HOME, ".gemini", "antigravity-cli");
          await mkdir(settings, { recursive: true, mode: 0o700 });
          await writeFile(
            join(settings, "settings.json"),
            JSON.stringify({ modelProvider: "gemini" }),
            { mode: 0o600, flag: "wx" },
          );
        }
        env[config.provider === "claude" ? "ANTHROPIC_API_KEY" : "GEMINI_API_KEY"] = key;
      }
      let cli: string[];
      if (operation === "claude.status")
        cli = ["--safe-mode", "--setting-sources", "", "auth", "status"];
      else if (operation === "agy.status") cli = ["login", "--status"];
      else if (operation === "agy.acp" || operation === "agy.discovery")
        cli = ["acp", "--sandbox", "--process-per-session", "--disable-telemetry"];
      else {
        const system = join(directory, "system.txt");
        await writeFile(system, String(args.system), { mode: 0o600, flag: "wx" });
        cli = [
          "--safe-mode",
          "--setting-sources",
          "",
          "-p",
          "--input-format",
          "stream-json",
          "--output-format",
          "stream-json",
          "--verbose",
          "--include-partial-messages",
          "--no-session-persistence",
          "--disable-slash-commands",
          "--permission-mode",
          "dontAsk",
          "--strict-mcp-config",
          "--tools",
          "",
          "--disallowedTools",
          "mcp__*",
          "--system-prompt-file",
          system,
          "--model",
          String(args.model),
          ...(args.effort ? ["--effort", String(args.effort)] : []),
          ...(args.schema ? ["--json-schema", JSON.stringify(args.schema)] : []),
        ];
      }
      invocation.check();
      if (this.#policy.configuration(binding) !== config) throw deny();
      const child = spawn(config.command, cli, {
        cwd: directory,
        env,
        stdio: "pipe",
        detached: process.platform !== "win32",
      });
      const id = randomUUID();
      let resolve!: () => void;
      const exited = new Promise<void>((done) => {
        resolve = done;
      });
      const job: Job = {
        binding,
        authority: { ...authority, permissions: new Set(authority.permissions) },
        config,
        operation,
        directory,
        child,
        exited,
        done: false,
        exitCode: null,
        failed: false,
        lines: [],
        bytes: 0,
        pending: new Map(),
        permissions: new Map(),
        tools: new Map(),
      };
      this.#jobs.set(id, job);
      launched = true;
      child.stderr.resume();
      child.stdin.on("error", () => {
        job.failed = true;
        job.waiter?.();
      });
      const decoder = new StringDecoder("utf8");
      let buffer = "";
      const queue = (line: string) => {
        if (!line.trim()) return;
        const bytes = Buffer.byteLength(line);
        if (bytes > MAX_LINE || job.bytes + bytes > MAX_QUEUE) {
          job.failed = true;
          job.waiter?.();
          void this.#stop(id, job).catch(() => {});
          return;
        }
        if (operation === "agy.acp" || operation === "agy.discovery") this.#observe(job, line);
        if (job.failed) {
          void this.#stop(id, job).catch(() => {});
          return;
        }
        job.lines.push(line);
        job.bytes += bytes;
        job.waiter?.();
      };
      child.stdout.on("data", (chunk: Buffer) => {
        if (job.failed) return;
        buffer += decoder.write(chunk);
        let end: number;
        while ((end = buffer.indexOf("\n")) >= 0) {
          queue(buffer.slice(0, end));
          buffer = buffer.slice(end + 1);
        }
        if (Buffer.byteLength(buffer) > MAX_LINE) {
          job.failed = true;
          job.waiter?.();
          void this.#stop(id, job).catch(() => {});
        }
      });
      child.stdout.on("error", () => {
        job.failed = true;
        job.waiter?.();
      });
      child.once("error", () => {
        job.failed = true;
        job.done = true;
        job.waiter?.();
        resolve();
      });
      child.once("close", (code) => {
        if (!job.failed && buffer.trim()) queue(buffer + decoder.end());
        // Reap descendants from the group immediately, not later after its identity may have been reused.
        if (child.pid && process.platform !== "win32")
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {}
        job.done = true;
        job.exitCode = code;
        job.waiter?.();
        resolve();
      });
      return { job: id, cwd: directory };
    } finally {
      this.#starting--;
      if (directory && !launched) await rm(directory, { recursive: true, force: true });
    }
  }
  #wait(job: Job, signal: AbortSignal): Promise<void> {
    if (job.waiter) return Promise.reject(new PluginRpcError("BUSY"));
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        job.waiter = undefined;
        signal.removeEventListener("abort", abort);
      };
      const finish = () => {
        cleanup();
        resolve();
      };
      const abort = () => {
        cleanup();
        reject(new PluginRpcError("CANCELLED"));
      };
      const timer = setTimeout(finish, 1000);
      job.waiter = finish;
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    });
  }
  #observe(job: Job, line: string): void {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      job.failed = true;
      return;
    }
    if (!object(value) || value.jsonrpc !== "2.0") {
      job.failed = true;
      return;
    }
    if (rpcId(value.id) && value.method === "session/request_permission") {
      if (job.operation === "agy.discovery") {
        job.failed = true;
        return;
      }
      const params = value.params;
      if (
        !object(params) ||
        params.sessionId !== job.session ||
        !job.session ||
        !Array.isArray(params.options) ||
        !object(params.toolCall) ||
        job.permissions.size >= 100 ||
        job.permissions.has(value.id)
      ) {
        job.failed = true;
        return;
      }
      const toolCallId = params.toolCall.toolCallId;
      const tool = {
        ...(typeof toolCallId === "string" ? job.tools.get(toolCallId) : undefined),
        ...params.toolCall,
      };
      const options = params.options
        .filter(object)
        .filter((option) => string(option.optionId, 128) && string(option.kind, 128))
        .map((option) => ({ optionId: String(option.optionId), kind: String(option.kind) }));
      const title = string(tool.title, 1000) ? tool.title : "Native tool action";
      const raw = JSON.stringify(tool);
      const inputs = object(tool.rawInput) ? Object.entries(tool.rawInput) : [];
      const command =
        typeof tool.rawInput === "string"
          ? tool.rawInput
          : inputs.find(([key]) => /^(command|cmd|commandline|shellcommand|argv)$/i.test(key))?.[1];
      const executeKnown =
        tool.kind !== "execute" ||
        string(command, 16_000) ||
        (Array.isArray(command) && command.length > 0 && command.every((arg) => string(arg, 4096)));
      const hasDiff =
        Array.isArray(tool.content) &&
        tool.content.some(
          (entry) =>
            object(entry) &&
            entry.type === "diff" &&
            string(entry.path, 4096) &&
            (typeof entry.oldText === "string" || typeof entry.newText === "string"),
        );
      const editKnown =
        tool.kind !== "edit" ||
        hasDiff ||
        (inputs.some(
          ([k, v]) => /^(path|filepath|file|target|targetpath)$/i.test(k) && string(v, 4096),
        ) &&
          inputs.some(
            ([k, v]) =>
              /^(content|newtext|patch|replacement|replacementtext)$/i.test(k) &&
              typeof v === "string",
          ));
      const meaningful =
        executeKnown &&
        editKnown &&
        (tool.rawInput !== undefined ||
          hasDiff ||
          (Array.isArray(tool.locations) && tool.locations.length > 0));
      const detail =
        raw.length <= 16_000 && meaningful ? raw : "Tool details cannot be safely approved.";
      if (raw.length > 16_000 || !meaningful)
        options.splice(0, options.length, ...options.filter((o) => o.kind === "reject_once"));
      job.permissions.set(value.id, {
        request: value.id,
        session: job.session,
        options,
        title,
        detail,
        asking: false,
      });
    } else if (
      value.method === "session/update" &&
      object(value.params) &&
      value.params.sessionId === job.session &&
      object(value.params.update)
    ) {
      const update = value.params.update;
      if (
        ["tool_call", "tool_call_update"].includes(String(update.sessionUpdate)) &&
        string(update.toolCallId, 128) &&
        (job.tools.has(update.toolCallId) || job.tools.size < 100)
      )
        job.tools.set(update.toolCallId, { ...job.tools.get(update.toolCallId), ...update });
    } else if (rpcId(value.id) && typeof value.method === "string") {
      job.failed = true;
    } // no arbitrary reverse requests
    else if (rpcId(value.id) && job.pending.has(value.id)) {
      const pending = job.pending.get(value.id)!;
      job.pending.delete(value.id);
      if (
        pending.method === "initialize" &&
        object(value.result) &&
        value.result.protocolVersion === 1
      )
        job.initialized = true;
      if (pending.model && object(value.result) && !value.error) job.model = pending.model;
      if (
        pending.method === "session/new" &&
        object(value.result) &&
        string(value.result.sessionId)
      ) {
        job.session = value.result.sessionId;
        const option = Array.isArray(value.result.configOptions)
          ? value.result.configOptions.find((item) => object(item) && item.category === "model")
          : undefined;
        if (object(option) && string(option.id, 128) && string(option.currentValue, 180)) {
          job.modelOption = option.id;
          job.model = option.currentValue;
        } else if (object(value.result.models) && string(value.result.models.currentModelId, 180))
          job.model = value.result.models.currentModelId;
      }
    }
  }
  #acceptInput(job: Job, value: Record<string, Value>): boolean {
    if (job.operation === "claude.reply")
      return (
        exact(value, ["type", "message"], ["parent_tool_use_id"]) &&
        (value.parent_tool_use_id === undefined || value.parent_tool_use_id === null) &&
        value.type === "user" &&
        object(value.message) &&
        exact(value.message, ["role", "content"]) &&
        value.message.role === "user" &&
        Array.isArray(value.message.content)
      );
    if (
      (job.operation !== "agy.acp" && job.operation !== "agy.discovery") ||
      value.jsonrpc !== "2.0"
    )
      return false;
    // Model discovery may perform only the fixed ACP handshake and read advertised model choices.
    // It can never select a model, prompt, cancel a turn, or answer a tool permission request.
    if (
      job.operation === "agy.discovery" &&
      !["initialize", "authenticate", "session/new"].includes(String(value.method))
    )
      return false;
    if (typeof value.method === "string") {
      if (
        !ACP_METHODS.has(value.method) ||
        !object(value.params) ||
        !exact(value, ["jsonrpc", "method", "params"], ["id"])
      )
        return false;
      const shapes: Record<string, string[]> = {
        initialize: ["protocolVersion", "clientCapabilities", "clientInfo"],
        authenticate: ["methodId"],
        "session/new": ["cwd", "mcpServers"],
        "session/set_config_option": ["sessionId", "configId", "value"],
        "session/set_model": ["sessionId", "modelId"],
        "session/prompt": ["sessionId", "prompt"],
        "session/cancel": ["sessionId"],
      };
      if (!exact(value.params, shapes[value.method])) return false;
      const p = value.params;
      if (
        value.method === "session/new" &&
        (!job.initialized ||
          job.session ||
          [...job.pending.values()].some((pending) => pending.method === "session/new") ||
          p.cwd !== job.directory ||
          !Array.isArray(p.mcpServers) ||
          p.mcpServers.length)
      )
        return false;
      if (
        value.method !== "initialize" &&
        value.method !== "authenticate" &&
        value.method !== "session/new" &&
        (!job.session || p.sessionId !== job.session)
      )
        return false;
      if (
        value.method === "authenticate" &&
        (job.config.mode !== "api-key" ||
          p.methodId !== "gemini-api-key" ||
          !job.initialized ||
          job.session)
      )
        return false;
      if (
        value.method === "initialize" &&
        (job.initialized ||
          [...job.pending.values()].some((p) => p.method === "initialize") ||
          p.protocolVersion !== 1 ||
          !object(p.clientCapabilities) ||
          Object.keys(p.clientCapabilities).length)
      )
        return false;
      if (
        value.method === "session/set_config_option" &&
        (p.configId !== job.modelOption || !string(p.value, 180))
      )
        return false;
      if (value.method === "session/set_model" && !string(p.modelId, 180)) return false;
      if (
        (value.method === "session/set_config_option" || value.method === "session/set_model") &&
        (!job.config.models?.includes(String(p.value ?? p.modelId)) ||
          !this.#policy.modelAllowed(job.binding, job.authority, String(p.value ?? p.modelId)))
      )
        return false;
      if (
        value.method === "session/prompt" &&
        (!Array.isArray(p.prompt) ||
          !p.prompt.every(promptPart) ||
          job.promptStarted ||
          [...job.pending.values()].some((pending) => pending.model !== undefined) ||
          !job.model ||
          !this.#policy.modelAllowed(job.binding, job.authority, job.model))
      )
        return false;
      if (value.method === "session/cancel") return !Object.hasOwn(value, "id");
      if (!rpcId(value.id) || job.pending.has(value.id) || job.pending.size >= 64) return false;
      job.pending.set(value.id, {
        method: value.method,
        ...(value.method === "session/set_config_option" || value.method === "session/set_model"
          ? { model: String(p.value ?? p.modelId) }
          : {}),
      });
      if (value.method === "session/prompt") job.promptStarted = true;
      return true;
    }
    if (
      !exact(value, ["jsonrpc", "id", "result"]) ||
      !rpcId(value.id) ||
      !object(value.result) ||
      !exact(value.result, ["outcome"]) ||
      !object(value.result.outcome)
    )
      return false;
    const permission = job.permissions.get(value.id);
    if (!permission) return false;
    const outcome = value.result.outcome;
    if (outcome.outcome === "cancelled" && exact(outcome, ["outcome"])) {
      job.permissions.delete(value.id);
      return true;
    }
    if (
      !exact(outcome, ["outcome", "optionId"]) ||
      outcome.outcome !== "selected" ||
      typeof outcome.optionId !== "string"
    )
      return false;
    const option = permission.options.find((o) => o.optionId === outcome.optionId);
    if (
      !option ||
      !(
        option.kind === "reject_once" ||
        (option.kind === "allow_once" && permission.approved === true)
      )
    )
      return false;
    job.permissions.delete(value.id);
    return true;
  }
  async #stop(id: string, job: Job): Promise<void> {
    if (job.stopping) return job.stopping;
    job.stopping = (async () => {
      const activePrompt = [...job.pending.values()].some(
        (pending) => pending.method === "session/prompt",
      );
      job.permissions.clear();
      job.pending.clear();
      job.waiter?.();
      const signal = (value: NodeJS.Signals) => {
        try {
          if (job.child.pid && process.platform !== "win32") process.kill(-job.child.pid, value);
          else job.child.kill(value);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
            if (!job.done) job.child.kill(value);
          }
        }
      };
      if (!job.done && job.operation === "agy.acp" && job.session && activePrompt) {
        try {
          job.child.stdin.write(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "session/cancel",
              params: { sessionId: job.session },
            }) + "\n",
          );
        } catch {}
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      if (!job.done) signal("SIGTERM");
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          job.exited,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 500);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
      if (!job.done) signal("SIGKILL"); // descendants remain in the same approved group after the leader exits
      timer = undefined;
      try {
        await Promise.race([
          job.exited,
          new Promise<void>((_resolve, reject) => {
            timer = setTimeout(() => reject(unavailable()), 2000);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
      this.#jobs.delete(id);
      await rm(job.directory, { recursive: true, force: true });
    })();
    return job.stopping;
  }
  /** Host calls immediately on revocation/crash/stop and on shutdown; plugin cooperation is not required. */
  async stopBinding(binding: InstalledBinding): Promise<void> {
    await Promise.all(
      [...this.#jobs]
        .filter(([, job]) => sameBinding(binding, job.binding))
        .map(([id, job]) => this.#stop(id, job)),
    );
  }
  async close(): Promise<void> {
    await Promise.all([...this.#jobs].map(([id, job]) => this.#stop(id, job)));
  }
}
