import { DatabaseSync } from "node:sqlite";
import { isSourceName } from "@jai/plugin-api/marketplace";
import { matchesModelKey, pickerModelLabel } from "@jai/plugin-api/models";
import type { InstalledBinding } from "./supervisor.ts";
import { PluginRpcError } from "./wire.ts";

/** `principal` is the store's opaque PluginLineage.lineage, never a publisher display name. */
export type ClaimBinding = Pick<InstalledBinding, "id" | "principal" | "sha256">;
export interface ProviderPolicy {
  provider: string;
  billing: "subscription" | "api-key";
  explicitOnly: boolean;
  /** Reviewed official keyed adapters may offer only recognized free models to Automatic. */
  automaticFreeKey?: boolean;
  sharesResults: boolean;
  background: "never" | "consent";
  quotaScope: "account" | "route";
  failoverTier: "none" | "fast" | "everyday" | "frontier" | "visual";
  managedSession: boolean;
  userTurnOnly: boolean;
}
export interface ApprovedRoute {
  id: string;
  provider: string;
  model: string;
  /** A host-registered local account ID. For API-key routers this can be a host-owned credential ID. */
  accountId: string;
  aliases: string[];
  /** Security-sensitive route classifications come from the reviewed policy, not the discovery result. */
  free: boolean;
  /** Host-derived eligibility; never copied from a plugin advertisement. */
  automaticFree?: boolean;
}
export interface RouteAdvertisement {
  id: string;
  provider: string;
  model: string;
  accountId: string;
  billing: ProviderPolicy["billing"];
  explicitOnly: boolean;
  automaticFreeKey?: boolean;
  sharesResults: boolean;
  background: ProviderPolicy["background"];
  quotaScope: ProviderPolicy["quotaScope"];
  failoverTier: ProviderPolicy["failoverTier"];
  managedSession: boolean;
  userTurnOnly: boolean;
  free: boolean;
  aliases: string[];
}
export interface AuthorizedRoute extends ApprovedRoute {
  policy: ProviderPolicy;
  /** Host derives this from the registered account, scoped to its provider. */
  identity: string;
  quotaKey: string;
}
export interface RouteIntent {
  selection: "picked" | "automatic" | "failover";
  preferred?: string;
  background: boolean;
  /** True only for an ordinary user chat turn, as determined by the host. */
  userTurn: boolean;
  incomingEmail: boolean;
  backgroundConsent: boolean;
  billingConsent: boolean;
  /** Set only when the host admits an API-key automatic turn under the user's policy. */
  automaticKeyBilling: boolean;
  failoverTier?: ProviderPolicy["failoverTier"];
}
export interface ReviewedClaims {
  /** Derived from the verified manifest by the host, not an activation response. */
  declaredProviders: string[];
  providers: ProviderPolicy[];
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._:/+@-]{0,511}$/;
const HASH = /^[a-f0-9]{64}$/;
const deny = () => new PluginRpcError("PERMISSION_DENIED");
const invalid = () => new PluginRpcError("INVALID_ARGUMENT");
function validId(value: unknown): value is string {
  return typeof value === "string" && ID.test(value);
}
function validBinding(binding: ClaimBinding): boolean {
  return validId(binding.id) && validId(binding.principal) && HASH.test(binding.sha256);
}
function validPolicy(policy: ProviderPolicy): boolean {
  return (
    isSourceName(policy.provider) &&
    ["subscription", "api-key"].includes(policy.billing) &&
    ["never", "consent"].includes(policy.background) &&
    ["account", "route"].includes(policy.quotaScope) &&
    ["none", "fast", "everyday", "frontier", "visual"].includes(policy.failoverTier) &&
    [policy.explicitOnly, policy.sharesResults, policy.managedSession, policy.userTurnOnly].every(
      (v) => typeof v === "boolean",
    ) &&
    (!policy.userTurnOnly || (policy.explicitOnly && policy.background === "never")) &&
    (policy.automaticFreeKey === undefined ||
      policy.automaticFreeKey === false ||
      (policy.automaticFreeKey === true &&
        policy.billing === "api-key" &&
        policy.explicitOnly &&
        policy.background === "never" &&
        ["openrouter", "orcarouter"].includes(policy.provider)))
  );
}

