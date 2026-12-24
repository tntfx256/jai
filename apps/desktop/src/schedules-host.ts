import { readFileSync, writeFileSync } from "node:fs";
import {
  createGmailWatcher,
  createOutlookWatcher,
  latestGmailEmail,
  latestOutlookEmail,
  type LatestEmail,
} from "@jai/accounts/email";
import { emailSources, type EmailSource } from "@jai/engine/schedule-email";
import { emailAsData, emailMatches, type GmailEmail } from "@jai/accounts/gmail";
import { UNAVAILABLE_REASON, type MacWake, type WakeStatus } from "./mac-wake.ts";

/**
 * Schedules in the app (docs/schedules-plan.md): the clock that asks the engine what is due, the Mac's wakes kept in step with the
 * schedules, Gmail and Outlook checked for email schedules, the login item while a schedule is on, notifications when a run needs the user, and the
 * window's calls. The engine keeps the schedules and runs them (packages/engine/src/schedules.ts).
 */

type Schedules = {
  list(): any[];
  get(id: string): any;
  runOfChat(chatId: string): any;
  chatOf(scheduleId: string): string;
  attention(): "working" | "failed" | null;
  markSeen(): void;
  create(input: unknown): any;
  update(id: string, patch: unknown): any;
  setEnabled(id: string, enabled: boolean): any;
  remove(id: string): Promise<void>;
  runNow(
    id: string,
    again?: boolean | string,
    email?: { from: string; subject: string; date?: string; data: string },
  ): any;
  stopRun(runId: string): boolean;
  removeRun(runId: string): Promise<void>;
  check(): void;
  fireEmail(id: string, email: { from: string; subject: string; date?: string; data: string }): any;
  wakeTimes(limit?: number): Date[];
  nextWakeRun(): Date | null;
  working(): boolean;
  setOpenAtLogin(open: boolean): void;
  wantsLogin(): boolean;
};
type Engine = {
  schedules: Schedules;
  on(event: string, listener: (...args: any[]) => void): unknown;
};
type Provider = "google" | "microsoft";
/** What a schedule's email account lacks, as the overview and the banner say it. */
export type GmailStatus = { provider?: "microsoft" } & (
  | { state: "no-client"; reason: string }
  | { state: "disconnected" }
  | { state: "connected"; email: string }
  | { state: "reconnect"; email: string; reason: string }
  /** Signed in, but its grant has no Mail (it was unticked at sign-in): no email starts a run until it is signed in again. */
  | { state: "no-mail"; email: string }
);
/** The accounts of Settings > Accounts (accounts.ts) as email schedules use them. */
type Accounts = {
  /** Moves the first Gmail sign-in onto the new store, once. */
  migrate(): Promise<void>;
  /** The address of that first sign-in; an email schedule with no account reads it. */
  legacyAddress(): string | null;
  google: {
    list(): Promise<
      { address: string; state: "connected" | "reconnect"; blocks: { mail: boolean } }[]
    >;
    get(
      address: string,
      path: string,
      signal?: AbortSignal,
    ): Promise<{ status: number; body: any }>;
    profile(address: string, signal?: AbortSignal): Promise<{ email: string; historyId: string }>;
    clientStatus(): { missing: string } | null;
  };
  /** Outlook's accounts; left out where there are none. */
  microsoft?: {
    list(): Promise<
      { id: string; address: string; state: "connected" | "reconnect"; blocks: { mail: boolean } }[]
    >;
    send(
      id: string,
      method: "GET",
      url: string,
      options?: { signal?: AbortSignal; prefer?: string[] },
    ): Promise<{ status: number; body: any }>;
    clientStatus(): { missing: string } | null;
  };
};
type Handle = (channel: string, fn: (event: unknown, ...args: any[]) => unknown) => void;

