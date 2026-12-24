import { randomUUID } from "node:crypto";
import { openLoopback, type OpenLoopback } from "@jai/account-auth/oauth-loopback";
import type { Method } from "./rpc.ts";
import type { Authority, InstalledBinding, PluginSupervisor, Service } from "./supervisor.ts";
import { PluginRpcError, SIGN_IN_CALL_MS, type Value } from "./wire.ts";

/** One account as the form shows it. */
export interface PluginAccount {
  id: string;
  label: string;
  inUse: boolean;
}
const MAX_ACCOUNTS = 32;
const MAX_URL = 32_768;
/** One line without hidden or direction characters, except the joiner Persian words need. */
const line = (value: unknown, max: number): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= max &&
  !/[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}]/u.test(value.replaceAll("\u200c", ""));
export const isAccountId = (value: unknown): value is string => line(value, 256);
const record = (value: Value): value is Record<string, Value> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const nothing = (value: Value) => value === null;
const oneAccount = (value: Value) =>
  record(value) && Object.keys(value).length === 1 && isAccountId(value.id);
const accounts = (value: Value) =>
  Array.isArray(value) &&
  value.length <= MAX_ACCOUNTS &&
  value.every(
    (item) =>
      record(item) &&
      Object.keys(item).length === 3 &&
      isAccountId(item.id) &&
      line(item.label, 120) &&
      typeof item.inUse === "boolean",
  ) &&
  new Set(value.map((item) => (item as { id: string }).id)).size === value.length;

/** What JAI asks a plugin whose manifest has `signIn`, when the person uses its form. */
export const ACCOUNT_METHODS: ReadonlyMap<string, Method> = new Map([
  ["account.list", { args: nothing, result: accounts }],
  [
    "account.signIn",
    {
      args: (value: Value) =>
        oneAccount(value) ||
        (record(value) && Object.keys(value).length === 1 && value.id === null),
      result: nothing,
      mutates: true,
      timeoutMs: SIGN_IN_CALL_MS,
    },
  ],
  ["account.use", { args: oneAccount, result: nothing, mutates: true }],
  ["account.signOut", { args: oneAccount, result: nothing, mutates: true }],
]);

const PATH = /^(?:\/[A-Za-z0-9._~-]{1,64}){0,4}\/?$/;
const beginArgs = (value: Value) =>
  value === null ||
  (record(value) &&
    Object.keys(value).every((key) => key === "host" || key === "path") &&
    (value.host === undefined || value.host === "127.0.0.1" || value.host === "localhost") &&
    (value.path === undefined || (typeof value.path === "string" && PATH.test(value.path))));
const beginResult = (value: Value) =>
  record(value) &&
  ["redirect", "state", "verifier", "challenge"].every((key) => typeof value[key] === "string");
const answer = (value: Value) =>
  record(value) && Object.values(value).every((item) => typeof item === "string");

/** The address a plugin wants to open, if a person may be sent there: https, no name or password in it, and this sign-in's state. */
function signInAddress(text: Value, state: string): URL | null {
  if (typeof text !== "string" || text.length > MAX_URL) return null;
  const url = URL.parse(text);
  return url?.protocol === "https:" &&
    !url.username &&
    !url.password &&
    url.searchParams.get("state") === state
    ? url
    : null;
}

export interface SignInRequest {
  /** The plugin's name and ID, and the site its address is on. */
  label: string;
  pluginId: string;
  site: string;
  signal: AbortSignal;
}
export interface PluginAccountsOptions {
  supervisor(): PluginSupervisor;
  label(binding: InstalledBinding): string;
  /** Asks the person, with the site and the plugin's name, before the browser opens. */
  confirm(request: SignInRequest): Promise<boolean>;
  openExternal(url: string): unknown;
  /** Deletes the keys of a signed-out account. */
  forget(binding: InstalledBinding, account: string): Promise<void>;
  /** A test gives a shorter one. */
  timeoutMs?: number;
}
interface SignIn {
  binding: InstalledBinding;
  /** The one call that may use `signIn.*`: made because the person pressed the button. */
  turnId: string;
  controller: AbortController;
  sites: Set<string>;
  loopback?: OpenLoopback<Record<string, string>>;
}
const same = (a: InstalledBinding, b: InstalledBinding) =>
  a.id === b.id && a.principal === b.principal && a.sha256 === b.sha256;

/**
 * Accounts for every kind of plugin. JAI does only what a plugin can't: it listens on this Mac, asks the person, opens the browser and
 * hands back the answer. The plugin builds the address, trades the answer for its pass and keeps it with `secrets.set`.
 */
