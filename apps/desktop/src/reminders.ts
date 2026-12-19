// Apple Reminders in the main process (docs/reminders-plan.md): what Settings > Accounts, the Planner and `todo_read` ask of it. The
// reading itself is the helper's (reminders-helper/), which only reads; nothing here has a way to change a reminder either.
//
// Not a third account: it is a source of todos beside Google and Microsoft. What it read is held in memory only, never in the Planner's
// cache. The helper is given in: main.ts alone passes the real one, so a test or a run from source never reaches real reminders.
import { execFile } from "node:child_process";
import type { RemindersPrefs } from "@jai/plugin-api/contracts";
import { isBundleId, TCCUTIL } from "./permissions.ts";
import { keyFor, notesOf, oneLine, type TodoRow } from "@jai/accounts/planner-sources";
import { REMINDERS_ACCOUNT, type RemindersRead } from "@jai/accounts/reminders-types";

/** How long a read is trusted, as the Planner trusts a provider's (planner.ts, FRESH_MS). */
const FRESH_MS = 30_000;
const READ_TIMEOUT_MS = 20_000;
/** `request` waits for the person to answer macOS. */
const ASK_TIMEOUT_MS = 5 * 60_000;

/** Runs the helper with these arguments: resolves what it printed, rejects when it couldn't run or took too long. */
export type RunHelper = (args: string[], timeoutMs: number) => Promise<string>;

export function helperRunner(binary: string): RunHelper {
  return (args, timeoutMs) =>
    new Promise((resolve, reject) => {
      execFile(
        binary,
        args,
        { timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 32 * 1024 * 1024 },
        (error, stdout) => (error ? reject(error) : resolve(String(stdout))),
      );
    });
}

/**
 * Takes the Reminders grant back with `tccutil reset`, by argument list, for the running app's bundle id. Refused in a run from source,
 * where the id is Electron's (as Microphone's is in permissions.ts).
 */
export function resetReminders(
  installed: boolean,
  bundleId: () => Promise<unknown>,
  run: typeof execFile = execFile,
): () => Promise<boolean> {
  return async () => {
    if (!installed) return false;
    const id = await bundleId();
    if (!isBundleId(id)) return false;
    return new Promise((done) => {
      run(TCCUTIL, ["reset", "Reminders", id], { timeout: 5_000, killSignal: "SIGKILL" }, (error) =>
        done(!error),
      );
    });
  };
}

type Access = "notDetermined" | "restricted" | "denied" | "fullAccess";
const ACCESS: readonly string[] = ["notDetermined", "restricted", "denied", "fullAccess"];
type List = { id: string; name: string; account: string };
type Reminder = {
  id: string;
  list: string;
  title: string;
  notes: string;
  due: string;
  done: boolean;
  repeats: boolean;
};
type Listed = { lists: List[]; reminders: Reminder[] };
type Answer = { access: Access } | Listed;

const text = (value: unknown) => (typeof value === "string" ? value : "");
/** The helper's one line of JSON. Anything else is an error. */
export function parseAnswer(output: string): Answer {
  const line = output.trim().split("\n").pop() ?? "";
  const value = JSON.parse(line) as Record<string, any>;
  if (value?.type === "status" && ACCESS.includes(value.status))
    return { access: value.status as Access };
  if (value?.type === "list" && Array.isArray(value.lists) && Array.isArray(value.reminders))
    return {
      lists: value.lists
        .filter((l: any) => text(l?.id))
        .map((l: any) => ({
          id: l.id,
          name: oneLine(text(l.name), 120),
          account: oneLine(text(l.account), 120),
        })),
      reminders: value.reminders
        .filter((r: any) => text(r?.id))
        .map((r: any) => ({
          id: r.id,
          list: text(r.list),
          title: oneLine(text(r.title), 300),
          notes: notesOf(r.notes),
          due: /^\d{4}-\d{2}-\d{2}$/.test(text(r.due)) ? r.due : "",
          done: r.done === true,
          repeats: r.repeats === true,
        })),
    };
  throw new Error("The Reminders helper gave no usable answer.");
}

