// What the Planner last read, kept on this Mac so its cards open at once and offline, showing how old they are (docs/planner-plan.md, part 2,
// "The cache"). `<userData>/planner/cache.json`, mode 0600 in a 0700 folder.
//
// It holds only what a card draws and what the no-send guards need (guard g): an event's title, times, place, calendar, the has-others flag,
// the organizer flag, the account's answer and the etag; a todo's title, list, due day, done state and a hash of its notes (to tell a
// repeating todo's copies from two different todos). Never notes, never who else is on an event, never mail. An account's part goes when the account does. It is never copied into a scratch profile and never logged.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { CalendarInfo, EventRow, TodoRow } from "./planner-sources.ts";

export type CachedWindow = { at: number; calendars: CalendarInfo[]; events: EventRow[] };
export type CachedTodos = { at: number; rows: TodoRow[] };
type Part = { windows: Record<string, CachedWindow>; todos: Record<string, CachedTodos> };
/** 2: Google's event keys no longer hold the start time; what was kept under the old keys is read again. */
type File = { version: 2; accounts: Record<string, Part> };

/** How many windows an account keeps: the latest read ones. */
export const KEPT_WINDOWS = 12;
const KEPT_EVENTS = 2000;
const KEPT_TODOS = 2000;

/** A row as the cache keeps it: no notes, and nothing but the row's own fields. */
const clean = <T extends { notes?: string }>(row: T): T => {
  const { notes: _notes, ...rest } = row;
  return rest as T;
};

/** Where the cache's text is kept, when not in a file: the phone keeps it in memory, so a restart reads the calendar again. */
export interface PlannerCachePersist {
  read(): string | null;
  write(text: string): void;
  remove(): void;
}

export interface PlannerCacheOptions {
  /** The folder of the cache (`<userData>/planner`). */
  dir: string;
  /** Replaces the file under `dir`; with none, today's file is used. */
  persist?: PlannerCachePersist;
}

export function createPlannerCache({ dir, persist }: PlannerCacheOptions) {
  const file = join(dir, "cache.json");
  let data: File | null = null;

  function load(): File {
    if (data) return data;
    data = { version: 2, accounts: {} };
    try {
      const parsed = JSON.parse((persist ? persist.read() : readFileSync(file, "utf8")) ?? "null");
      if (parsed?.version === 2 && parsed.accounts && typeof parsed.accounts === "object")
        data = parsed;
    } catch {
      /* none yet, or unreadable: start empty */
    }
    return data!;
  }

  function save() {
    if (persist) return persist.write(JSON.stringify(data));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const temporary = `${file}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(data), { mode: 0o600 });
    chmodSync(temporary, 0o600);
    renameSync(temporary, file);
  }

  const part = (account: string): Part => (load().accounts[account] ??= { windows: {}, todos: {} });

  return {
    window(account: string, key: string): CachedWindow | null {
      return load().accounts[account]?.windows[key] ?? null;
    },
    putWindow(account: string, key: string, value: CachedWindow) {
      const p = part(account);
      p.windows[key] = {
        at: value.at,
        calendars: value.calendars,
        events: value.events.slice(0, KEPT_EVENTS).map(clean),
      };
      const keys = Object.keys(p.windows).sort((a, b) => p.windows[b].at - p.windows[a].at);
      for (const old of keys.slice(KEPT_WINDOWS)) delete p.windows[old];
      save();
    },
    todos(account: string, kind: string): CachedTodos | null {
      return load().accounts[account]?.todos[kind] ?? null;
    },
    putTodos(account: string, kind: string, value: CachedTodos) {
      part(account).todos[kind] = {
        at: value.at,
        rows: value.rows.slice(0, KEPT_TODOS).map(clean),
      };
      save();
    },
    /** What was read under a key, from any account's windows or todo lists. */
    find(key: string): EventRow | TodoRow | null {
      for (const part of Object.values(load().accounts)) {
        for (const window of Object.values(part.windows)) {
          const found = window.events.find((e) => e.key === key);
          if (found) return found;
        }
        for (const list of Object.values(part.todos)) {
          const found = list.rows.find((t) => t.key === key);
          if (found) return found;
        }
      }
      return null;
    },
    /** After a write: what was read for the account is read again when next asked, and still shown offline. */
    stale(account: string) {
      const part = load().accounts[account];
      if (!part) return;
      for (const window of Object.values(part.windows)) window.at = 0;
      for (const list of Object.values(part.todos)) list.at = 0;
      save();
    },
    /** Drops what was read for an account. */
    forget(account: string) {
      if (load().accounts[account]) {
        delete load().accounts[account];
        save();
      }
    },
    /** Drops the part of every account not in the list: the accounts that were removed. */
    keepOnly(accounts: readonly string[]) {
      let changed = false;
      for (const id of Object.keys(load().accounts))
        if (!accounts.includes(id)) {
          delete load().accounts[id];
          changed = true;
        }
      if (changed) save();
    },
    /** Everything, for a test or a reset. */
    clear() {
      data = { version: 2, accounts: {} };
      if (persist) persist.remove();
      else if (existsSync(file)) rmSync(file);
    },
    file,
  };
}
export type PlannerCache = ReturnType<typeof createPlannerCache>;
