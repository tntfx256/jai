import { stat } from "node:fs/promises";
import { homedir } from "node:os";

/**
 * The Terminal pane's shells (docs/terminal-plan.md). A shell is a program on a pseudo-terminal that the main process starts and the page only
 * talks to by an id: the page never names a program, a folder or an environment. The page asks to open a shell for a chat; main picks the
 * chat's working folder (else the home folder) and the person's shell, batches what it prints, and ends it, once, when a tab closes, the chat
 * is deleted, the page reloads or the app quits.
 *
 * The pty itself is injected (`PtyFactory`), as `createFiles` takes `spawnGit`: node-pty is a native module that is loaded only when the first
 * shell opens, so this file loads, and is tested, in plain Node.
 */

/** The part of node-pty's `IPty` used here. */
export type PtyLike = {
  readonly pid: number;
  onData(listener: (data: string) => void): unknown;
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): unknown;
  write(data: string): void;
  resize(columns: number, rows: number): void;
  pause(): void;
  resume(): void;
  kill(signal?: string): void;
};
export type PtyOptions = {
  name: string;
  cols: number;
  rows: number;
  cwd: string;
  env: Record<string, string>;
};
export type PtyFactory = (file: string, args: string[], options: PtyOptions) => PtyLike;

export const terminalLimits = {
  perChat: 8,
  total: 24,
  /** The most characters one write may carry; the page cuts a large paste into pieces of this size. */
  write: 64 * 1024,
  /** What has been sent and not yet written by the page: past the high mark the pty is paused, below the low one it runs again. */
  high: 1024 * 1024,
  low: 256 * 1024,
  /** Output is sent to the page at most this often, or at once when this much has gathered. */
  batchMs: 8,
  batchBytes: 64 * 1024,
  /** After the shell was asked to hang up, what is left on its tty is killed. */
  graceMs: 1000,
  columns: { min: 2, max: 1000 },
  rows: { min: 1, max: 500 },
};

/** The environment of a shell: the app's own variables out, the terminal's in. */
export function shellEnv(base: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (/^(ELECTRON_|CHROME_|JAI_)/.test(key) || key === "NODE_OPTIONS") continue;
    env[key] = value;
  }
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  env.TERM_PROGRAM = "JAI";
  if (!/utf-?8/i.test(env.LANG ?? "")) env.LANG = "en_US.UTF-8";
  return env;
}

export type OpenAnswer =
  | { ok: true; id: string; folder: string; fellBack: boolean; shell: string }
  | { ok: false; code: "too-many" | "failed"; message: string };
export type RestartAnswer =
  | { ok: true; folder: string; fellBack: boolean }
  | { ok: false; code: "gone" | "too-many" | "failed"; message: string };

export type ExitEvent = { id: string; code: number | null; signal: string | null };
export type DataEvent = { id: string; data: string };

type Session = {
  id: string;
  chatId: string;
  folder: string;
  shell: string;
  pty: PtyLike | null;
  size: { cols: number; rows: number };
  /** The pty has ended (by itself or by us): nothing more is read from it, and it is never killed again. */
  exited: boolean;
  /** We asked it to end. */
  ending: boolean;
  queue: string[];
  queued: number;
  timer: ReturnType<typeof setTimeout> | null;
  unacked: number;
  paused: boolean;
  /** A pty is being started for it (by open or restart): it counts toward the caps, and a second restart waits for this one. */
  starting: Promise<RestartAnswer> | null;
};

export type TerminalAccess = { chatId: string; folder: string; shell: string };

/** An interactive shell is authorized for this page, chat, folder and program by the native host. */
export function createTerminalPermissions(
  prompt: (request: TerminalAccess & { signal: AbortSignal }) => Promise<boolean>,
) {
  const grants = new Map<string, { folder: string; shell: string }>();
  const revokedChats = new Set<string>();
  let generation = new AbortController();
  let queue: Promise<unknown> = Promise.resolve();
  const approve = (request: TerminalAccess) => {
    const current = generation;
    const result = queue
      .then(async () => {
        if (current.signal.aborted || revokedChats.has(request.chatId)) return false;
        const granted = grants.get(request.chatId);
        if (granted?.folder === request.folder && granted.shell === request.shell) return true;
        if (
          !(await prompt({ ...request, signal: current.signal })) ||
          current.signal.aborted ||
          revokedChats.has(request.chatId)
        )
          return false;
        grants.set(request.chatId, { folder: request.folder, shell: request.shell });
        return true;
      })
      .catch(() => false);
    queue = result;
    return result;
  };
  return {
    approve,
    revoke() {
      grants.clear();
      revokedChats.clear();
      generation.abort();
      generation = new AbortController();
      queue = Promise.resolve();
    },
    revokeChat(chatId: string) {
      grants.delete(chatId);
      revokedChats.add(chatId);
    },
  };
}

