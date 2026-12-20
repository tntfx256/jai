import type { InstalledBinding, Authority, Service } from "./supervisor.ts";
import type { Value } from "./wire.ts";
import { PluginRpcError } from "./wire.ts";
import { dto, object } from "./provider-wire.ts";

/** Existing ChatGPT account summaries are serializable; subject/revision fence token requests but are not displayed. */
export interface ChatGPTAccount {
  id: string;
  subject: string;
  revision: number;
  email: string | null;
  label: string;
  connected: boolean;
  needsConsent: boolean;
  canSignOut: boolean;
  signInAvailable: boolean;
  inUse?: boolean;
}
export interface AccountOperation {
  signal: AbortSignal;
  /** Host adapter rechecks this immediately before any actual credential/account mutation. */
  check(): void;
}
/** One manager for the verified installed lineage, using a protected store and host OAuth/loopback broker. */
export interface ChatGPTAccountBackend {
  list(operation: AccountOperation): Promise<ChatGPTAccount[]>;
  accessToken(
    id: string,
    expected: { subject: string; revision: number },
    rejected: string | undefined,
    operation: AccountOperation,
  ): Promise<string>;
  useAccount(id: string, operation: AccountOperation): Promise<void>;
  signIn(id: string | undefined, operation: AccountOperation): Promise<void>;
  signOut(id: string, operation: AccountOperation): Promise<void>;
}
export interface ChatGPTAccountPolicy {
  /** Returns the manager only for an installed, authorized ChatGPT lineage. A similarly named local plugin gets none. */
  backend(binding: InstalledBinding): ChatGPTAccountBackend | undefined;
  /** Host reviews actual current authority/grant for every invocation. */
  allowed(binding: InstalledBinding, authority: Authority, method: string): boolean;
}
const string = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= 16_384;
const id = (v: unknown): v is string => string(v) && v.length <= 512;
const argsId = (v: Value): boolean => object(v) && Object.keys(v).length === 1 && id(v.id);
const tokenArgs = (v: Value): boolean =>
  object(v) &&
  Object.keys(v).every((k) => ["id", "subject", "revision", "rejected"].includes(k)) &&
  id(v.id) &&
  id(v.subject) &&
  typeof v.revision === "number" &&
  Number.isSafeInteger(v.revision) &&
  v.revision >= 0 &&
  (v.rejected === undefined || string(v.rejected));
const signinArgs = (v: Value): boolean => object(v) && (Object.keys(v).length === 0 || argsId(v));
const isAccount = (v: unknown): v is ChatGPTAccount =>
  object(v) &&
  id(v.id) &&
  id(v.subject) &&
  typeof v.revision === "number" &&
  Number.isSafeInteger(v.revision) &&
  v.revision >= 0 &&
  typeof v.label === "string" &&
  (v.email === null || typeof v.email === "string") &&
  [v.connected, v.needsConsent, v.canSignOut, v.signInAvailable].every(
    (x) => typeof x === "boolean",
  ) &&
  (v.inUse === undefined || typeof v.inUse === "boolean");
export const isChatGPTAccounts = (v: unknown): v is ChatGPTAccount[] =>
  Array.isArray(v) &&
  v.length <= 100 &&
  v.every(isAccount) &&
  new Set(v.map((a) => a.id)).size === v.length;
const denied = () => new PluginRpcError("PERMISSION_DENIED");
const unavailable = () => new PluginRpcError("CAPABILITY_UNAVAILABLE");
const publicAccount = ({
  id,
  label,
  email,
  connected,
  needsConsent,
  canSignOut,
  signInAvailable,
  inUse,
}: ChatGPTAccount) => ({
  id,
  label,
  email,
  connected,
  needsConsent,
  canSignOut,
  signInAvailable,
  inUse,
});
const uiSummary = (v: Value) =>
  Array.isArray(v) &&
  v.length <= 100 &&
  v.every(
    (x) =>
      object(x) &&
      id(x.id) &&
      typeof x.label === "string" &&
      (x.email === null || typeof x.email === "string") &&
      !Object.hasOwn(x, "subject") &&
      !Object.hasOwn(x, "revision"),
  );
const tokenReply = (v: Value) =>
  object(v) &&
  ((v.ok === true && Object.keys(v).length === 2 && string(v.token)) ||
    (v.ok === false &&
      Object.keys(v).length === 2 &&
      ["ACCOUNT_REAUTH_REQUIRED", "CAPABILITY_UNAVAILABLE"].includes(String(v.code))));