/** The login item as macOS reports it (Electron's `getLoginItemSettings().status`). */
export type LoginItemState = "enabled" | "not-registered" | "requires-approval" | "not-found";
export type LoginItem = {
  state(): LoginItemState;
  /** Registers JAI as a login item, or removes it. */
  set(open: boolean): void;
};
/** What Settings > Permissions shows of the login item. `schedulesOn`: a schedule is on, so Off stops it running. */
export type LoginStatus = {
  state: "unavailable" | "on" | "off" | "requires-approval";
  schedulesOn: boolean;
};
/** The wake helper's state, and the next time it wakes the Mac when it is on. */
export type WakeAnswer = WakeStatus & { next?: string; failed?: boolean };

export type ScheduleNotices = {
  /** A schedule that wakes the Mac is on, and JAI may not wake it yet. */
  wake?: WakeStatus;
  /** An email schedule is on, and Gmail isn't connected. */
  gmail?: GmailStatus;
};

const CHECK_MS = 30_000;
const GMAIL_MS = 60_000;
const WAKE_REFRESH_MS = 60 * 60_000;
/** After a sleep, a run of a waking schedule due within this long keeps the Mac awake until it starts. */
const BRIDGE_MS = 3 * 60_000;

const id = (value: unknown, what = "schedule") => {
  if (typeof value !== "string" || !/^[0-9a-f-]{36}$/.test(value))
    throw new Error(`Invalid ${what}.`);
  return value;
};

const checkWakePreference = (input: unknown) => {
  if (input !== null && typeof input === "object" && "wake" in input && input.wake !== false)
    throw new Error(UNAVAILABLE_REASON);
};

