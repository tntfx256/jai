// Which account takes a new event, todo or draft, and the colour each account has (docs/design/account-colors.md). Pure: what is stored
// is read and written by accounts.ts; planner-writes.ts and email.ts ask here for the account of a call that may name none.
import type { AccountDefaults, PlannerTone } from "@jai/plugin-api/contracts";
import type { AccountView } from "./google.ts";

export type Provider = "google" | "microsoft";
/** The part of an account a call needs. */
export type Block = "calendar" | "tasks" | "mail";

const PROVIDERS: Provider[] = ["google", "microsoft"];
const BRAND: Record<Provider, string> = { google: "Google", microsoft: "Outlook" };
const PART: Record<Block, string> = { calendar: "Calendar", tasks: "Todos", mail: "Mail" };
/** The colours as accounts take them: red last, since it can read as an error. */
const TONE_ORDER: PlannerTone[] = ["accent", "green", "purple", "teal", "orange", "red"];

export const providerOfId = (id: string): Provider =>
  id.startsWith("google:") ? "google" : "microsoft";

/** Events or todos: what a default is for, beside drafts. An account with mail only takes neither. */
export const pickable = (view: AccountView) => view.blocks.calendar || view.blocks.tasks;

/** The views as they were added; one not in `order` yet comes after, as given. */
function inOrder(views: AccountView[], order: string[]) {
  const at = (view: AccountView) => {
    const i = order.indexOf(view.id);
    return i < 0 ? order.length : i;
  };
  return [...views].sort((a, b) => at(a) - at(b));
}

/**
 * The stored defaults brought up to date with the connected accounts: new ones join the order they were added in, and a provider with no
 * default takes its first with a calendar or todos, as does the pick between providers. An id is never dropped here (`forget` does that
 * on Remove), so a default that can't be read stays the default. `first` is the account that is oldest where no order was kept yet.
 */
export function settleDefaults(
  views: AccountView[],
  stored: AccountDefaults | null | undefined,
  first?: string,
): AccountDefaults {
  const next: AccountDefaults = { ...stored, order: [...(stored?.order ?? [])] };
  const fresh = views.filter((v) => !next.order.includes(v.id));
  next.order.push(
    ...[...fresh.filter((v) => v.id === first), ...fresh.filter((v) => v.id !== first)].map(
      (v) => v.id,
    ),
  );
  const added = inOrder(views, next.order).filter(pickable);
  for (const provider of PROVIDERS)
    next[provider] ??= added.find((v) => v.provider === provider)?.id;
  const oldest = next.order.find((id) => next[providerOfId(id)] === id);
  next.provider ??= oldest ? providerOfId(oldest) : undefined;
  for (const key of [...PROVIDERS, "provider"] as const) if (!next[key]) delete next[key];
  return next;
}

/** The account was removed: it leaves the order, and `settleDefaults` puts the next one in its place. */
export function forgetAccount(
  stored: AccountDefaults | null | undefined,
  id: string,
): AccountDefaults {
  const next: AccountDefaults = {
    ...stored,
    order: (stored?.order ?? []).filter((other) => other !== id),
  };
  const provider = providerOfId(id);
  if (next[provider] === id) delete next[provider];
  if (next.provider === provider && !next.order.some((other) => providerOfId(other) === provider))
    delete next.provider;
  return next;
}

/**
 * What Settings shows as picked: the stored default, else the first added of that provider. `successor` is the address of the account
 * that takes a provider's default when its current one is removed, which the question before Remove names.
 */