/** The host alone installs these reverse services; a package's method list cannot grant account access. */
export function chatGPTAccountServices(policy: ChatGPTAccountPolicy): ReadonlyMap<string, Service> {
  const result = new Map<string, Service>();
  const method = (
    name: string,
    args: (value: Value) => boolean,
    output: (value: Value) => boolean,
    run: (
      backend: ChatGPTAccountBackend,
      authority: Authority,
      args: Value,
      operation: AccountOperation,
    ) => Promise<Value>,
    mutates = false,
    timeoutMs = 30_000,
  ) => {
    result.set(name, {
      args,
      result: output,
      mutates,
      timeoutMs,
      allowed(binding, authority, value) {
        if (
          !args(value) ||
          !authority.permissions.has(name) ||
          !policy.allowed(binding, authority, name) ||
          !policy.backend(binding)
        )
          return false;
        // Selected-account requests must match an account ID that the host itself granted. New sign-in allows no account ID.
        if (
          name === "chatgpt.token" ||
          name === "chatgpt.use" ||
          name === "chatgpt.signOut" ||
          name === "chatgpt.signIn"
        ) {
          const requested = object(value) ? value.id : undefined;
          if (requested !== authority.accountId || (!requested && name !== "chatgpt.signIn"))
            return false;
        }
        return true;
      },
      async run(value, invocation, authority, binding) {
        const backend = policy.backend(binding);
        if (!backend) throw unavailable();
        const check = () => {
          invocation.check();
          if (policy.backend(binding) !== backend || !policy.allowed(binding, authority, name))
            throw denied();
        };
        check();
        const reply = await run(backend, authority, value, { signal: invocation.signal, check });
        check();
        return reply;
      },
    });
  };
  const list = async (backend: ChatGPTAccountBackend, operation: AccountOperation) => {
    operation.check();
    const accounts = await backend.list(operation);
    operation.check();
    if (!isChatGPTAccounts(accounts)) throw unavailable();
    return accounts;
  };
  method(
    "chatgpt.list",
    (v) => v === null,
    isChatGPTAccounts,
    async (backend, authority, _args, operation) => {
      // Model discovery/open/send may see only the currently selected host-granted account, never another account's metadata.
      if (!authority.accountId) return [];
      return dto(
        (await list(backend, operation)).filter(
          (account) => account.id === authority.accountId && account.inUse !== false,
        ),
      );
    },
  );
  method(
    "chatgpt.accounts",
    (v) => v === null,
    uiSummary,
    async (backend, _authority, _args, operation) =>
      dto((await list(backend, operation)).map(publicAccount)),
  );
  method(
    "chatgpt.token",
    tokenArgs,
    tokenReply,
    async (backend, authority, args, operation) => {
      if (!object(args) || args.id !== authority.accountId) throw denied();
      const account = (await list(backend, operation)).find(
        (a) => a.id === args.id && a.inUse !== false,
      );
      if (
        !account?.connected ||
        account.subject !== args.subject ||
        account.revision !== args.revision
      )
        throw denied();
      operation.check();
      try {
        const token = await backend.accessToken(
          account.id,
          { subject: account.subject, revision: account.revision },
          typeof args.rejected === "string" ? args.rejected : undefined,
          operation,
        );
        operation.check();
        if (!string(token)) throw unavailable();
        return dto({ ok: true, token });
      } catch (error) {
        operation.check();
        // Error text can contain OAuth data; keep only the specific reauthentication signal.
        const code =
          error &&
          typeof error === "object" &&
          (error as { code?: string }).code === "ACCOUNT_REAUTH_REQUIRED"
            ? "ACCOUNT_REAUTH_REQUIRED"
            : "CAPABILITY_UNAVAILABLE";
        return dto({ ok: false, code });
      }
    },
    true,
    60_000,
  );
  for (const [service, perform] of [
    [
      "chatgpt.use",
      (backend: ChatGPTAccountBackend, accountId: string, operation: AccountOperation) =>
        backend.useAccount(accountId, operation),
    ],
    [
      "chatgpt.signOut",
      (backend: ChatGPTAccountBackend, accountId: string, operation: AccountOperation) =>
        backend.signOut(accountId, operation),
    ],
  ] as const)
    method(
      service,
      argsId,
      (v) => v === null,
      async (backend, authority, args, operation) => {
        if (
          !object(args) ||
          args.id !== authority.accountId ||
          !(await list(backend, operation)).some((a) => a.id === args.id)
        )
          throw denied();
        operation.check();
        await perform(backend, String(args.id), operation);
        return null;
      },
      true,
      60_000,
    );
  method(
    "chatgpt.signIn",
    signinArgs,
    (v) => v === null,
    async (backend, authority, args, operation) => {
      if (!object(args) || args.id !== authority.accountId) throw denied();
      if (
        authority.accountId &&
        !(await list(backend, operation)).some((a) => a.id === authority.accountId)
      )
        throw denied();
      operation.check();
      await backend.signIn(authority.accountId, operation);
      return null;
    },
    true,
    10 * 60_000,
  );
  return result;
}
