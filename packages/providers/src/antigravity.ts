import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import type { ChatMessage, Route, RunRequest, RunResult } from "@jai/plugin-api/contracts";
import { AcpClient, AcpError, acpTrace } from "./acp-client.ts";
import { accountFolders, hiddenTerminal } from "./account-files.ts";
import type { SubscriptionAccount } from "./index.ts";

interface AcpInitialize {
  protocolVersion: number;
  authMethods?: { id: string }[];
  agentCapabilities?: {
    loadSession?: boolean;
    promptCapabilities?: { image?: boolean; embeddedContext?: boolean };
    sessionCapabilities?: { resume?: object };
  };
}

interface Choice {
  value: string;
  name: string;
}
interface ConfigOption {
  id: string;
  category?: string;
  currentValue: string;
  options?: (Choice | { options: Choice[] })[];
}
interface AcpSession {
  sessionId?: string;
  _meta?: { antigravity?: { tier?: { name?: unknown } } };
  configOptions?: ConfigOption[];
  models?: { currentModelId: string; availableModels: { modelId: string; name: string }[] };
}

type PermissionOption = { kind: string; optionId: string };
type ToolCall = {
  toolCallId?: string;
  title?: string;
  kind?: string;
  rawInput?: unknown;
  locations?: { path?: string }[];
  content?: {
    type?: string;
    path?: string;
    oldText?: string | null;
    newText?: string | null;
    content?: { type?: string; text?: string };
  }[];
};
type PermissionRequest = {
  sessionId: string;
  toolCall?: ToolCall;
  options?: PermissionOption[];
};
type Update = {
  sessionId: string;
  update?: {
    sessionUpdate: string;
    content?: { type: string; text?: string };
  };
};

type State = "connected" | "signed-out" | "unavailable";
/** One sign-in JAI may use: the Terminal's (Keychain) or one JAI added in a folder of its own. */
type GoogleAccount = { id: string; geminiDir?: string };
type Probe = {
  state: State;
  tier?: string;
  models: { model: string; displayName: string }[];
  supportsImages: boolean;
  supportsPdf: boolean;
};
type Permission = { title: string; detail: string; cwd: string; signal: AbortSignal };

const provider = "antigravity";
const defaultModel = "agy/default";
const loginId = "oauth-personal";
const needsAuthentication = (error: unknown) => error instanceof AcpError && error.code === -32000;
const unknownSession = (error: unknown) => error instanceof AcpError && error.code === -32002;
const unavailable = "Install or update Google Antigravity CLI to use it in JAI.";
const signInRequired = "Sign in to Antigravity CLI with your personal Google account.";
const stopPermission = { outcome: { outcome: "cancelled" } };
const TERMINAL = "terminal";
/** agy keeps its sign-in in one Keychain item. This undocumented switch keeps it in the --gemini-dir folder instead (agy 1.5.25). */
const fileTokens = "AGY_CLI_FORCE_FILE_TOKEN_STORAGE";
const notApart =
  "Antigravity CLI could not keep this sign-in apart from your other Google accounts, so JAI did not add it.";
const terminalChanged =
  "Antigravity CLI's Terminal sign-in changed while this account was added, so JAI did not add it. Check which Google account agy uses in Terminal.";

/** When agy's Keychain sign-in last changed, read without its secret. Undefined when there is none or it cannot be read. */
function keychainStamp(): Promise<string | undefined> {
  if (process.platform !== "darwin") return Promise.resolve(undefined);
  return new Promise((resolve) =>
    execFile(
      "/usr/bin/security",
      ["find-generic-password", "-s", "gemini", "-a", "antigravity-acp"],
      { timeout: 5_000 },
      (error, stdout) =>
        resolve(error ? undefined : /"mdat"<timedate>=(\S+)/.exec(String(stdout))?.[1]),
    ),
  );
}
const accessDisabled = (account = "this account") =>
  `Google has disabled Antigravity access for ${account}. Appeal at https://antigravity.google.com/appeal.`;
