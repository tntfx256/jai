import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import type { ChatEngine, PluginInvocation } from "@jai/engine";
import { pickerModelLabel } from "@jai/plugin-api/models";
import { providerPluginEntry, type ProviderEntry } from "@jai/engine/provider-transport";
import type { ProviderPlugin, Route, RunRequest } from "@jai/plugin-api/contracts";
import { sourceNames, type JaiPluginManifest } from "@jai/plugin-api/marketplace";
import type { ModelSession, RetryOptions } from "@jai/engine/rounds";
import type { ApprovedRoute, ClaimRegistry, ProviderPolicy, RouteIntent } from "./claims.ts";
import { pickOnlyPolicy } from "./claims.ts";
import { chatGPTAccountServices, type ChatGPTAccountBackend } from "./chatgpt-account-services.ts";
import type { NativeModelConfiguration, NativeModelServices } from "./native-model-services.ts";
import { providerProxy, type ProviderPurpose } from "./provider-proxy.ts";
import { providerMethods } from "./provider-wire.ts";
import type { PluginStorage } from "./storage.ts";
import type { Authority, InstalledBinding, PluginSupervisor, Service } from "./supervisor.ts";
import { PluginRpcError } from "./wire.ts";

type Plugin = ProviderPlugin<ModelSession, RetryOptions>;
type Account = { id: string; identity: string };
type ReviewedProvider =
  | { kind: "keyed"; provider: "openrouter" | "orcarouter" }
  | { kind: "chatgpt" }
  | { kind: "native"; configuration: NativeModelConfiguration }
  | {
      kind: "generic";
      policy: ProviderPolicy;
      accounts: readonly Account[];
      routes: readonly ApprovedRoute[];
    };
export type { ReviewedProvider };

export interface ProviderConsent {
  allowed: boolean;
  backgroundConsent: boolean;
  billingConsent: boolean;
  automaticKeyBilling: boolean;
  incomingEmail: boolean;
}
export type ProviderSetting =
  | { kind: "connection" | "status" | "listAccounts" | "removeKey" | "cancelSignIn" }
  | { kind: "saveKey"; key: string }
  | { kind: "useAccount" | "signOut"; accountId: string }
  | { kind: "signIn"; accountId?: string };

export interface InstalledProvidersOptions {
  engine: Pick<
    ChatEngine,
    "currentPluginInvocation" | "onPluginInvocationEnd" | "getSettings" | "markPicksAgain"
  >;
  supervisor(): PluginSupervisor;
  claims: ClaimRegistry;
  storage: PluginStorage;
  current(binding: InstalledBinding): boolean;
  /**
   * Whether the earlier install of this plugin ID came from the same publisher, so the person's saved picks still hold. Absent or
   * false asks for a new pick.
   */
  samePublisher?(earlier: string, binding: InstalledBinding): boolean;
  /** Host review of the exact verified artifact. A name, manifest publisher or local package is never proof of JAI origin. */
  review(binding: InstalledBinding, manifest: JaiPluginManifest): ReviewedProvider | undefined;
  /** The host's verified, lineage-specific protected backend. Must return the same instance while authorized. */
  chatgpt?(binding: InstalledBinding): ChatGPTAccountBackend | undefined;
  native?: NativeModelServices;
  nativeKey?(binding: InstalledBinding, value: string | null): Promise<void>;
  /** A current user/host grant for this particular Core invocation; absent or false denies all model work. */
  consent(
    binding: InstalledBinding,
    invocation: PluginInvocation,
    request?: RunRequest,
  ): ProviderConsent;
  /** Called only from host settings operations. The host checks explicit user intent and current permissions. */
  settingsAllowed(binding: InstalledBinding, setting: ProviderSetting): boolean;
}

interface Prepared {
  binding: InstalledBinding;
  review: ReviewedProvider;
  manifest: JaiPluginManifest;
  policy: ProviderPolicy;
  proxy: Plugin;
  entry: ProviderEntry;
  accounts: Account[];
}
interface Scope extends Authority {
  providerScope: string;
}
interface Admission {
  prepared: Prepared;
  scope: Scope;
  purpose: ProviderPurpose;
  controller: AbortController;
  invocation?: PluginInvocation;
  request?: RunRequest;
  setting?: ProviderSetting;
  accounts: Account[];
  active: boolean;
}