export type TerminalDeps = {
  /** The chat's working folder, or null: it may throw for a chat that is gone. */
  resolveFolder: (chatId: string) => string | null;
  /** The host must explicitly approve the exact shell and folder before it starts. */
  approve: (request: TerminalAccess) => Promise<boolean>;
  /** Loads the real pty on the first shell (node-pty); tests give a fake. */
  loadPty: () => Promise<PtyFactory>;
  send: (channel: "jai:term-data" | "jai:term-exit", payload: DataEvent | ExitEvent) => void;
  home?: () => string;
  shell?: () => string;
  env?: () => Record<string, string | undefined>;
  isFolder?: (path: string) => Promise<boolean>;
  /** The processes on the tty of this one (`ps -t`), for the ones left after the grace period. */
  ttyPids?: (pid: number) => Promise<number[]>;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  /** Overridable for tests. */
  graceMs?: number;
  batchMs?: number;
};

const SIGNALS: Record<number, string> = {
  1: "SIGHUP",
  2: "SIGINT",
  3: "SIGQUIT",
  6: "SIGABRT",
  9: "SIGKILL",
  13: "SIGPIPE",
  15: "SIGTERM",
};

export function createTerminals(deps: TerminalDeps) {
  const sessions = new Map<string, Session>();
  const home = deps.home ?? homedir;
  const shellOf = deps.shell ?? (() => process.env.SHELL || "/bin/zsh");
  const isFolder =
    deps.isFolder ??
    (async (path: string) => {
      try {
        return (await stat(path)).isDirectory();
      } catch {
        return false;
      }
    });
  const graceMs = deps.graceMs ?? terminalLimits.graceMs;
  const batchMs = deps.batchMs ?? terminalLimits.batchMs;
  let next = 0;
  let factory: PtyFactory | null = null;

  /** The chat's folder when it is there, else the home folder; `fellBack` says which. */
  async function folderFor(chatId: string): Promise<{ folder: string; fellBack: boolean }> {
    let wanted: string | null = null;
    try {
      wanted = deps.resolveFolder(chatId);
    } catch {
      wanted = null;
    }
    if (wanted && (await isFolder(wanted))) return { folder: wanted, fellBack: false };
    return { folder: home(), fellBack: Boolean(wanted) };
  }

  function flush(session: Session) {
    if (session.timer) clearTimeout(session.timer);
    session.timer = null;
    if (session.queue.length === 0) return;
    const data = session.queue.join("");
    session.queue = [];
    session.queued = 0;
    session.unacked += data.length;
    deps.send("jai:term-data", { id: session.id, data });
    if (
      session.unacked > terminalLimits.high &&
      !session.paused &&
      session.pty &&
      !session.exited
    ) {
      session.paused = true;
      session.pty.pause();
    }
  }

  function attach(session: Session, pty: PtyLike) {
    session.pty = pty;
    session.exited = false;
    session.ending = false;
    pty.onData((data) => {
      if (session.pty !== pty || session.exited) return;
      session.queue.push(data);
      session.queued += data.length;
      if (session.queued >= terminalLimits.batchBytes) flush(session);
      else if (!session.timer) session.timer = setTimeout(() => flush(session), batchMs);
    });
    pty.onExit((event) => {
      if (session.pty !== pty) return;
      session.exited = true;
      flush(session);
      deps.send("jai:term-exit", {
        id: session.id,
        code: event.signal ? null : event.exitCode,
        signal: event.signal ? (SIGNALS[event.signal] ?? `signal ${event.signal}`) : null,
      });
    });
  }

  async function start(session: Session): Promise<{ ok: true } | { ok: false; message: string }> {
    try {
      factory ??= await deps.loadPty();
      // The native module may load after a page detached and its grant was revoked.
      if (sessions.get(session.id) !== session)
        return { ok: false, message: "That shell was closed." };
      const pty = factory(session.shell, ["-l"], {
        name: "xterm-256color",
        cols: session.size.cols,
        rows: session.size.rows,
        cwd: session.folder,
        env: shellEnv((deps.env ?? (() => process.env))()),
      });
      attach(session, pty);
      // It was closed (or the page reloaded) while the pty was starting: nothing tracks it now, so it ends here.
      if (sessions.get(session.id) !== session) void end(session);
      return { ok: true };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  }

  const count = (chatId?: string) =>
    [...sessions.values()].filter((s) => !s.exited && (chatId === undefined || s.chatId === chatId))
      .length;

  /** The sentence for a cap that is reached, or null. A shell that is being started already counts, so calls made together cannot pass it. */
  function overCap(chatId: string): string | null {
    if (count(chatId) >= terminalLimits.perChat)
      return `${terminalLimits.perChat} shells is the most in a chat. Close one to open another.`;
    if (count() >= terminalLimits.total)
      return `${terminalLimits.total} shells is the most. Close one to open another.`;
    return null;
  }

  async function open(chatId: unknown, size: unknown): Promise<OpenAnswer> {
    if (typeof chatId !== "string" || !chatId || chatId.length > 256)
      return { ok: false, code: "failed", message: "That chat is not known." };
    const full = overCap(chatId);
    if (full) return { ok: false, code: "too-many", message: full };
    const cols = clamp((size as { cols?: unknown } | null)?.cols, terminalLimits.columns, 80);
    const rows = clamp((size as { rows?: unknown } | null)?.rows, terminalLimits.rows, 24);
    // The slot is taken before the first await, so that calls made together cannot pass the caps.
    const session: Session = {
      id: `term-${++next}`,
      chatId,
      folder: "",
      shell: shellOf(),
      pty: null,
      size: { cols, rows },
      exited: false,
      ending: false,
      queue: [],
      queued: 0,
      timer: null,
      unacked: 0,
      paused: false,
      starting: null,
    };
    sessions.set(session.id, session);
    const { folder, fellBack } = await folderFor(chatId);
    session.folder = folder;
    if (sessions.get(session.id) !== session)
      return { ok: false, code: "failed", message: "That shell was closed." };
    const approved = await deps
      .approve({ chatId, folder, shell: session.shell })
      .catch(() => false);
    if (!approved || sessions.get(session.id) !== session) {
      sessions.delete(session.id);
      return { ok: false, code: "failed", message: "Terminal access was not approved." };
    }
    const started = await start(session);
    if (sessions.get(session.id) !== session)
      return { ok: false, code: "failed", message: "That shell was closed." };
    if (!started.ok) {
      sessions.delete(session.id);
      return {
        ok: false,
        code: "failed",
        message: `${session.shell} could not be started: ${started.message}`,
      };
    }
    return { ok: true, id: session.id, folder, fellBack, shell: session.shell };
  }

  const live = (id: unknown) => {
    const session = typeof id === "string" ? sessions.get(id) : undefined;
    return session && session.pty && !session.exited ? session : null;
  };

  function write(id: unknown, data: unknown) {
    const session = live(id);
    if (!session || typeof data !== "string") return;
    // A message over the cap is a bug in the page (it cuts a paste into pieces); it is not written.
    if (data.length > terminalLimits.write) return;
    session.pty!.write(data);
  }

  function resize(id: unknown, cols: unknown, rows: unknown) {
    const session = live(id);
    if (!session) return;
    const c = clamp(cols, terminalLimits.columns, session.size.cols);
    const r = clamp(rows, terminalLimits.rows, session.size.rows);
    session.size = { cols: c, rows: r };
    session.pty!.resize(c, r);
  }

  function ack(id: unknown, chars: unknown) {
    const session = typeof id === "string" ? sessions.get(id) : undefined;
    if (!session || typeof chars !== "number" || !Number.isFinite(chars) || chars <= 0) return;
    session.unacked = Math.max(0, session.unacked - chars);
    if (session.paused && session.unacked <= terminalLimits.low && session.pty && !session.exited) {
      session.paused = false;
      session.pty.resume();
    }
  }

  /**
   * Ends the shell once: it is asked to hang up, and after the grace period a shell that did not end, and what is on its tty, are killed.
   * Once the shell is gone its tty is gone too (`ps` shows `??` for what it leaves), so a process that outlives it by ignoring the hang-up
   * (`nohup`, `disown`) is not found, by design: the same as in Terminal.app.
   */
  async function end(session: Session) {
    if (session.ending) return;
    session.ending = true;
    const pty = session.pty;
    if (!pty || session.exited) return;
    const pid = pty.pid;
    try {
      pty.kill("SIGHUP");
    } catch {
      /* it ended on its own */
    }
    if (graceMs <= 0) return;
    await new Promise((resolve) => setTimeout(resolve, graceMs));
    let left: number[] = [];
    if (!session.exited) {
      try {
        left = (await deps.ttyPids?.(pid)) ?? [];
      } catch {
        left = [];
      }
    }
    const kill =
      deps.kill ?? ((target: number, signal: NodeJS.Signals) => process.kill(target, signal));
    for (const target of new Set([...left, ...(session.exited ? [] : [pid])])) {
      if (target === process.pid) continue;
      try {
        kill(target, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
  }

  async function close(id: unknown) {
    const session = typeof id === "string" ? sessions.get(id) : undefined;
    if (!session) return;
    sessions.delete(session.id);
    if (session.timer) clearTimeout(session.timer);
    await end(session);
  }

  /** Every shell of a chat that is gone for good. */
  async function closeChats(chatIds: string[]) {
    const gone = new Set(chatIds);
    await Promise.all(
      [...sessions.values()].filter((s) => gone.has(s.chatId)).map((s) => close(s.id)),
    );
  }

  /** The page reloaded or the app is quitting: nothing runs for a page that is not there. */
  async function closeAll() {
    await Promise.all([...sessions.keys()].map((id) => close(id)));
  }

  /** The same tab again after its shell ended: a new shell in the folder it opened in (the page never names one). */
  function restart(id: unknown): Promise<RestartAnswer> {
    const session = typeof id === "string" ? sessions.get(id) : undefined;
    if (!session)
      return Promise.resolve({ ok: false, code: "gone", message: "That shell is not there." });
    if (session.starting) return session.starting;
    if (session.pty && !session.exited)
      return Promise.resolve({ ok: true, folder: session.folder, fellBack: false });
    const full = overCap(session.chatId);
    if (full) return Promise.resolve({ ok: false, code: "too-many", message: full });
    // From here it counts toward the caps again, and a second restart waits for this one.
    session.unacked = 0;
    session.paused = false;
    session.pty = null;
    session.exited = false;
    session.starting = (async (): Promise<RestartAnswer> => {
      try {
        const { folder, fellBack } = (await isFolder(session.folder))
          ? { folder: session.folder, fellBack: false }
          : { folder: home(), fellBack: true };
        session.folder = folder;
        if (sessions.get(session.id) !== session)
          return { ok: false, code: "gone", message: "That shell is not there." };
        const approved = await deps
          .approve({
            chatId: session.chatId,
            folder,
            shell: session.shell,
          })
          .catch(() => false);
        if (!approved || sessions.get(session.id) !== session) {
          session.exited = true;
          return { ok: false, code: "failed", message: "Terminal access was not approved." };
        }
        const started = await start(session);
        if (sessions.get(session.id) !== session)
          return { ok: false, code: "gone", message: "That shell is not there." };
        if (!started.ok) {
          session.exited = true;
          return {
            ok: false,
            code: "failed",
            message: `${session.shell} could not be started: ${started.message}`,
          };
        }
        return { ok: true, folder, fellBack };
      } finally {
        session.starting = null;
      }
    })();
    return session.starting;
  }

  return { open, write, resize, ack, close, closeChats, closeAll, restart, count };
}

function clamp(value: unknown, range: { min: number; max: number }, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(range.max, Math.max(range.min, Math.floor(value)));
}

type Sender = { sender: unknown; senderFrame?: { url?: string } | null };
type Registrar = {
  handle(channel: string, listener: (event: Sender, ...args: unknown[]) => unknown): void;
};

/** The calls the page makes. Each checks that the main window's own page is asking; the arguments are checked again in the calls. */
export function registerTerminalIpc(
  ipc: Registrar,
  terminals: ReturnType<typeof createTerminals>,
  trusted: (event: Sender) => boolean,
) {
  const guarded =
    <T>(run: (...args: unknown[]) => Promise<T> | T) =>
    (event: Sender, ...args: unknown[]) => {
      if (!trusted(event)) throw new Error("Not allowed");
      return run(...args);
    };
  ipc.handle(
    "jai:term-open",
    guarded((chatId, size) => terminals.open(chatId, size)),
  );
  ipc.handle(
    "jai:term-write",
    guarded((id, data) => terminals.write(id, data)),
  );
  ipc.handle(
    "jai:term-resize",
    guarded((id, cols, rows) => terminals.resize(id, cols, rows)),
  );
  ipc.handle(
    "jai:term-ack",
    guarded((id, chars) => terminals.ack(id, chars)),
  );
  ipc.handle(
    "jai:term-restart",
    guarded((id) => terminals.restart(id)),
  );
  ipc.handle(
    "jai:term-close",
    guarded((id) => terminals.close(id)),
  );
}