export function createSchedulesHost({
  engine,
  wake,
  accounts,
  gmailCursorFile,
  loginItem,
  openLoginItems,
  notify,
  send,
  powerMonitor,
  keepAwake,
}: {
  engine: Engine;
  wake: MacWake;
  accounts: Accounts;
  /** Where each Google account's last Gmail history id is kept between launches. */
  gmailCursorFile: string;
  /** JAI's login item; null when JAI runs from source. */
  loginItem: LoginItem | null;
  openLoginItems: () => Promise<{ ok: true } | { ok: false; reason: string }>;
  notify: (notice: {
    key: string;
    title: string;
    body: string;
    kind?: "question" | "failed";
  }) => void;
  /** Tells the window that schedules changed. */
  send: (event: { type: string; scheduleId?: string | null }) => void;
  powerMonitor: { on(event: string, listener: () => void): unknown };
  /** Keeps the Mac from sleeping (true) or lets it sleep again (false). */
  keepAwake: (on: boolean) => void;
}) {
  const schedules = engine.schedules;
  const timers: ReturnType<typeof setInterval>[] = [];
  let wakeSync: ReturnType<typeof setTimeout> | undefined;

  // ---- A working run keeps the Mac awake, so a Mac woken for it doesn't go back to sleep before the run ends. The Mac wakes a minute
  // before the run is due, so after a sleep it is also kept awake until a run due within minutes has started.
  let awake = false;
  let stopped = false;
  let bridging = false;
  let bridge: ReturnType<typeof setTimeout> | undefined;
  const followRuns = () => {
    let on = bridging;
    if (!on)
      try {
        on = schedules.working();
      } catch (error) {
        console.error("schedules working", error);
      }
    if (stopped) on = false;
    if (on === awake) return;
    awake = on;
    keepAwake(on);
  };
  const bridgeToRun = () => {
    let due: Date | null = null;
    try {
      due = schedules.nextWakeRun();
    } catch (error) {
      console.error("schedules next wake run", error);
    }
    const wait = due ? due.getTime() - Date.now() : Infinity;
    if (!(wait > 0 && wait <= BRIDGE_MS)) return;
    clearTimeout(bridge);
    bridging = true;
    followRuns();
    bridge = setTimeout(
      () => {
        check();
        bridging = false;
        followRuns();
        // The next waking run may be due soon, while the Mac is still awake from this one: no wake and no resume would come for it.
        bridgeToRun();
      },
      Math.max(0, wait) + 2_000,
    );
  };

  // ---- What is due.
  const check = () => {
    try {
      schedules.check();
    } catch (error) {
      console.error("schedules check", error);
    }
  };

  // ---- The Mac's wakes, and the login item.
  /**
   * The login item follows what JAI wants of it (the person's choice, or whether a schedule is on). One the person turned off in Login
   * Items (`requires-approval`) is left so: only Turn On… in Settings, which opens Login Items, brings it back.
   */
  const syncLogin = () => {
    if (!loginItem) return;
    const want = schedules.wantsLogin();
    const state = loginItem.state();
    if (state === "requires-approval") return;
    if (want !== (state === "enabled")) loginItem.set(want);
  };
  const loginStatus = (): LoginStatus => {
    const schedulesOn = schedules.list().some((s) => s.enabled);
    if (!loginItem) return { state: "unavailable", schedulesOn };
    const state = loginItem.state();
    return {
      state: state === "enabled" ? "on" : state === "requires-approval" ? state : "off",
      schedulesOn,
    };
  };
  const wakeAnswer = async (status?: WakeStatus): Promise<WakeAnswer> => {
    const read = status ?? (await wake.status());
    if (read.state !== "enabled") return read;
    const next = schedules.wakeTimes(1)[0];
    return next ? { ...read, next: next.toISOString() } : read;
  };

  const syncWakes = async () => {
    try {
      syncLogin();
    } catch (error) {
      console.error("login item", error);
    }
    const status = await wake.status();
    if (status.state !== "enabled") return;
    const result = await wake.setWakes(schedules.wakeTimes());
    if (!result.ok) console.error("wakes", result.reason);
  };
  /** Calls to the wake helper go one at a time, so a sync can't set wakes while waking is being turned off. */
  let wakeQueue: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = wakeQueue.then(fn, fn);
    wakeQueue = next.catch(() => {});
    return next;
  };
  const syncSoon = () => {
    clearTimeout(wakeSync);
    wakeSync = setTimeout(
      () => void inTurn(syncWakes).catch((error) => console.error("wakes", error)),
      1000,
    );
  };

  // ---- Mail: one watcher and one cursor for each account that has Mail.
  /**
   * Google's history ids under `accounts` and Outlook's cursors under `outlook`, one for each address. The file also keeps the
   * top-level `historyId` the build before accounts read, current for the legacy account (the moved Gmail sign-in): its cursor is
   * carried over, and that build, if it runs again, doesn't start from a stale one.
   */
  type CursorFile = {
    historyId?: string;
    accounts?: Record<string, string>;
    outlook?: Record<string, string>;
  };
  const strings = (value: unknown) =>
    Object.fromEntries(
      Object.entries(value ?? {}).filter((e): e is [string, string] => typeof e[1] === "string"),
    );
  const readCursors = (): CursorFile => {
    try {
      const saved = JSON.parse(readFileSync(gmailCursorFile, "utf8"));
      return {
        ...(typeof saved?.historyId === "string" ? { historyId: saved.historyId } : {}),
        accounts: strings(saved?.accounts),
        ...(saved?.outlook ? { outlook: strings(saved.outlook) } : {}),
      };
    } catch {
      return { accounts: {} };
    }
  };
  const writeCursors = (next: CursorFile) =>
    writeFileSync(gmailCursorFile, JSON.stringify(next), { mode: 0o600 });
  const cursors = {
    get(address: string): string | undefined {
      const saved = readCursors();
      return (
        saved.accounts?.[address] ??
        (address === accounts.legacyAddress() ? saved.historyId : undefined)
      );
    },
    /** Moves only this account's cursor: connecting or checking one account never resets another's. */
    set(address: string, historyId: string) {
      const saved = readCursors();
      writeCursors({
        ...saved,
        ...(address === accounts.legacyAddress() ? { historyId } : {}),
        accounts: { ...saved.accounts, [address]: historyId },
      });
    },
  };
  const outlookCursor = (address: string) => ({
    get: () => readCursors().outlook?.[address],
    set(value: string) {
      const saved = readCursors();
      writeCursors({ ...saved, outlook: { ...saved.outlook, [address]: value } });
    },
  });
  /** Outlook's watch starts again from the newest mail at its next check. */
  const dropOutlookCursor = (address: string) => {
    const saved = readCursors();
    if (saved.outlook?.[address] === undefined) return;
    const { [address]: _gone, ...outlook } = saved.outlook;
    writeCursors({ ...saved, outlook });
  };
  /** The mailbox a source reads: its own account, or the legacy one. */
  const accountOf = (source: EmailSource): string =>
    String(source.account || accounts.legacyAddress() || "").toLowerCase();
  /** Whose mailbox that is: a source that doesn't say is Google's. */
  const providerOf = (source: EmailSource): Provider =>
    source.provider === "microsoft" ? "microsoft" : "google";
  /** The sources of a schedule that read this mailbox. */
  const readingFrom = (s: any, provider: Provider, address: string): EmailSource[] =>
    s.enabled && s.trigger?.kind === "email"
      ? emailSources(s.trigger).filter(
          (source) => providerOf(source) === provider && accountOf(source) === address,
        )
      : [];
  const reads = (s: any, provider: Provider, address: string) =>
    readingFrom(s, provider, address).length > 0;
  const onEmail = (provider: Provider, address: string, email: GmailEmail) => {
    for (const s of schedules.list()) {
      // An email that two of its sources match is still one email, so one run.
      if (
        !readingFrom(s, provider, address).some((source) =>
          emailMatches({ from: source.from, subject: source.subject }, email),
        )
      )
        continue;
      schedules.fireEmail(s.id, {
        from: email.from,
        subject: email.subject,
        date: email.date,
        data: emailAsData(email),
      });
    }
  };
  /**
   * Run Now on an email schedule (docs/design/run-now-email.md): the newest email, in the last 30 days, that any source matches, from
   * the mailbox of each source; one run with it. With none, what was and was not read, so the page can say why.
   */
  const runNowWithMail = async (scheduleId: string) => {
    const { schedule } = schedules.get(scheduleId);
    if (schedule.trigger?.kind !== "email") return { run: schedules.runNow(scheduleId) };
    const byMailbox = new Map<
      string,
      { provider: Provider; address: string; sources: EmailSource[] }
    >();
    for (const source of emailSources(schedule.trigger)) {
      const provider = providerOf(source),
        address = accountOf(source);
      const key = `${provider}:${address}`;
      byMailbox.set(key, {
        provider,
        address,
        sources: [...(byMailbox.get(key)?.sources ?? []), source],
      });
    }
    const [google, microsoft] = await Promise.all([
      accounts.google.list(),
      accounts.microsoft ? accounts.microsoft.list() : Promise.resolve([]),
    ]);
    const unreadable: { brand: "Gmail" | "Outlook"; connect: boolean }[] = [];
    const looked: ("Gmail" | "Outlook")[] = [];
    const found: GmailEmail[] = [];
    await Promise.all(
      [...byMailbox.values()].map(async ({ provider, address, sources }) => {
        const brand = provider === "microsoft" ? "Outlook" : "Gmail";
        const matches = (email: Pick<GmailEmail, "from" | "subject">) =>
          sources.some((source) =>
            emailMatches({ from: source.from, subject: source.subject }, email),
          );
        const own = (a: { address: string }) => a.address.toLowerCase() === address;
        const outlook = microsoft.find(own);
        const account = provider === "microsoft" ? outlook : google.find(own);
        if (!account || account.state !== "connected" || !account.blocks.mail)
          return void unreadable.push({ brand, connect: true });
        let result: LatestEmail;
        // A read that hangs ends: the page is waiting on it.
        const signal = AbortSignal.timeout(20_000);
        try {
          result =
            provider === "microsoft"
              ? await latestOutlookEmail({
                  get: (url, prefer, signal) =>
                    accounts.microsoft!.send(outlook!.id, "GET", url, { prefer, signal }),
                  matches,
                  signal,
                })
              : await latestGmailEmail({
                  account: { get: (path, signal) => accounts.google.get(address, path, signal) },
                  matches,
                  signal,
                });
        } catch (error) {
          result = { error: (error as Error)?.message || "Couldn't be read." };
        }
        if ("error" in result)
          return void unreadable.push({ brand, connect: Boolean(result.reconnect) });
        looked.push(brand);
        if (result.email) found.push(result.email);
      }),
    );
    const newest = found.sort((a, b) => Date.parse(b.date) - Date.parse(a.date))[0];
    if (!newest) return { none: true as const, looked, unreadable };
    return {
      run: schedules.runNow(scheduleId, false, {
        from: newest.from,
        subject: newest.subject,
        date: newest.date,
        data: emailAsData(newest),
      }),
    };
  };
  const watchers = new Map<string, ReturnType<typeof createGmailWatcher>>();
  const watcherOf = (address: string) => {
    let watcher = watchers.get(address);
    if (!watcher) {
      watcher = createGmailWatcher({
        account: {
          get: (path, signal) => accounts.google.get(address, path, signal),
          profile: (signal) => accounts.google.profile(address, signal),
        },
        cursor: {
          get: () => cursors.get(address),
          set: (id) => cursors.set(address, id),
        },
        onEmail: (email) => onEmail("google", address, email),
      });
      watchers.set(address, watcher);
    }
    return watcher;
  };
  // Outlook's watcher is made for the account's id, which a sign-in of the same address as another person would change.
  const outlookWatchers = new Map<string, ReturnType<typeof createOutlookWatcher>>();
  const outlookWatcherOf = (address: string, accountId: string) => {
    let watcher = outlookWatchers.get(accountId);
    if (!watcher) {
      watcher = createOutlookWatcher({
        get: (url, prefer, signal) =>
          accounts.microsoft!.send(accountId, "GET", url, { prefer, signal }),
        cursor: outlookCursor(address),
        onEmail: (email) => onEmail("microsoft", address, email),
      });
      outlookWatchers.set(accountId, watcher);
    }
    return watcher;
  };
  const wants = (provider: Provider, address: string) =>
    schedules.list().some((s) => reads(s, provider, address));
  const checkOutlook = async () => {
    if (!accounts.microsoft) return;
    const list = await accounts.microsoft.list();
    await Promise.all(
      list
        .filter((a) => a.state === "connected" && a.blocks.mail)
        .map(async (a) => {
          const address = a.address.toLowerCase();
          try {
            // With no email schedule on for the account, its cursor goes: a schedule made later starts from the mail of then.
            if (!wants("microsoft", address)) return dropOutlookCursor(address);
            const result = await outlookWatcherOf(address, a.id).check();
            if ("error" in result) console.error("outlook", result.error);
          } catch (error) {
            console.error("outlook", (error as Error)?.message);
          }
        }),
    );
  };
  const checkGoogle = async () => {
    // The first Gmail sign-in is moved before any cursor is read: its cursor is carried to the moved account, not started again. A move
    // that fails is tried again at the next check, and doesn't hold up the other accounts.
    try {
      await accounts.migrate();
    } catch (error) {
      console.error("accounts", error);
    }
    const list = await accounts.google.list();
    await Promise.all(
      list
        .filter((a) => a.state === "connected" && a.blocks.mail)
        .map(async ({ address }) => {
          try {
            // With no email schedule on for the account, its cursor only follows the inbox: mail from now never starts a run later.
            if (!wants("google", address.toLowerCase())) {
              const { historyId } = await accounts.google.profile(address);
              if (historyId) cursors.set(address.toLowerCase(), historyId);
              return;
            }
            const result = await watcherOf(address.toLowerCase()).check();
            if ("error" in result) console.error("gmail", result.error);
          } catch (error) {
            console.error("gmail", (error as Error)?.message);
          }
        }),
    );
  };
  /** Every mailbox's new mail, both providers'. */
  const checkGmail = async () => {
    await Promise.all([
      checkGoogle(),
      checkOutlook().catch((error) => console.error("outlook", error)),
    ]);
  };
  /** An account just signed in: only mail that comes after the sign-in starts a run, and only for that account. */
  const signedIn = (address: string, historyId?: string, provider?: Provider) => {
    if (provider === "microsoft") return dropOutlookCursor(address.toLowerCase());
    if (historyId) cursors.set(address.toLowerCase(), historyId);
  };

  // ---- Notifications: a run that failed or waits on the user.
  engine.on("scheduleRun", ({ scheduleId, chatId, state }) => {
    if (state !== "failed" && state !== "waiting") return;
    let name = "A schedule";
    let reason = "";
    try {
      const found = schedules.get(scheduleId);
      name = found.schedule.name;
      reason = found.runs.find((r: any) => r.chatId === chatId)?.reason ?? "";
    } catch {}
    notify({
      key: `run:${chatId}`,
      kind: state === "failed" ? "failed" : "question",
      title: state === "failed" ? `${name} failed` : `${name} is waiting for you`,
      body:
        state === "failed"
          ? reason || "Its run failed."
          : "Its run asked you something. Open it to answer.",
    });
  });
  engine.on("schedules", (event) => {
    send({ type: event?.type ?? "changed", scheduleId: event?.scheduleId ?? null });
    followRuns();
    if (event?.type !== "runs" && event?.type !== "seen") syncSoon();
  });

  async function notices(): Promise<ScheduleNotices> {
    const list = schedules.list();
    const out: ScheduleNotices = {};
    if (list.some((s) => s.enabled && s.wake)) {
      const status = await wake.status();
      if (status.state !== "enabled") out.wake = status;
    }
    const email = list.filter((s) => s.enabled && s.trigger?.kind === "email");
    if (email.length) {
      await accounts.migrate().catch(() => {});
      const google = await accounts.google.list();
      const microsoft = (await accounts.microsoft?.list()) ?? [];
      // Each source reads a mailbox of its own: the first one that can't be read is the notice.
      for (const source of email.flatMap((s) => emailSources(s.trigger))) {
        const address = accountOf(source);
        const outlook = providerOf(source) === "microsoft";
        const list = outlook ? microsoft : google;
        const found = list.find((a) => a.address.toLowerCase() === address);
        const client = (outlook ? accounts.microsoft : accounts.google)?.clientStatus();
        const problem: GmailStatus | null = !found
          ? client && !list.length
            ? { state: "no-client", reason: client.missing }
            : { state: "disconnected" }
          : found.state === "reconnect"
            ? {
                state: "reconnect",
                email: found.address,
                reason: `${outlook ? "Microsoft" : "Google"} needs you to connect again.`,
              }
            : !found.blocks.mail
              ? { state: "no-mail", email: found.address }
              : null;
        if (problem) {
          out.gmail = { ...problem, ...(outlook ? { provider: "microsoft" as const } : {}) };
          break;
        }
      }
    }
    return out;
  }

  return {
    start() {
      check();
      followRuns();
      syncSoon();
      void checkGmail().catch((error) => console.error("gmail", error));
      timers.push(setInterval(check, CHECK_MS));
      timers.push(setInterval(() => void checkGmail().catch(() => {}), GMAIL_MS));
      timers.push(setInterval(syncSoon, WAKE_REFRESH_MS));
      for (const timer of timers) timer.unref?.();
      // After a sleep: what came due while it slept, the run the Mac woke for, and the mail that came.
      for (const event of ["resume", "unlock-screen"])
        powerMonitor.on(event, () => {
          if (stopped) return;
          check();
          bridgeToRun();
          void checkGmail().catch(() => {});
          syncSoon();
        });
    },
    /** One check of every mailbox now, as the clock makes every minute. */
    checkGmail,
    signedIn,
    stop() {
      for (const timer of timers) clearInterval(timer);
      clearTimeout(wakeSync);
      clearTimeout(bridge);
      stopped = true;
      bridging = false;
      followRuns();
    },
    register(handle: Handle) {
      handle("jai:schedules", async () => ({
        schedules: schedules.list(),
        attention: schedules.attention(),
        // What stops a schedule is an extra: the list is there without it, so a schedule can still be paused or deleted.
        notices: await notices().catch((error) => {
          console.error("schedule notices", error);
          return {};
        }),
      }));
      handle("jai:schedule", (_e, scheduleId) => schedules.get(id(scheduleId)));
      // The schedule's own chat (docs/design/schedule-chat.md), made the first time its page opens it.
      handle("jai:schedule-chat", (_e, scheduleId) => schedules.chatOf(id(scheduleId)));
      handle("jai:schedule-of-chat", (_e, chatId) =>
        typeof chatId === "string" ? schedules.runOfChat(chatId) : null,
      );
      handle("jai:schedule-create", (_e, input) => {
        checkWakePreference(input);
        return schedules.create(input);
      });
      handle("jai:schedule-update", (_e, scheduleId, patch) => {
        checkWakePreference(patch);
        return schedules.update(id(scheduleId), patch);
      });
      handle("jai:schedule-enable", (_e, scheduleId, enabled) =>
        schedules.setEnabled(id(scheduleId), enabled === true),
      );
      handle("jai:schedule-delete", (_e, scheduleId) => schedules.remove(id(scheduleId)));
      // Run Again names the run it repeats (an email run is run with its email again).
      handle("jai:schedule-run-now", (_e, scheduleId, again) =>
        schedules.runNow(id(scheduleId), typeof again === "string" ? id(again, "run") : false),
      );
      // Run Now with the latest matching email, for an email schedule (docs/design/run-now-email.md).
      handle("jai:schedule-run-now-mail", (_e, scheduleId) => runNowWithMail(id(scheduleId)));
      handle("jai:schedule-stop-run", (_e, runId) => schedules.stopRun(id(runId, "run")));
      // One run and its chat (docs/design/schedule-detail.md); a run that works is refused.
      handle("jai:schedule-delete-run", (_e, runId) => schedules.removeRun(id(runId, "run")));
      handle("jai:schedules-seen", () => schedules.markSeen());
      // A helper read as On gets JAI's wakes soon: an approval made in System Settings sets nothing by itself.
      handle("jai:schedules-wake-status", async () => {
        const answer = await wakeAnswer();
        if (answer.state === "enabled") syncSoon();
        return answer;
      });
      handle("jai:schedules-wake-allow", async () => {
        const status = await wake.register();
        if (status.state !== "enabled" && status.state !== "unavailable") await wake.openSettings();
        syncSoon();
        send({ type: "wake" });
        return wakeAnswer(status);
      });
      // Turning waking off: JAI's wakes are cancelled first, since macOS keeps them after the helper is gone.
      handle("jai:schedules-wake-off", () =>
        inTurn(async () => {
          clearTimeout(wakeSync);
          const before = await wake.status();
          if (before.state === "unavailable") return before;
          // A state that couldn't be read may be On with wakes set: removing the helper then would leave them behind.
          if (before.reason) return { ...before, failed: true };
          if (before.state === "enabled") {
            const cleared = await wake.setWakes([]);
            if (!cleared.ok) return { ...before, reason: cleared.reason, failed: true };
          }
          const status = await wake.unregister();
          send({ type: "wake" });
          if (status.reason) {
            // The helper stayed: its wakes are set again.
            await syncWakes().catch((error) => console.error("wakes", error));
            return { ...(await wakeAnswer(status)), failed: true };
          }
          return wakeAnswer(status);
        }),
      );
      handle("jai:schedules-wake-settings", () => openLoginItems());
      handle("jai:login-item", () => loginStatus());
      handle("jai:login-item-set", (_e, open) => {
        if (typeof open !== "boolean") throw new Error("Invalid choice.");
        schedules.setOpenAtLogin(open);
        loginItem?.set(open);
        return loginStatus();
      });
    },
  };
}