const denied = () => new PluginRpcError("PERMISSION_DENIED");
const unavailable = () => new PluginRpcError("CAPABILITY_UNAVAILABLE");
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const same = (a: InstalledBinding, b: InstalledBinding) =>
  a.id === b.id && a.principal === b.principal && a.sha256 === b.sha256;
const isModel = (id: string) => /^[A-Za-z0-9][A-Za-z0-9._:/+@-]{0,255}$/.test(id);
const nativeMethods = [
  "nativeModel.describe",
  "nativeModel.start",
  "nativeModel.discover",
  "nativeModel.read",
  "nativeModel.write",
  "nativeModel.close",
  "nativeModel.permission",
];

function policyFor(review: ReviewedProvider): ProviderPolicy {
  if (review.kind === "generic") {
    if (review.policy.automaticFreeKey) throw denied();
    return review.policy;
  }
  if (review.kind === "keyed")
    return { ...pickOnlyPolicy(review.provider, "api-key"), automaticFreeKey: true };
  if (review.kind === "chatgpt")
    return {
      ...pickOnlyPolicy("codex", "subscription"),
      explicitOnly: false,
      sharesResults: true,
      background: "consent",
    };
  return {
    ...pickOnlyPolicy(review.configuration.provider, review.configuration.billing),
    userTurnOnly: review.configuration.provider === "antigravity",
    managedSession: review.configuration.provider === "antigravity",
  };
}
function reviewedManifest(
  binding: InstalledBinding,
  manifest: JaiPluginManifest,
  review: ReviewedProvider,
) {
  const policy = policyFor(review);
  if (
    manifest.id !== binding.id ||
    manifest.version !== binding.version ||
    !manifest.kinds.includes("provider") ||
    sourceNames(manifest).providers.length !== 1 ||
    sourceNames(manifest).providers[0] !== policy.provider ||
    !manifest.operations.some((operation) => operation.id === "provider.send") ||
    (review.kind === "keyed" && binding.id !== `jai/${review.provider}`) ||
    (review.kind === "chatgpt" && binding.id !== "jai/chatgpt") ||
    (review.kind === "native" && binding.id !== `jai/${review.configuration.provider}`)
  )
    throw denied();
  return policy;
}

function permissions(prepared: Prepared, purpose: ProviderPurpose): ReadonlySet<string> {
  let requested: string[] = [];
  const kind = prepared.review.kind;
  const reads =
    purpose === "routes" || purpose === "status" || purpose === "open" || purpose === "send";
  if (kind === "chatgpt") {
    if (purpose === "routes" || purpose === "open" || purpose === "send")
      requested = ["chatgpt.list", "chatgpt.token"];
    if (purpose === "status" || purpose === "listAccounts") requested = ["chatgpt.accounts"];
    if (purpose === "signIn") requested = ["chatgpt.signIn"];
    if (purpose === "useAccount") requested = ["chatgpt.use"];
    if (purpose === "signOut") requested = ["chatgpt.signOut"];
  } else if (kind === "native" && (reads || purpose === "listAccounts")) {
    requested = nativeMethods.filter(
      (name) =>
        !["nativeModel.start", "nativeModel.permission"].includes(name) ||
        purpose === "send" ||
        purpose === "open",
    );
  }
  return new Set(
    requested.filter((name) => prepared.manifest.operations.some((op) => op.id === name)),
  );
}

/**
 * Host-owned composition of reviewed installed provider adapters. No provider reply may establish its
 * own account identity, consent, privileged service grants or route classification.
 */
export class InstalledProviders {
  readonly #options: InstalledProvidersOptions;
  readonly #prepared = new Map<string, Prepared>();
  readonly #host = new AsyncLocalStorage<Admission>();
  readonly #scopes = new Map<string, Admission>();
  readonly #turns = new WeakMap<RunRequest, Map<string, Admission>>();
  readonly #requestControllers = new WeakMap<RunRequest, AbortController>();
  readonly #settings = new Set<string>();
  constructor(options: InstalledProvidersOptions) {
    this.#options = options;
  }

