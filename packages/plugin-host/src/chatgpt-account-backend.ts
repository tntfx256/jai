import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import {
  createChatGPTAccounts,
  type ChatGPTAccountsOptions,
} from "@jai/account-auth/chatgpt-accounts";
import type { AccountOperation, ChatGPTAccountBackend } from "./chatgpt-account-services.ts";

type Protection = NonNullable<ChatGPTAccountsOptions["protection"]>;

export interface ChatGPTAccountBackendOptions extends Pick<
  ChatGPTAccountsOptions,
  "applicationName" | "fetch" | "openExternal" | "now" | "verifySignature"
> {
  /** The canonical private installed-host profile, already initialized by the host. */
  profile: string;
  /** The verified store's opaque principal. It is stable across upgrades of the same lineage. */
  lineage: string;
  /** The host's asynchronous OS-backed encryption (no plaintext fallback). */
  protection: Protection;
}

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const MAX_RECORD_BYTES = 2 * 1024 * 1024;
const unsafe = () => new Error("Unsafe ChatGPT account storage.");

async function privateDirectory(path: string): Promise<void> {
  const info = await lstat(path);
  if (
    !info.isDirectory() ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o077) !== 0 ||
    (await realpath(path)) !== path
  )
    throw unsafe();
}
function privateFile(info: Stats): void {
  if (
    !info.isFile() ||
    info.uid !== process.getuid?.() ||
    info.nlink !== 1 ||
    (info.mode & 0o077) !== 0 ||
    info.size > MAX_RECORD_BYTES
  )
    throw unsafe();
}
async function ensurePrivateDirectory(path: string): Promise<void> {
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  await privateDirectory(path);
}

/**
 * The trust policy must expose this manager only for the verified ChatGPT lineage. This directory is outside
 * the plugin's working directory. Every access checks its canonical private path; the OAuth record is encrypted
 * with the lineage inside the protected envelope, preventing accidental credential reuse across lineages.
 */
export async function createChatGPTAccountBackend({
  profile,
  lineage,
  protection,
  ...options
}: ChatGPTAccountBackendOptions): Promise<ChatGPTAccountBackend> {
  if (!isAbsolute(profile) || !UUID.test(lineage) || !protection) throw unsafe();
  const accounts = join(profile, "host-accounts");
  const chatgpt = join(accounts, "chatgpt");
  const home = join(chatgpt, lineage);
  const directories = [profile, accounts, chatgpt, home];
  await privateDirectory(profile);
  for (const directory of directories.slice(1)) await ensurePrivateDirectory(directory);

  const oauth = join(home, "openai-oauth.json");
  const host = join(home, "openai-host.json");
  const lock = join(home, ".openai-oauth.lock");
  const lockOwner = join(lock, "owner.json");
  async function validatePath(path: string): Promise<void> {
    if (path !== oauth && path !== host && path !== lockOwner) throw unsafe();
    for (const directory of directories) await privateDirectory(directory);
    if (path === lockOwner) await privateDirectory(lock);
    try {
      privateFile(await lstat(path));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  async function readPrivateFile(path: string): Promise<string> {
    // Open with O_NOFOLLOW and validate the actual descriptor, avoiding link substitution at the final component.
    const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      privateFile(await fd.stat());
      return await fd.readFile("utf8");
    } finally {
      await fd.close();
    }
  }
  const manager = createChatGPTAccounts({
    ...options,
    home,
    validatePath,
    readPrivateFile,
    protection: {
      async seal(plaintext) {
        return protection.seal(JSON.stringify({ lineage, plaintext }));
      },
      async open(ciphertext) {
        const value: unknown = JSON.parse(await protection.open(ciphertext));
        if (
          !value ||
          typeof value !== "object" ||
          !("lineage" in value) ||
          value.lineage !== lineage ||
          !("plaintext" in value) ||
          typeof value.plaintext !== "string"
        )
          throw unsafe();
        return value.plaintext;
      },
    },
  });

  // The check supplied by the supervisor verifies the exact binding, scope and live trust. The manager also receives
  // it and checks synchronously at the file commit and browser-open boundaries, after asynchronous preparation.
  function check(operation: AccountOperation): void {
    operation.signal.throwIfAborted();
    operation.check();
  }
  return {
    async list(operation) {
      check(operation);
      const result = await manager.list(operation);
      check(operation);
      return result;
    },
    async accessToken(id, expected, rejected, operation) {
      check(operation);
      const token = await manager.accessToken(id, expected, operation.signal, {
        rejected,
        check: () => check(operation),
      });
      check(operation);
      return token;
    },
    async useAccount(id, operation) {
      check(operation);
      await manager.useAccount(id, { signal: operation.signal, check: () => check(operation) });
      check(operation);
    },
    async signIn(id, operation) {
      check(operation);
      await manager.signIn(id, operation.signal, () => check(operation));
      check(operation);
    },
    async signOut(id, operation) {
      check(operation);
      await manager.signOutAccount(id, operation.signal, () => check(operation));
      check(operation);
    },
  };
}