export type RemindersState =
  | "off"
  | "connected"
  | "denied"
  | "restricted"
  /** An older macOS, or a build without the helper. */
  | "unavailable"
  /** A run from source, which never reads the Mac's reminders. */
  | "source"
  | "failed";
export type RemindersOverview = {
  state: RemindersState;
  /** Filled when connected. */
  lists: (List & { on: boolean })[];
};
export interface RemindersOptions {
  /** Null where it can't be read at all, with `why`. */
  helper: RunHelper | null;
  why?: "source" | "unavailable";
  settings: { get(): RemindersPrefs | null; set(next: RemindersPrefs): void };
  /** Takes the macOS grant back (`tccutil reset Reminders`); false when it couldn't. */
  reset(): Promise<boolean>;
  /** Called after what is read changed: connected, disconnected or a list switched. */
  changed?: () => void;
  now?: () => number;
}

const notSearched = (why: string) => `Apple Reminders was not searched: ${why}.`;

export function createReminders({
  helper,
  why = "unavailable",
  settings,
  reset,
  changed,
  now = Date.now,
}: RemindersOptions) {
  const prefs = (): RemindersPrefs => settings.get() ?? { on: false, off: [] };
  const held = new Map<boolean, { at: number; listed: Listed }>();
  const running = new Map<boolean, Promise<Answer>>();
  // A read that began before Disconnect is not kept.
  let generation = 0;
  const forget = () => {
    generation++;
    held.clear();
    running.clear();
  };

  const ask = async (args: string[], timeoutMs: number) =>
    parseAnswer(await helper!(args, timeoutMs));

  async function fetch(done: boolean): Promise<Answer> {
    const going = running.get(done);
    if (going) return going;
    const before = generation;
    const made = ask(done ? ["list", "--done"] : ["list"], READ_TIMEOUT_MS)
      .then((answer) => {
        if (before === generation && "lists" in answer)
          held.set(done, { at: now(), listed: answer });
        return answer;
      })
      .finally(() => {
        if (running.get(done) === made) running.delete(done);
      });
    running.set(done, made);
    return made;
  }

  const none = (line: string, problem: string | null = null): RemindersRead => ({
    rows: [],
    counted: false,
    line,
    problem,
    fetched: false,
    asOf: now(),
  });

  function rowsOf(listed: Listed, asOf: number, fetched: boolean): RemindersRead {
    const off = new Set(prefs().off);
    const on = listed.lists.filter((l) => !off.has(l.id));
    const skipped = listed.lists.filter((l) => off.has(l.id)).map((l) => l.name);
    const names = new Map(on.map((l) => [l.id, l.name]));
    if (!on.length && skipped.length)
      return { ...none(notSearched("every list is switched off in Settings > Accounts")), fetched };
    const rows: TodoRow[] = listed.reminders
      .filter((r) => names.has(r.list))
      .map((r) => ({
        key: keyFor("apple", REMINDERS_ACCOUNT, r.list, r.id),
        provider: "apple",
        account: REMINDERS_ACCOUNT,
        listId: r.list,
        list: names.get(r.list)!,
        id: r.id,
        title: r.title,
        due: r.due,
        done: r.done,
        shared: false,
        ...(r.repeats ? { repeats: true } : {}),
        etag: "",
        ...(r.notes ? { notes: r.notes } : {}),
      }));
    return {
      rows,
      counted: true,
      line: `Apple Reminders: searched (${on.length} list${on.length === 1 ? "" : "s"}).${skipped.length ? ` Not searched, switched off in Settings > Accounts: ${skipped.join(", ")}.` : ""}`,
      problem: null,
      fetched,
      asOf,
    };
  }

  async function read({
    done = false,
    fresh = false,
  }: { done?: boolean; fresh?: boolean } = {}): Promise<RemindersRead> {
    if (!helper)
      return none(
        notSearched(
          why === "source" ? "not available in a run from source" : "not available on this Mac",
        ),
      );
    if (!prefs().on) return none(notSearched("not connected (Settings > Accounts)"));
    const cached = held.get(done);
    if (!fresh && cached && now() - cached.at < FRESH_MS)
      return rowsOf(cached.listed, cached.at, false);
    try {
      const answer = await fetch(done);
      // Disconnected while it was being read.
      if (!prefs().on) return none(notSearched("not connected (Settings > Accounts)"));
      if (!("lists" in answer)) {
        forget();
        return none(
          notSearched("macOS access is off"),
          "Couldn’t read Apple Reminders: macOS access is off.",
        );
      }
      return rowsOf(answer, now(), true);
    } catch {
      return none(notSearched("reading it failed"), "Couldn’t read Apple Reminders.");
    }
  }

  /** What Settings shows. Reads the lists only when it is connected. */
  async function overview(): Promise<RemindersOverview> {
    if (!helper) return { state: why, lists: [] };
    try {
      const status = await ask(["status"], READ_TIMEOUT_MS);
      const access = "access" in status ? status.access : "fullAccess";
      if (access === "denied" || access === "restricted") return { state: access, lists: [] };
      if (access !== "fullAccess" || !prefs().on) return { state: "off", lists: [] };
      const answer = await fetch(false);
      if (!("lists" in answer)) return { state: "denied", lists: [] };
      const off = new Set(prefs().off);
      return { state: "connected", lists: answer.lists.map((l) => ({ ...l, on: !off.has(l.id) })) };
    } catch {
      return { state: "failed", lists: [] };
    }
  }

  /** Asks macOS when it hasn't been asked, and turns reading on when it says yes. */
  async function connect(): Promise<RemindersOverview> {
    if (!helper) return overview();
    try {
      const answer = await ask(["request"], ASK_TIMEOUT_MS);
      if ("access" in answer && answer.access === "fullAccess") {
        settings.set({ ...prefs(), on: true });
        changed?.();
      }
    } catch {
      return { state: "failed", lists: [] };
    }
    return overview();
  }

  /** Stops reading and takes the grant back. `revoked` is false when macOS kept it: it is then removed in System Settings. */
  async function disconnect(): Promise<{ revoked: boolean }> {
    settings.set({ ...prefs(), on: false });
    forget();
    changed?.();
    if (!helper) return { revoked: false };
    try {
      return { revoked: await reset() };
    } catch {
      return { revoked: false };
    }
  }

  function setList(id: unknown, on: unknown) {
    if (typeof id !== "string" || !id || id.length > 700 || typeof on !== "boolean")
      throw new Error("Unknown list.");
    const current = prefs();
    const off = current.off.filter((other) => other !== id);
    settings.set({ ...current, off: on ? off : [...off, id] });
    changed?.();
  }

  /** What macOS says, for Settings > Permissions; null where it can't be asked. */
  async function access(): Promise<Access | null> {
    if (!helper) return null;
    const answer = await ask(["status"], READ_TIMEOUT_MS);
    return "access" in answer ? answer.access : "fullAccess";
  }
  /** The macOS prompt alone, from Settings > Permissions: it turns no reading on. */
  async function prompt(): Promise<void> {
    if (helper) await ask(["request"], ASK_TIMEOUT_MS);
  }

  return {
    read,
    overview,
    connect,
    disconnect,
    setList,
    access,
    prompt,
    register(handle: (channel: string, fn: (event: unknown, ...args: any[]) => unknown) => void) {
      handle("jai:reminders-overview", () => overview());
      handle("jai:reminders-connect", () => connect());
      handle("jai:reminders-disconnect", () => disconnect());
      handle("jai:reminders-list", (_e, id, on) => {
        setList(id, on);
        return overview();
      });
    },
  };
}
export type Reminders = ReturnType<typeof createReminders>;