  #review(binding: InstalledBinding, manifest: JaiPluginManifest): ReviewedProvider | undefined {
    if (!this.#options.current(binding) || !manifest.kinds.includes("provider")) return;
    const review = this.#options.review(binding, manifest);
    if (review) reviewedManifest(binding, manifest, review);
    return review;
  }
  outbound(binding: InstalledBinding, manifest: JaiPluginManifest) {
    return this.#review(binding, manifest) ? providerMethods : new Map();
  }
  services(binding: InstalledBinding, manifest: JaiPluginManifest): ReadonlyMap<string, Service> {
    const review = this.#review(binding, manifest);
    if (!review) return new Map();
    let offered: ReadonlyMap<string, Service>;
    // A keyed provider needs only its own key, which every plugin may read.
    if (review.kind === "chatgpt")
      offered = chatGPTAccountServices({
        backend: (candidate) => this.#options.chatgpt?.(candidate),
        allowed: (candidate, authority, method) => this.allowed(candidate, authority, method),
      });
    else if (review.kind === "native" && this.#options.native)
      offered = this.#options.native.services();
    else return new Map();
    const result = new Map<string, Service>();
    for (const [name, service] of offered) {
      if (!manifest.operations.some((op) => op.id === name)) continue;
      result.set(name, {
        ...service,
        allowed: (candidate, authority, args) =>
          this.allowed(candidate, authority, name) && service.allowed(candidate, authority, args),
      });
    }
    return result;
  }

  #admission(binding: InstalledBinding, authority: Authority): Admission {
    const token = "providerScope" in authority ? authority.providerScope : undefined;
    const a = typeof token === "string" ? this.#scopes.get(token) : undefined;
    if (
      !a ||
      !a.active ||
      !same(a.prepared.binding, binding) ||
      a.scope.chatId !== authority.chatId ||
      a.scope.ownerChatId !== authority.ownerChatId ||
      a.scope.turnId !== authority.turnId ||
      a.scope.accountId !== authority.accountId
    )
      throw denied();
    this.#check(a);
    return a;
  }
  #check(a: Admission) {
    const { prepared, invocation, request, setting } = a;
    if (
      !a.active ||
      a.controller.signal.aborted ||
      invocation?.signal.aborted ||
      !this.#options.current(prepared.binding) ||
      this.#prepared.get(prepared.binding.principal) !== prepared ||
      (this.#settings.has(prepared.binding.principal) && !setting)
    )
      throw denied();
    if (setting && !this.#options.settingsAllowed(prepared.binding, setting)) throw denied();
    if (invocation) {
      const consent = this.#options.consent(prepared.binding, invocation, request);
      if (
        !consent.allowed ||
        (!invocation.userTurn &&
          (prepared.policy.background === "never" || !consent.backgroundConsent))
      )
        throw denied();
    }
    if (request && invocation)
      this.#options.claims.authorizeRoute(
        prepared.binding,
        request.route.id,
        this.#intent(prepared, invocation, request),
      );
  }
  /** Provider-specific grants are decided here, not by a manifest name or a process request. */
  allowed(binding: InstalledBinding, authority: Authority, method: string): boolean {
    try {
      const a = this.#admission(binding, authority);
      return authority.permissions.has(method) && permissions(a.prepared, a.purpose).has(method);
    } catch {
      return false;
    }
  }
  modelAllowed(binding: InstalledBinding, authority: Authority, model: string): boolean {
    try {
      const a = this.#admission(binding, authority);
      if (a.prepared.review.kind !== "native" || !a.request) return false;
      const selected = a.request.route.model;
      return a.prepared.review.configuration.provider === "antigravity"
        ? selected === `agy/model/${model}`
        : selected === model;
    } catch {
      return false;
    }
  }
  #intent(prepared: Prepared, invocation: PluginInvocation, request: RunRequest): RouteIntent {
    const consent = this.#options.consent(prepared.binding, invocation, request);
    if (!consent.allowed) throw denied();
    const picked = invocation.preferred !== "automatic";
    const intent: RouteIntent = {
      selection: picked ? "picked" : "automatic",
      preferred: invocation.preferred,
      background: !invocation.userTurn,
      userTurn: invocation.userTurn,
      incomingEmail: consent.incomingEmail,
      backgroundConsent: consent.backgroundConsent,
      billingConsent: consent.billingConsent,
      automaticKeyBilling: consent.automaticKeyBilling,
    };
    if (request.purpose === "compaction") {
      if (!request.compactionFor) throw denied();
      return this.#options.claims.compactionIntent(
        prepared.binding,
        request.compactionFor,
        request.route.id,
        this.#options.engine.getSettings().compactionModel,
        intent,
      );
    }
    return intent;
  }
  #makeScope(
    prepared: Prepared,
    purpose: ProviderPurpose,
    accountId?: string,
    invocation?: PluginInvocation,
    request?: RunRequest,
    setting?: ProviderSetting,
  ): Admission {
    const token = randomUUID();
    const hostId = `provider-host:${token}`;
    const scope: Scope = {
      providerScope: token,
      chatId: invocation?.chatId ?? hostId,
      ownerChatId: invocation?.workspaceChatId ?? hostId,
      turnId: invocation?.turnId ?? token,
      accountId,
      userPresent: invocation?.userTurn === true || setting !== undefined,
      permissions: permissions(prepared, purpose),
    };
    const a: Admission = {
      prepared,
      purpose,
      scope,
      invocation,
      request,
      setting,
      controller: (request && this.#requestControllers.get(request)) || new AbortController(),
      accounts: [],
      active: true,
    };
    this.#scopes.set(token, a);
    return a;
  }
  #retire(a: Admission): void {
    a.active = false;
    a.controller.abort();
    this.#scopes.delete(a.scope.providerScope);
  }
  #scope(
    prepared: Prepared,
    purpose: ProviderPurpose,
    request?: RunRequest,
    accountId?: string,
  ): Authority {
    if (!request) {
      const a = this.#host.getStore();
      if (
        !a ||
        a.prepared !== prepared ||
        a.purpose !== purpose ||
        (accountId !== undefined && a.scope.accountId !== accountId)
      )
        throw denied();
      this.#check(a);
      return a.scope;
    }
    const invocation = this.#options.engine.currentPluginInvocation();
    if (
      !invocation ||
      (purpose !== "open" && purpose !== "send") ||
      (request.userTurn === true && !invocation.userTurn)
    )
      throw denied();
    let turns = this.#turns.get(request);
    if (!turns) {
      turns = new Map();
      this.#turns.set(request, turns);
    }
    // Open and send use the same Core turn/chat/account. Keep distinct operation grants and scope tokens.
    const key = `${prepared.binding.principal}:${purpose}`;
    let a = turns.get(key);
    if (!a) {
      a = this.#makeScope(prepared, purpose, accountId, invocation, request);
      turns.set(key, a);
      const saved = a;
      try {
        this.#options.engine.onPluginInvocationEnd(() => this.#retire(saved));
      } catch (error) {
        this.#retire(a);
        throw error;
      }
    }
    if (a.invocation !== invocation || a.scope.accountId !== accountId) throw denied();
    this.#check(a);
    return a.scope;
  }
  async #withHost<T>(
    prepared: Prepared,
    purpose: ProviderPurpose,
    run: (admission: Admission) => Promise<T>,
    setting?: ProviderSetting,
    accountId?: string,
  ): Promise<T> {
    const invocation = setting ? undefined : this.#options.engine.currentPluginInvocation();
    if (invocation && !invocation.userTurn && prepared.policy.background === "never")
      throw denied();
    const a = this.#makeScope(prepared, purpose, accountId, invocation, undefined, setting);
    try {
      this.#check(a);
      const result = await this.#host.run(a, () => run(a));
      this.#check(a);
      return result;
    } finally {
      this.#retire(a);
    }
  }
  #operation(a: Admission) {
    return {
      signal: a.invocation
        ? AbortSignal.any([a.invocation.signal, a.controller.signal])
        : a.controller.signal,
      check: () => this.#check(a),
    };
  }
  async #accountSnapshot(a: Admission): Promise<Account[]> {
    const { prepared } = a;
    const review = prepared.review;
    if (review.kind === "keyed") {
      const { signal, check } = this.#operation(a);
      const key = await this.#options.storage.key(prepared.binding, "api-key", () => {
        signal.throwIfAborted();
        check();
      });
      if (key === null) return [];
      if (typeof key !== "string" || !key) throw denied();
      const identity = hash(key);
      return [{ id: `${review.provider}:${prepared.binding.principal}:${identity}`, identity }];
    }
    if (review.kind === "chatgpt") {
      const backend = this.#options.chatgpt?.(prepared.binding);
      if (!backend) throw unavailable();
      const accounts = await backend.list(this.#operation(a));
      return accounts
        .filter((account) => account.inUse && account.connected)
        .map(({ id, subject }) => ({ id, identity: hash(JSON.stringify([id, subject])) }));
    }
    if (review.kind === "native") {
      const { provider, accountId, mode } = review.configuration;
      return [
        {
          id: accountId,
          identity: `${provider === "claude" ? "claude-code" : "agy"}:${accountId}:${mode}`,
        },
      ];
    }
    return [...review.accounts];
  }
  #replaceAccounts(prepared: Prepared, accounts: Account[]) {
    for (const old of prepared.accounts)
      if (!accounts.some((account) => account.id === old.id && account.identity === old.identity))
        this.#options.claims.disconnectAccount(old.id);
    for (const account of accounts)
      this.#options.claims.registerAccount(prepared.binding, prepared.policy.provider, account);
    prepared.accounts = accounts;
  }
  #reviewRoutes(prepared: Prepared, routes: readonly Route[]) {
    const a = this.#host.getStore();
    if (!a || a.prepared !== prepared || a.purpose !== "routes") throw denied();
    this.#check(a);
    const reviewed = routes.map((route): ApprovedRoute => {
      const account = a.accounts.find((item) => item.identity === route.identity);
      if (
        !account ||
        !isModel(route.model) ||
        (route.profileId !== undefined && route.profileId !== account.id)
      )
        throw denied();
      const review = prepared.review;
      if (review.kind === "generic") {
        const approved = review.routes.find((item) => item.id === route.id);
        if (!approved || approved.accountId !== account.id) throw denied();
        return approved;
      }
      if (Object.keys(route.legacyEfforts ?? {}).length) throw denied();
      let id: string;
      let free = false;
      let automaticFree: boolean | undefined;
      if (review.kind === "keyed") {
        id = `${review.provider}:default:${account.identity}:${route.model}`;
        free =
          route.model.endsWith(":free") ||
          (review.provider === "orcarouter" && route.model === "orcarouter/free") ||
          (route.pricing?.prompt === 0 &&
            route.pricing?.completion === 0 &&
            (route.pricing?.request ?? 0) === 0);
        // Recognized free models are Core's exact reviewed picker allowlist, with no contradictory positive price.
        // Arbitrary zero-price advertisements and ':free' suffixes alone never give Automatic eligibility.
        automaticFree =
          Boolean(pickerModelLabel(route)) &&
          Object.values(route.pricing ?? {}).every((price) => price === 0);
      } else if (review.kind === "chatgpt") {
        id = `codex:plan:${account.identity}:${route.model}`;
        if (route.profileId !== account.id) throw denied();
      } else {
        const config = review.configuration;
        id =
          config.provider === "claude"
            ? `claude:${account.id}:${route.model}`
            : `antigravity:${account.id}:${route.model}`;
        const model =
          config.provider === "antigravity" ? route.model.slice("agy/model/".length) : route.model;
        if (
          route.profileId !== account.id ||
          (config.provider === "antigravity" && !route.model.startsWith("agy/model/")) ||
          !config.models?.includes(model)
        )
          throw denied();
      }
      if (route.id !== id || (route.free === true) !== free) throw denied();
      return {
        id,
        provider: prepared.policy.provider,
        model: route.model,
        accountId: account.id,
        aliases: [],
        free,
        automaticFree,
      };
    });
    for (const route of reviewed) this.#options.claims.approveRoute(prepared.binding, route);
  }
  #accountFor(prepared: Prepared, route: Route): string {
    const a = this.#host.getStore();
    const account =
      a?.prepared === prepared && a.accounts.find((item) => item.identity === route.identity);
    if (!account) throw denied();
    return account.id;
  }
  #request(prepared: Prepared, request: RunRequest): RunRequest {
    const invocation = this.#options.engine.currentPluginInvocation();
    if (!invocation || !this.#options.current(prepared.binding)) throw denied();
    const controller = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      invocation.signal,
      ...(request.signal ? [request.signal] : []),
    ]);
    const scoped = { ...request, signal };
    this.#requestControllers.set(scoped, controller);
    this.#options.engine.onPluginInvocationEnd(() => controller.abort());
    return scoped;
  }

  async prepare(
    binding: InstalledBinding,
    manifest: JaiPluginManifest,
  ): Promise<{ providers: readonly ProviderEntry[] }> {
    const review = this.#review(binding, manifest);
    if (!review) return { providers: [] };
    const old = this.#prepared.get(binding.principal);
    if (old && same(old.binding, binding)) return { providers: [old.entry] };
    if (old) await this.withdraw([old.binding]);
    const policy = reviewedManifest(binding, manifest, review);
    if (review.kind === "chatgpt" && !this.#options.chatgpt?.(binding)) throw unavailable();
    if (review.kind === "native" && !this.#options.native) throw unavailable();
    this.#approve(binding, manifest, policy);
    let prepared: Prepared;
    const proxy = providerProxy({
      supervisor: this.#options.supervisor(),
      binding,
      claims: this.#options.claims,
      policy,
      label: manifest.label,
      scope: (purpose, request, accountId) => this.#scope(prepared, purpose, request, accountId),
      accountFor: (route) => this.#accountFor(prepared, route),
      reviewRoutes: (routes) => this.#reviewRoutes(prepared, routes),
      intent: (request) => {
        const invocation = this.#options.engine.currentPluginInvocation();
        if (!invocation) throw denied();
        return this.#intent(prepared, invocation, request);
      },
      keyManagement: review.kind === "keyed",
      accountManagement:
        review.kind === "chatgpt" ? true : review.kind === "native" ? "read-only" : false,
      reportsQuota: review.kind === "chatgpt",
      singleActiveAccount: review.kind === "chatgpt",
    });
    const entry = providerPluginEntry(proxy);
    const installedEntry: ProviderEntry = {
      ...entry,
      ...(entry.open
        ? { open: async (request) => entry.open!(this.#request(prepared, request)) }
        : {}),
      ...(entry.run
        ? { run: async (request) => entry.run!(this.#request(prepared, request)) }
        : {}),
      ...(entry.runManagedSession
        ? {
            runManagedSession: async (request, host) =>
              entry.runManagedSession!(this.#request(prepared, request), host),
          }
        : {}),
      routes: async (options) =>
        this.#withHost(prepared, "routes", async (a) => {
          a.accounts = await this.#accountSnapshot(a);
          this.#check(a);
          this.#replaceAccounts(prepared, a.accounts);
          if ((review.kind === "chatgpt" || review.kind === "native") && a.accounts.length === 1)
            a.scope.accountId = a.accounts[0].id;
          if (!a.accounts.length) {
            this.#options.claims.refresh(binding, []);
            return [];
          }
          const signal = AbortSignal.any([
            a.controller.signal,
            ...(options.signal ? [options.signal] : []),
            ...(a.invocation ? [a.invocation.signal] : []),
          ]);
          return entry.routes({ ...options, signal });
        }),
      ...(entry.listAccounts
        ? {
            listAccounts: () =>
              this.#withHost(prepared, "listAccounts", async (a) => {
                if (review.kind === "native") a.scope.accountId = review.configuration.accountId;
                return entry.listAccounts!();
              }),
          }
        : {}),
    };
    prepared = { binding, review, manifest, policy, accounts: [], proxy, entry: installedEntry };
    this.#prepared.set(binding.principal, prepared);
    return { providers: [prepared.entry] };
  }
  /**
   * Claims this install's source names, taking over from an earlier install of the ID in the same database change. Saved picks stay
   * only where the publisher is the same and still uses the name: any other name is free for another plugin, so they are asked for again.
   */
  #approve(binding: InstalledBinding, manifest: JaiPluginManifest, policy: ProviderPolicy): void {
    const { providers } = sourceNames(manifest);
    let announce = () => {};
    this.#options.claims.approve(
      binding,
      { declaredProviders: [...providers], providers: [policy] },
      (earlier, sources) => {
        const same = this.#options.samePublisher?.(earlier, binding);
        const gone = sources.filter((name) => !same || !providers.includes(name));
        if (gone.length) announce = this.#options.engine.markPicksAgain(gone);
      },
    );
    announce();
  }
  async settings(binding: InstalledBinding, setting: ProviderSetting): Promise<unknown> {
    const prepared = this.#prepared.get(binding.principal);
    if (
      !prepared ||
      !same(prepared.binding, binding) ||
      !this.#options.current(binding) ||
      !this.#options.settingsAllowed(binding, setting)
    )
      throw denied();
    const { proxy, review } = prepared;
    const nativeKey = review.kind === "native" && review.configuration.mode === "api-key";
    if (setting.kind === "connection")
      return {
        mode:
          review.kind === "keyed" || nativeKey
            ? "key"
            : review.kind === "chatgpt"
              ? "sign-in"
              : "external",
      };
    if (setting.kind === "cancelSignIn") {
      if (!proxy.cancelSignIn) throw denied();
      await proxy.cancelSignIn();
      return;
    }
    const mutation = setting.kind !== "status" && setting.kind !== "listAccounts";
    if (
      (["saveKey", "removeKey"].includes(setting.kind) && review.kind !== "keyed" && !nativeKey) ||
      (["useAccount", "signIn", "signOut"].includes(setting.kind) && review.kind !== "chatgpt") ||
      (setting.kind === "saveKey" &&
        (!setting.key.trim() || Buffer.byteLength(setting.key) > 16_384))
    )
      throw denied();
    if (this.#settings.has(binding.principal)) throw new PluginRpcError("BUSY");
    if (nativeKey && (setting.kind === "status" || setting.kind === "listAccounts")) {
      const key = await review.configuration.readKey?.();
      if (!this.#options.current(binding) || this.#settings.has(binding.principal)) throw denied();
      if (!key)
        return setting.kind === "status"
          ? [{ id: review.configuration.provider, status: "signed-out" }]
          : [];
    }
    if (mutation) this.#settings.add(binding.principal);
    try {
      if (mutation) {
        for (const a of this.#scopes.values()) if (a.prepared === prepared) this.#retire(a);
        this.#replaceAccounts(prepared, []);
        this.#options.claims.refresh(binding, []);
      }
      if (nativeKey && (setting.kind === "saveKey" || setting.kind === "removeKey")) {
        if (!this.#options.nativeKey) throw denied();
        await this.#options.native?.stopBinding(binding);
        if (!this.#options.current(binding)) throw denied();
        if (setting.kind === "saveKey" && !/^[!-~]{1,512}$/.test(setting.key)) throw denied();
        await this.#options.nativeKey(binding, setting.kind === "saveKey" ? setting.key : null);
        return;
      }
      return await this.#withHost(
        prepared,
        setting.kind,
        async (a) => {
          if (review.kind === "native") a.scope.accountId = review.configuration.accountId;
          switch (setting.kind) {
            case "status":
              return proxy.status?.();
            case "listAccounts":
              return proxy.listAccounts?.();
            case "saveKey":
              if (proxy.saveKey) return proxy.saveKey(setting.key);
              break;
            case "removeKey":
              if (proxy.removeKey) return proxy.removeKey();
              break;
            case "useAccount":
              if (proxy.useAccount) return proxy.useAccount(setting.accountId);
              break;
            case "signIn":
              if (proxy.signIn) return proxy.signIn(setting.accountId);
              break;
            case "signOut":
              if (proxy.signOut) return proxy.signOut(setting.accountId);
              break;
          }
          throw denied();
        },
        setting,
        "accountId" in setting ? setting.accountId : undefined,
      );
    } finally {
      if (mutation) this.#settings.delete(binding.principal);
    }
  }
  async withdraw(bindings: readonly InstalledBinding[]): Promise<void> {
    for (const binding of bindings) {
      const prepared = this.#prepared.get(binding.principal);
      if (!prepared || !same(prepared.binding, binding)) continue;
      this.#prepared.delete(binding.principal);
      for (const a of this.#scopes.values()) if (a.prepared === prepared) this.#retire(a);
      for (const account of prepared.accounts) this.#options.claims.disconnectAccount(account.id);
      try {
        this.#options.claims.refresh(binding, []);
      } catch {
        /* revocation already prevents access */
      }
      await prepared.proxy.cancelSignIn?.();
      await this.#options.native?.stopBinding(binding);
    }
  }
}