export function shownDefaults(views: AccountView[], defaults: AccountDefaults) {
  const of = (connected: AccountView[], stored: AccountDefaults, provider: Provider) => {
    const added = inOrder(connected, stored.order).filter((v) => v.provider === provider);
    return stored[provider] ?? (added.find(pickable) ?? added[0])?.id ?? null;
  };
  const successor: Partial<Record<Provider, string>> = {};
  for (const provider of PROVIDERS) {
    const current = of(views, defaults, provider);
    if (!current) continue;
    const rest = views.filter((v) => v.id !== current);
    const id = of(rest, settleDefaults(rest, forgetAccount(defaults, current)), provider);
    const next = rest.find((v) => v.id === id);
    if (next) successor[provider] = next.address;
  }
  return {
    google: of(views, defaults, "google"),
    microsoft: of(views, defaults, "microsoft"),
    provider: defaults.provider ?? inOrder(views, defaults.order)[0]?.provider ?? null,
    successor,
  };
}
export type ShownDefaults = ReturnType<typeof shownDefaults>;

/** A colour for every address that has none, unused by the others while there is one; null when all have theirs. */
export function newTones(
  views: AccountView[],
  order: string[],
  tones: Record<string, PlannerTone>,
): Record<string, PlannerTone> | null {
  const addresses = [...new Set(inOrder(views, order).map((v) => v.address))];
  const used = new Set(addresses.map((a) => tones[a]).filter(Boolean));
  const added: Record<string, PlannerTone> = {};
  let n = used.size;
  for (const address of addresses) {
    if (tones[address]) continue;
    const tone = TONE_ORDER.find((t) => !used.has(t)) ?? TONE_ORDER[n % TONE_ORDER.length];
    n++;
    used.add(tone);
    added[address] = tone;
  }
  return Object.keys(added).length ? added : null;
}

export type Chosen =
  | { view: AccountView; byDefault: boolean }
  /** `ask`: there is no default to go by, so the account has to be named. */
  | { refuse: string; ask?: true };

const named = (views: AccountView[]) => views.map((v) => `${v.address} (${v.provider})`).join(", ");

/**
 * The account a new item goes to: the one named, else the default. It is decided over every connected account, signed-out ones too,
 * and the chosen one's state is the caller's to check: a default that is signed out is refused there, never passed over. `byDefault`
 * is set when no account was named and more than one could have taken it.
 */
export function chooseAccount(
  views: AccountView[],
  defaults: AccountDefaults,
  { account, provider, block }: { account?: string; provider?: Provider; block: Block },
): Chosen {
  const mine = views.filter((v) => !provider || v.provider === provider);
  const can = mine.filter((v) => v.blocks[block]);
  const wanted = account?.trim().toLowerCase();
  if (wanted) {
    const these = mine.filter((v) => v.address.toLowerCase() === wanted);
    const able = these.filter((v) => v.blocks[block]);
    if (able.length === 1) return { view: able[0], byDefault: false };
    if (able.length) return { refuse: `Say which account: ${named(able)}.`, ask: true };
    return {
      refuse: these.length
        ? `${account} has no ${PART[block]}: sign it in again with ${PART[block]} ticked.`
        : `${account} isn’t connected.`,
    };
  }
  const has = (p: Provider) => can.some((v) => v.provider === p);
  const unreadable = (p: Provider) =>
    Boolean(defaults[p]) && !views.some((v) => v.id === defaults[p]);
  let from =
    provider ?? defaults.provider ?? inOrder(views, defaults.order)[0]?.provider ?? "google";
  // Only a call that named no provider moves to the other one, and never past a default that can't be read.
  if (!provider && !has(from) && !unreadable(from))
    from = from === "google" ? "microsoft" : "google";
  if (unreadable(from))
    return {
      refuse: `Your default ${BRAND[from]} account can’t be read. Nothing was added anywhere else.`,
    };
  if (!can.length)
    return {
      refuse: `No ${provider ? `${BRAND[provider]} ` : ""}account with ${PART[block]} is connected.`,
    };
  const own = can.find((v) => v.id === defaults[from]);
  if (own) return { view: own, byDefault: can.length > 1 };
  if (can.length === 1) return { view: can[0], byDefault: false };
  // Nothing stored for it (accounts with mail only): the first added.
  if (!defaults[from])
    return {
      view: inOrder(
        can.filter((v) => v.provider === from),
        defaults.order,
      )[0],
      byDefault: true,
    };
  return { refuse: `Say which account: ${named(can)}.`, ask: true };
}
