// Settings > Accounts (the Mac's main process, and the phone's host) (docs/planner-plan.md, part 1): the Google and Microsoft accounts together, the one sign-in
// at a time, the move of the first Gmail sign-in onto the new store, and the window's calls (`jai:accounts-*`). The accounts' own
// sign-in, refresh and requests are google.ts and microsoft.ts; the schedules read mail through the Google accounts.
import type { AccountDefaults, PlannerPrefs } from "@jai/plugin-api/contracts";
import {
  forgetAccount,
  newTones,
  providerOfId,
  settleDefaults,
  shownDefaults,
  type ShownDefaults,
} from "./account-defaults.ts";
import { decode, encode, type TokenStore } from "./account-session.ts";
import { googleId, type AccountView, type GoogleAccounts, type SignInResult } from "./google.ts";
import type { MicrosoftAccounts } from "./microsoft.ts";

export type Provider = "google" | "microsoft";

/** JAI's settings the accounts keep: which was added when and picked as the default, and the colours (with the calendars menu). */
export type AccountSettings = {
  defaults(): AccountDefaults | null;
  setDefaults(next: AccountDefaults): void;
  planner(): PlannerPrefs | null;
  setPlanner(next: PlannerPrefs): void;
};
/** Kept for this run only, where the app gives no settings. */
function heldSettings(): AccountSettings {
  let defaults: AccountDefaults | null = null;
  let planner: PlannerPrefs | null = null;
  return {
    defaults: () => defaults,
    setDefaults: (next) => void (defaults = next),
    planner: () => planner,
    setPlanner: (next) => void (planner = next),
  };
}

/** The old build's token store (`google-tokens`), which this one reads and never writes. */
type LegacyStore = { getKey(id: string): Promise<string | null> };
/** Where the address of the moved Gmail sign-in is kept, once (the engine's settings). Setting it again keeps the first. */
export type LegacyRecord = { get(): string | null; set(address: string): string };

export type AccountsOverview = {
  accounts: AccountView[];
  /** Why a provider can't sign anyone in (its client isn't set), or null. */
  clients: Record<Provider, string | null>;
  /** The address of the first Gmail sign-in, moved over; an email schedule with no account reads it. */
  legacy: string | null;
  /** The account new items go to, per provider and between them (account-defaults.ts). */
  defaults: ShownDefaults;
};

export interface AccountsOptions {
  google: GoogleAccounts;
  microsoft: MicrosoftAccounts;
  /** The new store, for the move. */
  store: TokenStore;
  legacyStore: LegacyStore;
  legacyRecord: LegacyRecord;
  settings?: AccountSettings;
  /** An account was added, replaced or removed. */
  changed?: (change: { provider: Provider; id?: string }) => void;
  /** An account just signed in: Google's carries the mailbox's history id, from which only newer mail starts a run. */
  signedIn?: (result: SignInResult & { provider: Provider; historyId?: string }) => void;
}

const idOk = (value: unknown) =>
  typeof value === "string" && /^(google|microsoft):./.test(value) && value.length <= 330;