export class PluginAccounts {
  readonly #options: PluginAccountsOptions;
  #signIn?: SignIn;
  constructor(options: PluginAccountsOptions) {
    this.#options = options;
  }
  async list(binding: InstalledBinding): Promise<PluginAccount[]> {
    return (await this.#call(binding, "account.list", null)) as unknown as PluginAccount[];
  }
  async use(binding: InstalledBinding, id: string): Promise<void> {
    await this.#call(binding, "account.use", { id });
  }
  /** The keys go whatever the plugin does. False when it could not finish, so the service may not know yet. */
  async signOut(binding: InstalledBinding, id: string): Promise<boolean> {
    if (!isAccountId(id)) throw new PluginRpcError("INVALID_ARGUMENT");
    const told = await this.#call(binding, "account.signOut", { id }).then(
      () => true,
      () => false,
    );
    await this.#options.forget(binding, id);
    return told;
  }
  /** One at a time in the whole app, since it is the person who can do only one. */
  async signIn(binding: InstalledBinding, id: string | null): Promise<void> {
    if (this.#signIn) throw new PluginRpcError("BUSY");
    const signIn: SignIn = {
      binding,
      turnId: `sign-in:${randomUUID()}`,
      controller: new AbortController(),
      sites: new Set(),
    };
    this.#signIn = signIn;
    try {
      await this.#call(binding, "account.signIn", { id }, signIn);
    } catch (error) {
      throw signIn.controller.signal.aborted ? new PluginRpcError("CANCELLED") : error;
    } finally {
      this.#signIn = undefined;
      signIn.controller.abort();
      signIn.loopback?.close();
    }
  }
  cancel(binding: InstalledBinding): void {
    if (this.#signIn && same(this.#signIn.binding, binding)) this.#signIn.controller.abort();
  }
  async #call(
    binding: InstalledBinding,
    method: string,
    args: Value,
    signIn?: SignIn,
  ): Promise<Value> {
    const turnId = signIn?.turnId ?? `account:${randomUUID()}`;
    const authority: Authority = {
      chatId: turnId,
      ownerChatId: turnId,
      turnId,
      permissions: new Set(),
      userPresent: true,
    };
    const lease = this.#options.supervisor().acquire(binding.id, binding);
    try {
      return await lease.call(method, args, authority, { signal: signIn?.controller.signal });
    } finally {
      lease.release();
    }
  }
  #current(binding: InstalledBinding, authority: Authority): SignIn | undefined {
    const signIn = this.#signIn;
    return signIn &&
      same(signIn.binding, binding) &&
      signIn.turnId === authority.turnId &&
      !signIn.controller.signal.aborted
      ? signIn
      : undefined;
  }
  #required(binding: InstalledBinding, authority: Authority): SignIn {
    const signIn = this.#current(binding, authority);
    if (!signIn) throw new PluginRpcError("PERMISSION_DENIED");
    return signIn;
  }

  /** What every plugin may call, but only inside the `account.signIn` that the person started. */
  services(): ReadonlyMap<string, Service> {
    const allowed = (binding: InstalledBinding, authority: Authority) =>
      Boolean(this.#current(binding, authority));
    return new Map<string, Service>([
      [
        "signIn.begin",
        {
          args: beginArgs,
          result: beginResult,
          allowed,
          run: async (args, invocation, authority, binding) => {
            invocation.check();
            const signIn = this.#required(binding, authority);
            const { host = "127.0.0.1", path = "" } = (args ?? {}) as {
              host?: "127.0.0.1" | "localhost";
              path?: string;
            };
            // A service can want a second consent. The listener of the first is over by then.
            signIn.loopback?.close();
            signIn.loopback = undefined;
            const loopback = await openLoopback<Record<string, string>>({
              redirectHost: host,
              path,
              ignoreWithoutState: true,
              complete: async ({ query }) => {
                const { state: _state, ...rest } = Object.fromEntries(query);
                return rest;
              },
              mismatch: "PERMISSION_DENIED",
              timedOut: "TIMED_OUT",
              donePage: (query) =>
                query.error === undefined
                  ? "JAI has the answer. You can close this page and go back to JAI."
                  : "The sign-in was not finished. You can close this page and go back to JAI.",
              failedPage: "The sign-in did not match. Close this page and start again in JAI.",
              signal: signIn.controller.signal,
              timeoutMs: this.#options.timeoutMs,
            }).catch(() => {
              throw new PluginRpcError("CAPABILITY_UNAVAILABLE");
            });
            if (this.#current(binding, authority) !== signIn) {
              loopback.close();
              throw new PluginRpcError("CANCELLED");
            }
            signIn.loopback = loopback;
            const { redirect, state, verifier, challenge } = loopback;
            return { redirect, state, verifier, challenge };
          },
        },
      ],
      [
        "signIn.finish",
        {
          args: (value) =>
            record(value) &&
            Object.keys(value).length === 1 &&
            typeof value.url === "string" &&
            value.url.length <= MAX_URL,
          result: answer,
          timeoutMs: SIGN_IN_CALL_MS,
          allowed,
          run: async (args, invocation, authority, binding) => {
            invocation.check();
            const signIn = this.#required(binding, authority);
            const { loopback, controller } = signIn;
            if (!loopback) throw new PluginRpcError("PERMISSION_DENIED");
            const url = signInAddress((args as { url: string }).url, loopback.state);
            if (!url) throw new PluginRpcError("INVALID_ARGUMENT");
            // Each `begin` is good for one address.
            signIn.loopback = undefined;
            try {
              if (!signIn.sites.has(url.host)) {
                const agreed = await this.#options.confirm({
                  label: this.#options.label(binding),
                  pluginId: binding.id,
                  site: url.host,
                  signal: controller.signal,
                });
                if (!agreed) {
                  controller.abort();
                  throw new PluginRpcError("CANCELLED");
                }
                signIn.sites.add(url.host);
              }
              invocation.check();
              return await loopback.visit(() => this.#options.openExternal(url.href));
            } catch (error) {
              if (error instanceof PluginRpcError) throw error;
              if (controller.signal.aborted) throw new PluginRpcError("CANCELLED");
              const message = error instanceof Error ? error.message : "";
              if (message === "TIMED_OUT" || message === "PERMISSION_DENIED")
                throw new PluginRpcError(message);
              throw new PluginRpcError("CAPABILITY_UNAVAILABLE");
            } finally {
              loopback.close();
            }
          },
        },
      ],
    ]);
  }
}