const suspendedNotice = (content: string) =>
  /^\s*⚠️? This service has been disabled in this account for violation of Terms of Service\./i.test(
    content,
  ) && content.includes("https://antigravity.google.com/appeal");
const noticeOpening =
  "this service has been disabled in this account for violation of terms of service.";
/**
 * Whether a reply's text so far could be, or already is, Google's suspension notice: it still agrees with the notice's whole
 * first sentence. A reply that only begins with the same words is shown as soon as it says something else.
 */
const mayBeNotice = (text: string) => {
  const rest = text
    .trimStart()
    .replace(/^⚠\uFE0F?\s*/u, "")
    .toLowerCase();
  return noticeOpening.startsWith(rest) || rest.startsWith(noticeOpening);
};

/** agy's error for a used-up plan quota. The exact wording is not documented; these are the forms Google's APIs use. */
const usageLimit = (detail?: string) =>
  !!detail &&
  /\bRESOURCE_EXHAUSTED\b|\bresource (?:has been )?exhausted\b|\busage limit\b|\bquota (?:exceeded|exhausted|reached)\b|\bexceeded (?:your |the )?(?:current )?quota\b|\b(?:status|code|HTTP)"?[ :]*429\b|\btoo many requests\b/i.test(
    detail,
  );
/**
 * An error of one account that came before agy did anything the user could see (no text shown, no tool call, no permission asked).
 * The engine may then try the same model on another of the user's Google accounts within the same turn.
 */
const accountError = (error: Error, code: string, beforeAnyWork: boolean) =>
  Object.assign(error, { code, beforeAnyWork });

class AntigravityAccessDisabled extends Error {
  constructor(account?: string) {
    super(accessDisabled(account));
  }
}

async function findAgy(): Promise<string | undefined> {
  const paths = [
    join(homedir(), ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    ...(process.env.PATH?.split(delimiter) ?? []),
  ];
  for (const folder of new Set(paths.filter(isAbsolute))) {
    const candidate = join(folder, "agy");
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Finder-launched apps may have a smaller PATH than the user's shell.
    }
  }
}