export function createAccounts({
  google,
  microsoft,
  store,
  legacyStore,
  legacyRecord,
  settings = heldSettings(),
  changed,
  signedIn,
}: AccountsOptions) {
  let moving: Promise<void> | null = null;

  /**
   * The first Gmail sign-in becomes the first Google account: its refresh token is read from the old store and saved under its address,
   * and only then is the address recorded as the legacy account. The old entry is never changed or removed (the build before this one
   * still reads it). Once recorded it isn't moved again, so an account removed here doesn't come back. A failure leaves nothing recorded,
   * and the next call tries again.
   */
  function migrate(): Promise<void> {
    moving ??= (async () => {
      if (legacyRecord.get() !== null) return;
      const old = decode(await legacyStore.getKey("gmail"), ["gmail.readonly"]);
      if (!old) return;
      const id = googleId(old.email);
      // An account signed in again here before the move, with more than the old grant, is the one to keep.
      if ((await store.getKey(id)) === null) await store.setKey(id, encode(old));
      legacyRecord.set(old.email.trim().toLowerCase());
    })().finally(() => (moving = null));
    return moving;
  }

  /** The connected accounts, Google's first, each provider's by address. */
  async function views() {
    await migrate().catch(() => {});
    const [g, m] = await Promise.all([google.list(), microsoft.list()]);
    return [...g, ...m].sort(
      (a, b) => a.provider.localeCompare(b.provider) || a.address.localeCompare(b.address),
    );
  }

  /**
   * Brings the stored defaults and colours up to date with these accounts (account-defaults.ts), writing only what changed, and gives
   * the defaults.
   */
  function settleOver(connected: Awaited<ReturnType<typeof views>>): AccountDefaults {
    const stored = settings.defaults();
    const legacy = legacyRecord.get();
    const next = settleDefaults(connected, stored, legacy ? googleId(legacy) : undefined);
    if (JSON.stringify(next) !== JSON.stringify(stored)) settings.setDefaults(next);
    const prefs = settings.planner() ?? { hidden: [], calendarTones: {}, accountTones: {} };
    const tones = newTones(connected, next.order, prefs.accountTones);
    if (tones) settings.setPlanner({ ...prefs, accountTones: { ...prefs.accountTones, ...tones } });
    return next;
  }
  const settle = async () => settleOver(await views());

  /** The account becomes its provider's default; or its provider the one that takes what names neither. */
  async function pick(id: unknown) {
    if (!idOk(id)) throw new Error("Unknown account.");
    const connected = await views();
    const view = connected.find((v) => v.id === id);
    if (!view) throw new Error("That account isn’t connected.");
    if (!view.blocks.calendar && !view.blocks.tasks)
      throw new Error("An account with Mail only can’t be the default.");
    settings.setDefaults({ ...settleOver(connected), [view.provider]: view.id });
    changed?.({ provider: view.provider, id: view.id });
  }
  async function pickProvider(provider: unknown) {
    if (provider !== "google" && provider !== "microsoft") throw new Error("Unknown provider.");
    const next = await settle();
    settings.setDefaults({ ...next, provider });
    changed?.({ provider });
  }

  async function overview(): Promise<AccountsOverview> {
    const connected = await views();
    return {
      accounts: connected,
      defaults: shownDefaults(connected, settleOver(connected)),
      clients: {
        google: google.clientStatus()?.missing ?? null,
        microsoft: microsoft.clientStatus()?.missing ?? null,
      },
      legacy: legacyRecord.get(),
    };
  }

  // One sign-in at a time: each opens a server and a browser page.
  let signing: Promise<unknown> | null = null;
  async function connect(provider: Provider, signal?: AbortSignal) {
    if (provider !== "google" && provider !== "microsoft") throw new Error("Unknown provider.");
    if (signing) throw new Error("A sign-in is already open. Finish it in your browser first.");
    await migrate().catch(() => {});
    const run = provider === "google" ? google.signIn(signal) : microsoft.signIn(signal);
    signing = run.catch(() => {});
    try {
      const result = await run;
      signedIn?.({ ...result, provider });
      // Its colour and place are there when the window reads the accounts again.
      await settle().catch(() => {});
      changed?.({ provider, id: result.id });
      const { historyId: _historyId, ...shown } = result;
      return shown;
    } finally {
      signing = null;
    }
  }

  async function disconnect(id: unknown) {
    if (!idOk(id)) throw new Error("Unknown account.");
    const provider: Provider = providerOfId(id as string);
    if (provider === "google") await google.disconnect((id as string).slice("google:".length));
    else await microsoft.disconnect(id as string);
    settings.setDefaults(forgetAccount(settings.defaults(), id as string));
    await settle().catch(() => {});
    changed?.({ provider, id: id as string });
  }

  return {
    google,
    microsoft,
    migrate,
    overview,
    settle,
    connect,
    disconnect,
    pick,
    pickProvider,
    legacyAddress: () => legacyRecord.get(),
    register(handle: (channel: string, fn: (event: unknown, ...args: any[]) => unknown) => void) {
      handle("jai:accounts-list", () => overview());
      handle("jai:accounts-connect", (_e, provider) => connect(provider));
      handle("jai:accounts-disconnect", (_e, id) => disconnect(id));
      handle("jai:accounts-default", (_e, id) => pick(id));
      handle("jai:accounts-default-provider", (_e, provider) => pickProvider(provider));
    },
  };
}
export type Accounts = ReturnType<typeof createAccounts>;
