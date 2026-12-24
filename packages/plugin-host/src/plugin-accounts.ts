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
/** The plugin's own name for an account. It is never shown. */
export const isAccountId = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= 256 &&
  !/[\p{Cc}\p{Cs}]/u.test(value);
/**
 * An account's name as the form shows it: one line of 120 characters at most, without hidden or direction characters. The name comes
 * from the service, so nothing in it is the plugin's mistake. The two joiners stay, since Persian words and some emoji need them.
 */
export function accountLabel(text: string): string {
  const plain = text
    .replace(/[\p{Cc}\p{Z}]+/gu, " ")
    .replace(/(?!\u200c|\u200d|\ufe0f)[\p{C}\p{Default_Ignorable_Code_Point}]/gu, "")
    .trim();
  return /[\p{L}\p{N}\p{P}\p{S}]/u.test(plain) ? [...plain].slice(0, 120).join("") : "Account";
}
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
      typeof item.label === "string" &&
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

/** A name or IPv4 address, or an IPv6 one in brackets, and a port. Other characters could make the question say something else. */
const SITE = /^(?:[a-z0-9-]+(?:\.[a-z0-9-]+)*|\[[0-9a-f:.]+\])(?::\d{1,5})?$/;
/** The address a plugin wants to open, if a person may be sent there: https, no name or password in it, and this sign-in's state. */
function signInAddress(text: Value, state: string): URL | null {
  if (typeof text !== "string" || text.length > MAX_URL) return null;
  const url = URL.parse(text);
  return url?.protocol === "https:" &&
    url.host.length <= 253 &&
    SITE.test(url.host) &&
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
  /** The browser is open, or JAI asks whether it may be. One at a time. */
  visiting: boolean;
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
    const found = (await this.#call(
      binding,
      "account.list",
      null,
    )) as unknown as readonly PluginAccount[];
    return found.map(({ id, label, inUse }) => ({ id, label: accountLabel(label), inUse }));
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
      visiting: false,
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
  /** Ends the open sign-in, or only that of these plugins. A plugin that is being turned off has no say in it. */
  cancel(principals?: readonly string[]): void {
    if (this.#signIn && (!principals || principals.includes(this.#signIn.binding.principal)))
      this.#signIn.controller.abort();
  }
  /** Whether this call is the sign-in the person started. */
  signingIn(binding: InstalledBinding, authority: Authority): boolean {
    return Boolean(this.#current(binding, authority));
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
      this.signingIn(binding, authority);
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
            const before = signIn.loopback;
            signIn.loopback = undefined;
            before?.close();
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
            // Another `begin` can have finished meanwhile. The last one counts.
            const meanwhile = signIn.loopback as SignIn["loopback"];
            meanwhile?.close();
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
            if (signIn.visiting) throw new PluginRpcError("BUSY");
            signIn.visiting = true;
            // Each `begin` is good for one address.
            signIn.loopback = undefined;
            try {
              // The time also runs while the question is open.
              return await loopback.visit(async () => {
                if (!signIn.sites.has(url.host)) {
                  const agreed = await this.#options.confirm({
                    label: this.#options.label(binding),
                    pluginId: binding.id,
                    site: url.host,
                    signal: loopback.signal,
                  });
                  if (loopback.signal.aborted) return;
                  if (!agreed) {
                    controller.abort();
                    return;
                  }
                  signIn.sites.add(url.host);
                }
                invocation.check();
                await this.#options.openExternal(url.href);
              });
            } catch (error) {
              if (error instanceof PluginRpcError) throw error;
              if (controller.signal.aborted) throw new PluginRpcError("CANCELLED");
              const message = error instanceof Error ? error.message : "";
              if (message === "TIMED_OUT" || message === "PERMISSION_DENIED")
                throw new PluginRpcError(message);
              throw new PluginRpcError("CAPABILITY_UNAVAILABLE");
            } finally {
              signIn.visiting = false;
              loopback.close();
            }
          },
        },
      ],
    ]);
  }
}