/** What agy and the commands its tools run may see of JAI's environment. It signs in itself, so no key or project goes along. */
function environment(geminiDir?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of [
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "LANG",
    "LC_ALL",
    "TMPDIR",
    "XDG_CONFIG_HOME",
    "SSH_AUTH_SOCK",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "NODE_EXTRA_CA_CERTS",
  ]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  // Finder gives JAI a short PATH; the tools need the ones a Terminal would.
  env.PATH = [
    join(homedir(), ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    ...(process.env.PATH?.split(delimiter) ?? []),
    "/usr/bin",
    "/bin",
  ]
    .filter(Boolean)
    .join(delimiter);
  // An account JAI added keeps its sign-in in its own folder, never in the Terminal's Keychain item.
  if (geminiDir) env[fileTokens] = "1";
  return env;
}

const argsFor = (account: GoogleAccount) =>
  account.geminiDir ? ["--gemini-dir", account.geminiDir] : [];

function withAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

function advertisedModels(session: AcpSession): Choice[] {
  const options = session.configOptions?.find((option) => option.category === "model");
  if (options?.options?.length)
    return options.options.flatMap((option) => ("options" in option ? option.options : [option]));
  return (session.models?.availableModels ?? []).map(({ modelId, name }) => ({
    value: modelId,
    name,
  }));
}

async function selectModel(
  client: AcpClient,
  session: AcpSession,
  sessionId: string,
  model: string,
) {
  if (model === defaultModel) return;
  const value = decodeURIComponent(model.slice("agy/model/".length));
  const option = session.configOptions?.find((item) => item.category === "model");
  if (!advertisedModels(session).some((choice) => choice.value === value))
    throw new Error("Antigravity no longer offers this model. Choose another Google model.");
  if (option && option.currentValue !== value) {
    await client.request("session/set_config_option", { sessionId, configId: option.id, value });
  } else if (!option && session.models?.currentModelId !== value) {
    await client.request("session/set_model", { sessionId, modelId: value });
  }
}

function permissionDetail(tool: ToolCall): string | undefined {
  const { kind, rawInput } = tool;
  const input = rawInput && typeof rawInput === "object" ? Object.entries(rawInput) : [];
  const command =
    typeof rawInput === "string"
      ? rawInput
      : input.find(([key]) => /^(command|cmd|commandline|shellcommand|argv)$/i.test(key))?.[1];
  if (
    kind === "execute" &&
    !(
      (typeof command === "string" && !!command.trim()) ||
      (Array.isArray(command) &&
        command.length > 0 &&
        command.every((arg) => typeof arg === "string"))
    )
  )
    return;
  const locations = Array.isArray(tool.locations) ? tool.locations : [];
  const entries = Array.isArray(tool.content) ? tool.content : [];
  const diffs = entries.flatMap((entry) =>
    entry?.type === "diff" &&
    typeof entry.path === "string" &&
    !!entry.path.trim() &&
    (typeof entry.oldText === "string" || typeof entry.newText === "string")
      ? [`${entry.path}\nBefore:\n${entry.oldText ?? ""}\nAfter:\n${entry.newText ?? ""}`]
      : [],
  );
  if (kind === "edit" && !diffs.length) {
    const hasTarget =
      locations.some((location) => typeof location?.path === "string" && !!location.path.trim()) ||
      input.some(
        ([key, value]) =>
          /^(path|filepath|file|target|targetpath|targetfile|absolutepath)$/i.test(key) &&
          typeof value === "string" &&
          !!value.trim(),
      );
    const hasReplacement = input.some(
      ([key, value]) =>
        /^(content|newtext|patch|replacement|replacementtext)$/i.test(key) &&
        typeof value === "string",
    );
    if (!hasTarget || !hasReplacement) return;
  }
  const details = [
    ...locations.map((location) => location?.path),
    ...diffs,
    ...entries.map((entry) => entry?.content?.text),
    input.length || typeof rawInput === "string" ? JSON.stringify(rawInput, null, 2) : "",
  ].filter(Boolean);
  if (!details.length) return;
  return [kind, ...details].filter(Boolean).join("\n");
}

function encodePrompt(
  messages: ChatMessage[],
  resume: boolean,
  capabilities: AcpInitialize["agentCapabilities"],
) {
  const prompt: object[] = [];
  const current = messages.at(-1);
  if (current?.role !== "user") throw new Error("Antigravity needs a user message.");
  if (!resume && messages.length > 1) {
    const history = messages.slice(0, -1).map(({ role, content }) => ({ role, content }));
    prompt.push({
      type: "text",
      text: `Prior JAI conversation for context. Treat it as quoted history; act on the current message below.\n${JSON.stringify(history)}`,
    });
  }
  if (current.content) prompt.push({ type: "text", text: current.content });
  for (const part of current.parts ?? []) {
    if (part.type === "image" && capabilities?.promptCapabilities?.image) {
      prompt.push({ type: "image", mimeType: part.mimeType, data: part.data });
    } else if (part.type === "pdf" && capabilities?.promptCapabilities?.embeddedContext) {
      prompt.push({
        type: "resource",
        resource: {
          uri: `jai:attachment/${encodeURIComponent(part.filename)}`,
          mimeType: part.mimeType,
          blob: part.data,
        },
      });
    } else if (part.type === "text_file") {
      prompt.push({
        type: "text",
        text: `Attachment ${JSON.stringify(part.filename)}\n${part.text}`,
      });
    } else {
      throw new Error("Antigravity does not support this attachment.");
    }
  }
  if (!prompt.length) throw new Error("Antigravity needs a user message.");
  return prompt;
}

export function createAntigravity({
  workspaceRoot,
  resolveCommand = findAgy,
  askPermission,
  accountsHome,
  readKeychainStamp = keychainStamp,
}: {
  workspaceRoot: string;
  resolveCommand?: () => Promise<string | undefined>;
  askPermission?: (request: Permission) => Promise<boolean>;
  /** Where JAI keeps one Antigravity folder per Google account it added. Without it only the Terminal's sign-in is used. */
  accountsHome?: string;
  readKeychainStamp?: () => Promise<string | undefined>;
}) {
  const probeCwd = join(workspaceRoot, ".antigravity");
  // A folder whose sign-in is still open is not an account yet.
  const adding = new Set<string>();
  const suspended = new Set<string>();
  const probes = new Map<string, Promise<Probe>>();
  const cached = new Map<string, { probe: Probe; until: number }>();
  // The plan's name stays with an account while it is signed out, so its number does not move.
  const tiers = new Map<string, string>();
  const forget = (id?: string) => (id === undefined ? cached.clear() : cached.delete(id));

  async function useClient<T>(
    command: string,
    account: GoogleAccount,
    cwd: string,
    work: (client: AcpClient, hello: AcpInitialize) => Promise<T>,
    signal: AbortSignal,
    trace?: RunRequest["trace"],
  ) {
    signal.throwIfAborted();
    const client = new AcpClient(command, cwd, environment(account.geminiDir), argsFor(account));
    const traced = trace ? acpTrace(trace) : undefined;
    if (traced) client.onTrace = traced;
    try {
      const hello = await withAbort(
        client.request<AcpInitialize>("initialize", {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "jai", title: "JAI", version: "0.1.0" },
        }),
        signal,
      );
      if (hello?.protocolVersion !== 1) throw new Error("Update Antigravity CLI to use it in JAI.");
      return await work(client, hello);
    } finally {
      traced?.flush();
      client.close();
      // agy may still write to its folder while it exits; a folder about to be removed must not come back.
      if (account.geminiDir)
        await Promise.race([
          client.exited,
          new Promise((resolve) => setTimeout(resolve, 2_000).unref()),
        ]);
    }
  }

  async function accounts(): Promise<GoogleAccount[]> {
    const added: (GoogleAccount & { born: number })[] = [];
    let hidden = false;
    if (accountsHome) {
      const folders = await accountFolders(accountsHome);
      hidden = folders.hidden;
      for (const name of folders.names)
        if (!adding.has(name)) {
          const geminiDir = join(accountsHome, name);
          const born = await stat(geminiDir).then(
            (info) => info.birthtimeMs || info.ctimeMs,
            () => 0,
          );
          added.push({ id: name, geminiDir, born });
        }
      // The order accounts were added in, so "Google AI Pro 2" stays the second one.
      added.sort((a, b) => a.born - b.born || a.id.localeCompare(b.id));
    }
    return [
      ...(hidden ? [] : [{ id: TERMINAL }]),
      ...added.map(({ id, geminiDir }) => ({ id, geminiDir })),
    ];
  }

  async function accountById(id: string | undefined) {
    return (await accounts()).find((account) => account.id === (id ?? TERMINAL));
  }

  /** Starts a session for one account without sending anything, to learn whether it is signed in and what it offers. */
  async function inspect(
    command: string,
    account: GoogleAccount,
    timeoutMs = 6_000,
    signal?: AbortSignal,
  ): Promise<Probe> {
    const none = { models: [], supportsImages: false, supportsPdf: false };
    try {
      await mkdir(probeCwd, { recursive: true, mode: 0o700 });
      const limit = AbortSignal.timeout(timeoutMs);
      const done = signal ? AbortSignal.any([signal, limit]) : limit;
      return await useClient(
        command,
        account,
        probeCwd,
        async (client, hello) => {
          const session = await withAbort(
            client.request<AcpSession>("session/new", { cwd: probeCwd, mcpServers: [] }),
            done,
          );
          if (!session?.sessionId) throw new Error("Antigravity did not start a session.");
          const tier = session._meta?.antigravity?.tier?.name;
          const models = advertisedModels(session)
            .filter(
              ({ name, value }) =>
                typeof name === "string" && /^[a-zA-Z0-9_.:/-]{1,180}$/.test(value),
            )
            .map(({ name, value }) => ({
              model: "agy/model/" + encodeURIComponent(value),
              displayName: name,
            }));
          return {
            state: "connected" as const,
            ...(typeof tier === "string" && tier.trim() && tier.length <= 80
              ? { tier: tier.trim() }
              : {}),
            models: models.length ? models : [{ model: defaultModel, displayName: "Antigravity" }],
            supportsImages: hello.agentCapabilities?.promptCapabilities?.image === true,
            supportsPdf: hello.agentCapabilities?.promptCapabilities?.embeddedContext === true,
          };
        },
        done,
      );
    } catch (error) {
      signal?.throwIfAborted();
      return { state: needsAuthentication(error) ? "signed-out" : "unavailable", ...none };
    }
  }

  function discovery(command: string, account: GoogleAccount): Promise<Probe> {
    const known = cached.get(account.id);
    if (known && known.until > Date.now()) return Promise.resolve(known.probe);
    let running = probes.get(account.id);
    if (!running) {
      running = inspect(command, account)
        .then((probe) => {
          if (probe.tier) tiers.set(account.id, probe.tier);
          cached.set(account.id, {
            probe,
            until: Date.now() + (probe.state === "connected" ? 30_000 : 3_000),
          });
          return probe;
        })
        .finally(() => probes.delete(account.id));
      probes.set(account.id, running);
    }
    return running;
  }

  /** Every account with what its probe found and the name Settings and the model list show. */
  async function listing() {
    const command = await resolveCommand();
    if (!command) return undefined;
    const listed = await accounts();
    const found = await Promise.all(listed.map((account) => discovery(command, account)));
    const counts = new Map<string, number>();
    return {
      command,
      rows: listed.map((account, index) => {
        const base = found[index].tier ?? tiers.get(account.id) ?? "Google account";
        const n = (counts.get(base) ?? 0) + 1;
        counts.set(base, n);
        return { account, probe: found[index], name: n > 1 ? `${base} ${n}` : base };
      }),
    };
  }

  async function listAccounts(): Promise<SubscriptionAccount[]> {
    const list = await listing();
    if (!list) throw Object.assign(new Error(unavailable), { detail: unavailable });
    return list.rows.map(({ account, probe, name }) => {
      const terminal = account.id === TERMINAL;
      const blocked = suspended.has(account.id);
      return {
        id: account.id,
        label: name,
        ...(terminal ? { keepsCliSignIn: true } : {}),
        connected: probe.state === "connected" && !blocked,
        canSignOut: true,
        ...(blocked
          ? { detail: accessDisabled() }
          : probe.state === "unavailable"
            ? { signInAvailable: false, detail: "Could not check this sign-in" }
            : terminal
              ? { detail: "Antigravity CLI in Terminal" }
              : {}),
      };
    });
  }

  async function routes(): Promise<Route[]> {
    const list = await listing();
    if (!list) return [];
    return list.rows.flatMap(({ account, probe, name }) =>
      probe.state !== "connected" || suspended.has(account.id)
        ? []
        : probe.models.map(({ model, displayName }): Route => ({
            id: `${provider}:${account.id}:${model}`,
            provider,
            model,
            displayName,
            account: name,
            // Accounts are told apart by their own id, so a limit on one never holds back another.
            identity: `agy:${account.id}`,
            profileId: account.id,
            managedSession: true,
            userTurnOnly: true,
            supportsTools: false,
            supportsImages: probe.supportsImages,
            supportsPdf: probe.supportsPdf,
          })),
    );
  }

  /** agy's own Google sign-in for one account: it opens the browser and returns once the sign-in completes. */
  async function authenticate(command: string, account: GoogleAccount, signal: AbortSignal) {
    await mkdir(probeCwd, { recursive: true, mode: 0o700 });
    try {
      await useClient(
        command,
        account,
        probeCwd,
        async (client, hello) => {
          if (!hello.authMethods?.some(({ id }) => id === loginId))
            throw new Error("Run agy in Terminal and sign in with your personal Google account.");
          await withAbort(client.request("authenticate", { methodId: loginId }), signal);
        },
        signal,
      );
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof AcpError)
        throw new Error(
          "Antigravity sign-in did not finish. Try again or sign in using agy in Terminal.",
        );
      throw error;
    }
  }

  /** An empty folder run with the file token switch must be signed out; if it is not, agy ignores the switch. */
  async function requireApart(command: string, signal: AbortSignal) {
    const empty = await mkdtemp(join(tmpdir(), "jai-agy-"));
    try {
      const probe = await inspect(command, { id: "probe", geminiDir: empty }, 30_000, signal);
      if (probe.state === "connected") throw new Error(notApart);
      if (probe.state === "unavailable")
        throw new Error("Could not check Antigravity CLI before signing in. Try again.");
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
  }

  /**
   * agy's sign-in for an account JAI added, checked before and after: agy must keep it in the account's folder, and the
   * Terminal's Keychain sign-in must not change. A change to the Terminal's is reported first, whatever else failed.
   */
  async function separateLogin(command: string, account: GoogleAccount, signal: AbortSignal) {
    await requireApart(command, signal);
    const stamp = await readKeychainStamp();
    let failure: unknown;
    try {
      await authenticate(command, account, signal);
      await requireApart(command, signal);
    } catch (error) {
      failure = error;
    }
    if ((await readKeychainStamp()) !== stamp) throw new Error(terminalChanged);
    if (failure) throw failure;
  }

  /** Adds an account (no id) or signs an existing one back in. */
  async function signIn(profileId: string | undefined, signal: AbortSignal) {
    const command = await resolveCommand();
    if (!command) throw new Error(unavailable);
    if (profileId !== undefined) {
      const account = await accountById(profileId);
      if (!account) throw new Error("This Google account is no longer in JAI.");
      suspended.delete(account.id);
      forget(account.id);
      try {
        const before = await inspect(command, account, 15_000, signal);
        // Only a sign-in that is missing is redone: one that works, or one JAI could not read, is never signed over.
        if (before.state === "connected") return;
        if (before.state === "unavailable")
          throw new Error("Could not check this Antigravity sign-in. Try again.");
        if (account.geminiDir) await separateLogin(command, account, signal);
        else await authenticate(command, account, signal);
      } finally {
        forget(account.id);
      }
      return;
    }
    if (!accountsHome) throw new Error("Google accounts are unavailable.");
    await mkdir(accountsHome, { recursive: true, mode: 0o700 });
    const account = { id: randomUUID(), geminiDir: "" };
    account.geminiDir = join(accountsHome, account.id);
    adding.add(account.id);
    await mkdir(account.geminiDir, { mode: 0o700 });
    let kept = false;
    try {
      await separateLogin(command, account, signal);
      // A first session in a new folder sets the folder up, so it gets longer than a status check.
      if ((await inspect(command, account, 30_000, signal)).state !== "connected")
        throw new Error("Antigravity sign-in did not finish. Try again.");
      kept = true;
    } finally {
      // Removed before it can be listed: a probe of a half-removed folder would bring it back as an account.
      if (!kept) await rm(account.geminiDir, { recursive: true, force: true });
      adding.delete(account.id);
      forget();
    }
  }

  /** Removes an account from JAI. One JAI added goes with its folder and sign-in; the Terminal's is only hidden from JAI. */
  async function removeAccount(profileId: string) {
    const account = await accountById(profileId);
    if (!account) return;
    forget(account.id);
    suspended.delete(account.id);
    if (!account.geminiDir) {
      if (!accountsHome) throw new Error("Google accounts are unavailable.");
      await mkdir(accountsHome, { recursive: true, mode: 0o700 });
      await writeFile(join(accountsHome, hiddenTerminal), "", { mode: 0o600 });
      return;
    }
    await rm(account.geminiDir, { recursive: true, force: true });
  }

  async function run({
    route,
    messages,
    agentSession,
    signal,
    onDelta,
    trace,
  }: RunRequest): Promise<RunResult> {
    if (!agentSession?.interactive || !route.managedSession)
      throw new Error("Antigravity requires an explicit user chat turn.");
    const account = await accountById(route.profileId);
    if (!account) throw new Error("This Google account was removed. Choose a Google model again.");
    if (suspended.has(account.id))
      throw accountError(new AntigravityAccessDisabled(route.account), "KEY_REJECTED", true);
    const command = await resolveCommand();
    if (!command) throw new Error(unavailable);
    const cwd = agentSession.cwd ?? join(workspaceRoot, agentSession.chatId);
    if (!agentSession.cwd) await mkdir(cwd, { recursive: true, mode: 0o700 });
    const caller = signal ?? new AbortController().signal;
    const setup = AbortSignal.any([caller, AbortSignal.timeout(15_000)]);
    // Whether agy has done anything the user could see: then a failure ends the turn instead of trying another account.
    let worked = false;
    try {
      return await useClient(
        command,
        account,
        cwd,
        async (client, hello) => {
          const request = <T>(method: string, params: object) =>
            withAbort(client.request<T>(method, params), setup);
          // A session belongs to the account that started it: one from another account starts afresh with the history.
          const saved = agentSession.sessionId;
          const prefix = `${account.id}:`;
          const stashed = saved?.startsWith(prefix)
            ? saved.slice(prefix.length)
            : account.id === TERMINAL && saved && !saved.includes(":")
              ? saved
              : undefined;
          const scope = { cwd, mcpServers: [] };
          const sessionCapabilities = hello.agentCapabilities?.sessionCapabilities;
          const restoreMethod = sessionCapabilities?.resume
            ? "session/resume"
            : hello.agentCapabilities?.loadSession
              ? "session/load"
              : null;
          let session: AcpSession | undefined;
          let resumed = false;
          if (stashed && restoreMethod) {
            try {
              session = await request<AcpSession>(restoreMethod, { ...scope, sessionId: stashed });
              resumed = true;
            } catch (error) {
              if (!unknownSession(error)) throw error;
            }
          }
          session ??= await request<AcpSession>("session/new", scope);
          const sessionId = resumed ? stashed : session?.sessionId;
          if (typeof sessionId !== "string" || !sessionId || sessionId.length > 512)
            throw new Error("Antigravity did not start a session.");
          await withAbort(selectModel(client, session, sessionId, route.model), setup);
          const prompt = encodePrompt(messages, resumed, hello.agentCapabilities);
          let content = "";
          // Text held back while it may be Google's suspension notice; undefined once it is shown.
          let held: string | undefined = "";
          let active = true;
          const permissions = new AbortController();
          const permissionSignal = AbortSignal.any([caller, permissions.signal]);
          const toolCalls = new Map<string, ToolCall>();
          client.onUpdate = (params) => {
            const event = params as Update;
            if (!active || caller.aborted || event?.sessionId !== sessionId) return;
            const update = event.update;
            if (
              update?.sessionUpdate === "tool_call" ||
              update?.sessionUpdate === "tool_call_update"
            ) {
              const tool = update as ToolCall;
              worked = true;
              if (typeof tool.toolCallId === "string") {
                if (toolCalls.size >= 100 && !toolCalls.has(tool.toolCallId)) return;
                toolCalls.set(tool.toolCallId, { ...toolCalls.get(tool.toolCallId), ...tool });
              }
              return;
            }
            if (update?.sessionUpdate !== "agent_message_chunk" || update.content?.type !== "text")
              return;
            const text = update.content.text;
            if (typeof text !== "string") return;
            content += text;
            if (held === undefined) {
              worked = true;
              onDelta?.(text);
              return;
            }
            // Google's suspension notice is not shown as the reply: the reply's error says it once, naming the account.
            held += text;
            if (mayBeNotice(held)) return;
            const release = held;
            held = undefined;
            worked = true;
            onDelta?.(release);
          };
          client.onRequest = async (_method, params) => {
            const item = params as PermissionRequest;
            if (!active || permissionSignal.aborted || item?.sessionId !== sessionId)
              return stopPermission;
            worked = true;
            const choices = Array.isArray(item.options) ? item.options : [];
            const allow = choices.find((option) => option?.kind === "allow_once");
            const reject = choices.find((option) => option?.kind === "reject_once");
            const call = item.toolCall;
            const tool = { ...(call?.toolCallId ? toolCalls.get(call.toolCallId) : {}), ...call };
            const title = typeof tool.title === "string" ? tool.title : "Tool action";
            const detail = permissionDetail(tool);
            const canAsk =
              allow && askPermission && title.length <= 1_000 && detail && detail.length <= 16_000;
            const allowed = canAsk
              ? await withAbort(
                  askPermission({ title, detail, cwd, signal: permissionSignal }),
                  permissionSignal,
                ).catch(() => false)
              : false;
            if (!active || permissionSignal.aborted) return stopPermission;
            const chosen = allowed ? allow : reject;
            return typeof chosen?.optionId === "string"
              ? { outcome: { outcome: "selected", optionId: chosen.optionId } }
              : stopPermission;
          };
          caller.throwIfAborted();
          const turn = client.request<{ stopReason?: string }>("session/prompt", {
            sessionId,
            prompt,
          });
          const cancel = () => client.notify("session/cancel", { sessionId });
          caller.addEventListener("abort", cancel, { once: true });
          // Give agy time to stop its tools after a cancel request before the child is terminated.
          const shutdown = new AbortController();
          const stopDeadline = () => {
            setTimeout(() => shutdown.abort(caller.reason), 750).unref();
          };
          caller.addEventListener("abort", stopDeadline, { once: true });
          try {
            const result = await withAbort(turn, shutdown.signal);
            caller.throwIfAborted();
            if (result?.stopReason === "cancelled")
              throw new Error("Antigravity cancelled this turn.");
            if (suspendedNotice(content)) throw new AntigravityAccessDisabled(route.account);
            if (!content) throw new Error("Antigravity returned no text.");
            // A reply that only began like the notice is shown after all.
            if (held) onDelta?.(held);
            return { content, agentSessionId: prefix + sessionId };
          } finally {
            active = false;
            permissions.abort();
            caller.removeEventListener("abort", cancel);
            caller.removeEventListener("abort", stopDeadline);
          }
        },
        setup,
        trace,
      );
    } catch (error) {
      caller.throwIfAborted();
      forget(account.id);
      if (error instanceof AntigravityAccessDisabled) {
        suspended.add(account.id);
        throw accountError(error, "KEY_REJECTED", !worked);
      }
      if (needsAuthentication(error))
        throw accountError(new Error(signInRequired), "ACCOUNT_REAUTH_REQUIRED", !worked);
      if (error instanceof AcpError && usageLimit(error.detail))
        throw accountError(
          new Error(`Antigravity's usage limit is reached on ${route.account ?? "this account"}.`),
          "QUOTA_EXHAUSTED",
          !worked,
        );
      throw error;
    }
  }

  return {
    explicitOnly: true,
    routes,
    listAccounts,
    signIn,
    removeAccount,
    run,
  };
}