/** Initial generic-provider policy. The host may replace this only after an explicit review. */
export function pickOnlyPolicy(
  provider: string,
  billing: ProviderPolicy["billing"],
): ProviderPolicy {
  return {
    provider,
    billing,
    explicitOnly: true,
    sharesResults: false,
    background: "never",
    quotaScope: "account",
    failoverTier: "none",
    managedSession: false,
    userTurnOnly: false,
  };
}

/** The exact host-approved catalog entry must also match Core’s reviewed free-model allowlist. */
export function isAutomaticFreeRoute(route: AuthorizedRoute): boolean {
  return (
    route.policy.automaticFreeKey === true &&
    route.automaticFree === true &&
    Boolean(pickerModelLabel(route))
  );
}

/** Only the host registers claims, policies, accounts and route identities. Plugin discoveries are checked against them. */
export class ClaimRegistry {
  readonly #db: DatabaseSync;
  readonly #current: (binding: ClaimBinding) => boolean;
  constructor(db: DatabaseSync, current: (binding: ClaimBinding) => boolean) {
    this.#db = db;
    this.#current = current;
    db.exec(`
      CREATE TABLE IF NOT EXISTS plugin_claims (
        kind TEXT NOT NULL, name TEXT NOT NULL, plugin TEXT NOT NULL, principal TEXT NOT NULL,
        target TEXT NOT NULL, PRIMARY KEY(kind, name)
      );
      CREATE TABLE IF NOT EXISTS plugin_claim_policies (
        plugin TEXT NOT NULL, principal TEXT NOT NULL, hash TEXT NOT NULL, provider TEXT NOT NULL,
        policy TEXT NOT NULL, PRIMARY KEY(plugin, principal, hash, provider)
      );
      CREATE TABLE IF NOT EXISTS plugin_claim_accounts (
        id TEXT PRIMARY KEY, plugin TEXT NOT NULL, principal TEXT NOT NULL, provider TEXT NOT NULL,
        identity TEXT NOT NULL, connected INTEGER NOT NULL CHECK(connected IN (0,1))
      );
      CREATE TABLE IF NOT EXISTS plugin_claim_routes (
        plugin TEXT NOT NULL, principal TEXT NOT NULL, hash TEXT NOT NULL, id TEXT NOT NULL,
        route TEXT NOT NULL, advertised INTEGER NOT NULL CHECK(advertised IN (0,1)),
        PRIMARY KEY(plugin, principal, hash, id)
      );
    `);
  }
  #check(binding: ClaimBinding, replacing = false): void {
    if (!validBinding(binding) || this.#current(binding) !== true) throw deny();
    const owner = this.#db
      .prepare("SELECT principal FROM plugin_claims WHERE kind='plugin' AND name=?")
      .get(binding.id);
    if (!replacing && owner && owner.principal !== binding.principal) throw deny();
  }
  #transaction<T>(run: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = run();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }
  #reserve(kind: string, name: string, binding: ClaimBinding, target: string): void {
    const existing = this.#db
      .prepare("SELECT plugin, principal, target FROM plugin_claims WHERE kind=? AND name=?")
      .get(kind, name);
    if (existing) {
      if (
        existing.plugin !== binding.id ||
        existing.principal !== binding.principal ||
        existing.target !== target
      )
        throw deny();
      return;
    }
    this.#db
      .prepare("INSERT INTO plugin_claims VALUES (?, ?, ?, ?, ?)")
      .run(kind, name, binding.id, binding.principal, target);
  }
  #policy(binding: ClaimBinding, provider: string): ProviderPolicy {
    const row = this.#db
      .prepare(
        "SELECT policy FROM plugin_claim_policies WHERE plugin=? AND principal=? AND hash=? AND provider=?",
      )
      .get(binding.id, binding.principal, binding.sha256, provider);
    if (!row) throw deny();
    return JSON.parse(String(row.policy)) as ProviderPolicy;
  }
  #account(binding: ClaimBinding, provider: string, accountId: string) {
    const row = this.#db
      .prepare(
        "SELECT plugin, principal, provider, identity, connected FROM plugin_claim_accounts WHERE id=?",
      )
      .get(accountId);
    if (
      !row ||
      row.plugin !== binding.id ||
      row.principal !== binding.principal ||
      row.provider !== provider ||
      !row.connected
    )
      throw deny();
    return { identity: String(row.identity) };
  }
  #route(binding: ClaimBinding, routeId: string, advertised: boolean): ApprovedRoute {
    const row = this.#db
      .prepare(
        "SELECT route, advertised FROM plugin_claim_routes WHERE plugin=? AND principal=? AND hash=? AND id=?",
      )
      .get(binding.id, binding.principal, binding.sha256, routeId);
    if (!row || (advertised && !row.advertised)) throw deny();
    return JSON.parse(String(row.route)) as ApprovedRoute;
  }

  /**
   * Persist host-reviewed policy for this verified artifact. A new hash needs its own approval.
   *
   * With `moved`, a new install of the plugin ID takes over from an earlier one. The person agreed to it, so the earlier claims,
   * accounts and addresses are dropped, and `moved` gets the earlier install and its source names. It is one database change: if the
   * approval or `moved` fails, everything stays as it was.
   */
  approve(
    binding: ClaimBinding,
    claims: ReviewedClaims,
    moved?: (earlier: string, sources: readonly string[]) => void,
  ): void {
    this.#check(binding, Boolean(moved));
    const declared = new Set(claims.declaredProviders);
    const offered = new Set(claims.providers.map((p) => p.provider));
    if (
      declared.size !== claims.declaredProviders.length ||
      offered.size !== claims.providers.length ||
      claims.providers.some(
        (p) =>
          !validPolicy(p) ||
          !declared.has(p.provider) ||
          (p.automaticFreeKey && binding.id !== `jai/${p.provider}`),
      ) ||
      offered.size !== declared.size
    )
      throw invalid();
    this.#transaction(() => {
      const earlier = moved && this.#release(binding);
      this.#check(binding);
      this.#reserve("plugin", binding.id, binding, binding.id);
      // An explicit policy revision invalidates published routes. The next discovery must pass the new restrictions.
      this.#db
        .prepare("DELETE FROM plugin_claim_policies WHERE plugin=? AND principal=? AND hash=?")
        .run(binding.id, binding.principal, binding.sha256);
      this.#db
        .prepare(
          "UPDATE plugin_claim_routes SET advertised=0 WHERE plugin=? AND principal=? AND hash=?",
        )
        .run(binding.id, binding.principal, binding.sha256);
      for (const policy of claims.providers) {
        this.#reserve("provider", policy.provider, binding, policy.provider);
        // Select the known fields to avoid accidentally persisting unrelated input from an approval UI.
        const {
          provider,
          billing,
          explicitOnly,
          automaticFreeKey,
          sharesResults,
          background,
          quotaScope,
          failoverTier,
          managedSession,
          userTurnOnly,
        } = policy;
        this.#db.prepare("INSERT INTO plugin_claim_policies VALUES (?, ?, ?, ?, ?)").run(
          binding.id,
          binding.principal,
          binding.sha256,
          provider,
          JSON.stringify({
            provider,
            billing,
            explicitOnly,
            automaticFreeKey,
            sharesResults,
            background,
            quotaScope,
            failoverTier,
            managedSession,
            userTurnOnly,
          }),
        );
      }
      if (earlier) moved(earlier.principal, earlier.sources);
    });
  }

  /** Drops the claims an earlier install of this plugin ID holds. Undefined when there is none, or this install holds the ID. */
  #release(binding: ClaimBinding) {
    const owner = this.#db
      .prepare("SELECT principal FROM plugin_claims WHERE kind='plugin' AND name=?")
      .get(binding.id);
    if (!owner || owner.principal === binding.principal) return;
    const sources = this.#db
      .prepare("SELECT name FROM plugin_claims WHERE kind='provider' AND plugin=?")
      .all(binding.id)
      .map((row) => String(row.name));
    for (const table of [
      "plugin_claims",
      "plugin_claim_policies",
      "plugin_claim_accounts",
      "plugin_claim_routes",
    ])
      this.#db
        .prepare(`DELETE FROM ${table} WHERE plugin=? AND principal<>?`)
        .run(binding.id, binding.principal);
    return { principal: String(owner.principal), sources };
  }

  /** Account IDs and identity hashes come from the host's connected-account registry. */
  registerAccount(
    binding: ClaimBinding,
    provider: string,
    account: { id: string; identity: string },
  ): void {
    this.#check(binding);
    if (!validId(account.id) || !validId(account.identity)) throw invalid();
    this.#transaction(() => {
      this.#check(binding);
      this.#policy(binding, provider);
      this.#reserve("account", account.id, binding, JSON.stringify([provider, account.identity]));
      this.#reserve(
        "account-identity",
        JSON.stringify([provider, account.identity]),
        binding,
        account.id,
      );
      this.#db
        .prepare(
          "INSERT INTO plugin_claim_accounts VALUES (?, ?, ?, ?, ?, 1) ON CONFLICT(id) DO UPDATE SET connected=1",
        )
        .run(account.id, binding.id, binding.principal, provider, account.identity);
    });
  }

  /** Host-only disconnect. Old account identifiers and pins remain reserved. */
  disconnectAccount(accountId: string): void {
    this.#db.prepare("UPDATE plugin_claim_accounts SET connected=0 WHERE id=?").run(accountId);
  }

  /** Register the exact route identity/aliases approved by the host's provider adapter or review UI. */
  approveRoute(binding: ClaimBinding, route: ApprovedRoute): void {
    this.#check(binding);
    if (
      !validId(route.id) ||
      !validId(route.model) ||
      !validId(route.accountId) ||
      typeof route.free !== "boolean" ||
      (route.automaticFree !== undefined && typeof route.automaticFree !== "boolean") ||
      !route.id.startsWith(`${route.provider}:`) ||
      new Set(route.aliases).size !== route.aliases.length ||
      route.aliases.some((s) => !validId(s) || !s.startsWith(`${route.provider}:`))
    )
      throw invalid();
    this.#transaction(() => {
      this.#check(binding);
      const policy = this.#policy(binding, route.provider);
      if (route.automaticFree && (!policy.automaticFreeKey || !pickerModelLabel(route)))
        throw invalid();
      this.#account(binding, route.provider, route.accountId);
      const target = JSON.stringify([route.provider, route.model]);
      const exactTarget = JSON.stringify([route.provider, route.model, route.accountId]);
      const canonical = `${route.provider}:${route.model}`;
      // An exact route ID also names its account. Model pins may intentionally match multiple accounts of one provider/model.
      this.#reserve("route", route.id, binding, exactTarget);
      this.#reserve("pin", canonical, binding, route.id === canonical ? exactTarget : target);
      this.#reserve("pin", route.id, binding, exactTarget);
      for (const alias of route.aliases) {
        if (alias !== canonical && alias !== route.id)
          this.#reserve("pin", alias, binding, exactTarget);
      }
      const { id, provider, model, accountId, aliases, free, automaticFree } = route;
      this.#db
        .prepare(
          "INSERT INTO plugin_claim_routes VALUES (?, ?, ?, ?, ?, 0) ON CONFLICT(plugin, principal, hash, id) DO UPDATE SET route=excluded.route, advertised=0",
        )
        .run(
          binding.id,
          binding.principal,
          binding.sha256,
          id,
          JSON.stringify({ id, provider, model, accountId, aliases, free, automaticFree }),
        );
    });
  }

  /** All-or-none route refresh. A malformed/colliding advertisement must not leave a partial new registry. */
  refresh(binding: ClaimBinding, candidates: readonly RouteAdvertisement[]): AuthorizedRoute[] {
    this.#check(binding);
    if (
      candidates.length > 10_000 ||
      new Set(candidates.map((route) => route.id)).size !== candidates.length
    )
      throw invalid();
    return this.#transaction(() => {
      this.#check(binding);
      const routes = candidates.map((candidate) => {
        const approved = this.#route(binding, candidate.id, false);
        const policy = this.#policy(binding, approved.provider);
        const account = this.#account(binding, approved.provider, approved.accountId);
        if (
          candidate.provider !== approved.provider ||
          candidate.model !== approved.model ||
          candidate.accountId !== approved.accountId ||
          candidate.free !== approved.free ||
          !Array.isArray(candidate.aliases) ||
          candidate.aliases.length !== approved.aliases.length ||
          !approved.aliases.every((alias) => candidate.aliases.includes(alias)) ||
          candidate.billing !== policy.billing ||
          candidate.explicitOnly !== policy.explicitOnly ||
          Boolean(candidate.automaticFreeKey) !== Boolean(policy.automaticFreeKey) ||
          candidate.sharesResults !== policy.sharesResults ||
          candidate.background !== policy.background ||
          candidate.quotaScope !== policy.quotaScope ||
          candidate.failoverTier !== policy.failoverTier ||
          candidate.managedSession !== policy.managedSession ||
          candidate.userTurnOnly !== policy.userTurnOnly
        )
          throw deny();
        return this.#authorized(approved, policy, account.identity);
      });
      this.#db
        .prepare(
          "UPDATE plugin_claim_routes SET advertised=0 WHERE plugin=? AND principal=? AND hash=?",
        )
        .run(binding.id, binding.principal, binding.sha256);
      for (const route of routes)
        this.#db
          .prepare(
            "UPDATE plugin_claim_routes SET advertised=1 WHERE plugin=? AND principal=? AND hash=? AND id=?",
          )
          .run(binding.id, binding.principal, binding.sha256, route.id);
      return routes;
    });
  }
  #authorized(route: ApprovedRoute, policy: ProviderPolicy, identity: string): AuthorizedRoute {
    return {
      ...route,
      policy,
      identity,
      quotaKey: JSON.stringify(
        policy.quotaScope === "account"
          ? [policy.provider, identity]
          : [policy.provider, identity, route.id],
      ),
    };
  }
  #liveRoute(binding: ClaimBinding, routeId: string): AuthorizedRoute {
    this.#check(binding);
    const route = this.#route(binding, routeId, true);
    return this.#authorized(
      route,
      this.#policy(binding, route.provider),
      this.#account(binding, route.provider, route.accountId).identity,
    );
  }
  /** The host supplies intent and consent from the specific turn. Recheck immediately before sending. */
  authorizeRoute(binding: ClaimBinding, routeId: string, intent: RouteIntent): AuthorizedRoute {
    const route = this.#liveRoute(binding, routeId);
    const { policy } = route;
    const free = isAutomaticFreeRoute(route);
    if (
      !["picked", "automatic", "failover"].includes(intent.selection) ||
      [
        intent.background,
        intent.userTurn,
        intent.incomingEmail,
        intent.backgroundConsent,
        intent.billingConsent,
        intent.automaticKeyBilling,
      ].some((v) => typeof v !== "boolean") ||
      (intent.selection === "picked" && (!intent.preferred || intent.preferred === "automatic")) ||
      (intent.preferred &&
        intent.preferred !== "automatic" &&
        ![route.id, `${route.provider}:${route.model}`, ...route.aliases].includes(
          intent.preferred,
        )) ||
      ((policy.explicitOnly || policy.userTurnOnly) &&
        intent.selection !== "picked" &&
        !(free && intent.selection === "automatic" && intent.userTurn && !intent.background)) ||
      (policy.userTurnOnly && (!intent.userTurn || intent.background)) ||
      (intent.background && (policy.background === "never" || !intent.backgroundConsent)) ||
      (intent.incomingEmail && (!intent.background || route.provider === "codex")) ||
      (policy.billing === "api-key" &&
        !free &&
        (!intent.billingConsent ||
          (intent.selection !== "picked" && !intent.automaticKeyBilling))) ||
      (intent.selection === "failover" &&
        (policy.failoverTier === "none" || policy.failoverTier !== intent.failoverTier))
    )
      throw deny();
    return route;
  }
  /** The Core may select its configured cheaper model, only on the very same live provider account. */
  compactionIntent(
    binding: ClaimBinding,
    primaryId: string,
    targetId: string,
    configuredModel: string | null,
    intent: RouteIntent,
  ): RouteIntent {
    const primary = this.authorizeRoute(binding, primaryId, intent);
    if (primaryId === targetId) return intent;
    const target = this.#liveRoute(binding, targetId);
    if (
      !configuredModel ||
      !matchesModelKey(target, configuredModel) ||
      primary.provider !== target.provider ||
      primary.accountId !== target.accountId ||
      primary.identity !== target.identity ||
      target.policy.managedSession ||
      target.policy.userTurnOnly
    )
      throw deny();
    // The setting is a separate explicit choice only for a picked turn. Automatic still applies
    // its own eligibility and billing gate, including a paid-model denial without automatic consent.
    const adjusted = intent.selection === "picked" ? { ...intent, preferred: target.id } : intent;
    this.authorizeRoute(binding, target.id, adjusted);
    return adjusted;
  }
  canShareResults(
    from: ClaimBinding,
    fromRoute: string,
    to: ClaimBinding,
    toRoute: string,
  ): boolean {
    try {
      return (
        this.#liveRoute(from, fromRoute).policy.sharesResults &&
        this.#liveRoute(to, toRoute).policy.sharesResults
      );
    } catch {
      return false;
    }
  }
}
