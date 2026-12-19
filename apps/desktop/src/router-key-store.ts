import { execFile } from "node:child_process";
import type { KeyStore } from "@jai/engine/tool-plugins-view";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const routers = new Set(["openrouter", "orcarouter"]);
const validKey = (value: unknown): value is string =>
  typeof value === "string" && /^[!-~]{1,1024}$/.test(value);
/**
 * An account's saved value (a refresh token and what it was granted, base64url-encoded) is longer than an API key: a Microsoft
 * refresh token alone can pass 4 KB. This store's cap is 16 KB of printable ASCII; the key stores keep 1,024.
 */
export const ACCOUNT_VALUE_LIMIT = 16_384;
const validAccountValue = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length >= 1 &&
  value.length <= ACCOUNT_VALUE_LIMIT &&
  /^[!-~]+$/.test(value);

async function oldJaiKey(provider: string): Promise<string | null> {
  for (const service of ["io.tntfx.jai.engine", "io.tntfx.casper.engine"]) {
    try {
      const { stdout } = await exec(
        "/usr/bin/security",
        ["find-generic-password", "-s", service, "-a", provider, "-w"],
        { timeout: 4000, maxBuffer: 4096 },
      );
      const encoded = stdout.trim();
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) continue;
      const key = Buffer.from(encoded, "base64").toString("utf8");
      if (validKey(key)) return key;
    } catch (error) {
      if ((error as { code?: unknown }).code !== 44)
        throw new Error("Unable to read the old JAI key from the macOS Keychain.");
    }
  }
  return null;
}

// Keys are encrypted with Electron's asynchronous safeStorage API (the synchronous one is removed in Electron 46).
// Records saved earlier with encryptString decrypt with decryptStringAsync; the file format is unchanged.
/** The asynchronous part of Electron's safeStorage that the key stores use. */
export interface AsyncSafeStorage {
  isAsyncEncryptionAvailable(): Promise<boolean>;
  encryptStringAsync(plainText: string): Promise<Buffer>;
  decryptStringAsync(encrypted: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>;
}
export interface KeyStoreOptions {
  userDataPath: string;
  safeStorage: AsyncSafeStorage;
  /** Reads a key the old JAI kept in the macOS Keychain; null when it has none. */
  readLegacy?: (provider: string) => Promise<string | null>;
}
export type { KeyStore };
type KeyRecord = { encrypted: string } | { disabled: true };

/** What differs between the key stores: which ids they take, how an id becomes a file, what a value may be, and how removal looks. */
type Scheme = {
  /** The file name for an id; throws for an id the store doesn't take. */
  file(id: string): string;
  valid(value: unknown): value is string;
  /** Removal writes `{disabled:true}`, so a key the old JAI kept in the Keychain isn't found again. Without it the file is deleted. */
  tombstone: boolean;
  /** The ids that have a value are listed in an index file beside the records. */
  indexed: boolean;
};

const allowList = (allowed: Set<string>): Scheme => ({
  file(id) {
    if (!allowed.has(id)) throw new Error("Unknown API key provider.");
    return id + ".json";
  },
  valid: validKey,
  tombstone: true,
  indexed: false,
});

function createKeyStore(
  { userDataPath, safeStorage, readLegacy = oldJaiKey }: KeyStoreOptions,
  directoryName: string,
  scheme: Scheme,
): KeyStore & { list(): Promise<string[]> } {
  const INDEX = "index.json";
  const INDEX_QUEUE = "\0index";
  const directory = path.join(userDataPath, directoryName);
  const legacy = new Map<string, { result: Promise<string | null>; expires: number }>();
  const queues = new Map<string, Promise<unknown>>();
  // Counts the saves and removals written for each provider, so a read can tell that one landed while it waited.
  const generations = new Map<string, number>();
  // Ciphertexts already re-encrypted, or tried, in this run, so a failing or ineffective attempt is not repeated on every read.
  const reEncrypted = new Set<string>();
  const keyDescription = directoryName === "router-keys" ? "router key" : "key";
  function filename(provider: string) {
    return path.join(directory, scheme.file(provider));
  }
  // Every write for one provider (save, remove, re-encrypt) runs in order, so a re-encryption started by a read can
  // never land after, and overwrite, a removal or a new key.
  function serial<T>(provider: string, task: () => Promise<T>): Promise<T> {
    const next = (queues.get(provider) ?? Promise.resolve()).then(task, task);
    queues.set(
      provider,
      next.catch(() => {}),
    );
    return next;
  }
  async function write(file: string, record: unknown) {
    const temporary = file + "." + randomUUID();
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeFile(temporary, JSON.stringify(record), { flag: "wx", mode: 0o600 });
      await rename(temporary, file);
    } finally {
      await rm(temporary, { force: true }).catch(() => {});
    }
  }
  // Re-encrypt a key whose Keychain protection Electron says is out of date, but only if the file still holds the
  // ciphertext that was just decrypted. Best effort: the key is returned either way.
  function reEncrypt(provider: string, file: string, decrypted: string, key: string) {
    if (reEncrypted.has(decrypted)) return;
    reEncrypted.add(decrypted);
    return serial(provider, async () => {
      const current = JSON.parse(await readFile(file, "utf8"));
      if (current.encrypted !== decrypted || current.disabled === true) return;
      const encrypted = (await safeStorage.encryptStringAsync(key)).toString("base64");
      await write(file, { encrypted });
    }).catch(() => {});
  }
  // A save or removal that finished while a read was decrypting, or reading the old JAI's key, wins: the read starts
  // again, so a removed or replaced key is never handed out.
  async function getKey(provider: string): Promise<string | null> {
    const generation = generations.get(provider) ?? 0;
    const changed = () => (generations.get(provider) ?? 0) !== generation;
    let key: string | null;
    try {
      key = await readKey(provider);
    } catch (error) {
      if (changed()) return getKey(provider);
      throw error;
    }
    return changed() ? getKey(provider) : key;
  }
  async function readKey(provider: string): Promise<string | null> {
    const file = filename(provider);
    let data;
    try {
      data = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        throw new Error(`Unable to read the saved ${keyDescription}.`);
      const cached = legacy.get(provider);
      if ((cached?.expires as number) > Date.now()) return cached!.result;
      const result = readLegacy(provider);
      legacy.set(provider, { result, expires: Date.now() + 30_000 });
      return result;
    }
    try {
      const record = JSON.parse(data);
      if (record.disabled === true) return null;
      const { result: key, shouldReEncrypt } = await safeStorage.decryptStringAsync(
        Buffer.from(record.encrypted, "base64"),
      );
      if (scheme.valid(key)) {
        if (shouldReEncrypt) await reEncrypt(provider, file, record.encrypted, key);
        return key;
      }
    } catch {}
    throw new Error(`Unable to unlock the saved ${keyDescription}.`);
  }
  // The accounts that have a value, kept as plain ids (no tokens) in one file, so the store can list what it holds.
  const indexFile = path.join(directory, INDEX);
  async function readIndex(): Promise<string[]> {
    let data;
    try {
      data = await readFile(indexFile, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new Error("Unable to read the list of saved accounts.");
    }
    try {
      const ids = JSON.parse(data)?.ids;
      if (Array.isArray(ids) && ids.every((id) => typeof id === "string")) return ids;
    } catch {}
    throw new Error("Unable to read the list of saved accounts.");
  }
  const editIndex = (change: (ids: string[]) => string[]) =>
    serial(INDEX_QUEUE, async () => {
      const ids = change(await readIndex());
      await write(indexFile, { ids: [...new Set(ids)].sort() });
    });
  async function list(): Promise<string[]> {
    if (!scheme.indexed) throw new Error("This store keeps no list.");
    // Behind any save or removal already under way.
    return serial(INDEX_QUEUE, readIndex);
  }

  // A save or removal takes its place in the provider's queue when it is called, before any Keychain call, so a
  // slow encryption can never land after, and overwrite, a removal or replacement made later. A null record removes the file.
  async function save(
    provider: string,
    makeRecord: () => KeyRecord | null | Promise<KeyRecord | null>,
  ): Promise<void> {
    const file = filename(provider);
    return serial(provider, async () => {
      const record = await makeRecord();
      try {
        if (record === null) {
          // Out of the list first: a crash in between leaves a file nothing lists, never a listed account with no value.
          if (scheme.indexed) await editIndex((ids) => ids.filter((id) => id !== provider));
          await rm(file, { force: true });
        } else {
          await write(file, record);
          if (scheme.indexed) await editIndex((ids) => [...ids, provider]);
        }
        legacy.delete(provider);
        generations.set(provider, (generations.get(provider) ?? 0) + 1);
      } catch {
        throw new Error(`Unable to save the ${keyDescription}.`);
      }
    });
  }
  async function setKey(provider: string, key: string): Promise<void> {
    filename(provider);
    if (!scheme.valid(key)) throw new Error("Enter a valid API key.");
    return save(provider, async () => {
      if (!(await safeStorage.isAsyncEncryptionAvailable().catch(() => false)))
        throw new Error("The macOS Keychain is unavailable.");
      try {
        return { encrypted: (await safeStorage.encryptStringAsync(key)).toString("base64") };
      } catch {
        throw new Error("Unable to protect the key with the macOS Keychain.");
      }
    });
  }

  return {
    getKey,
    setKey,
    list,
    removeKey: (provider) => save(provider, () => (scheme.tombstone ? { disabled: true } : null)),
  };
}

export function createRouterKeyStore(options: KeyStoreOptions) {
  return createKeyStore(options, "router-keys", allowList(routers));
}
/** The secrets the tool providers declared (`secrets`, which the caller may fill after the store is made). */
export function createToolKeyStore(
  { readLegacy = oldJaiKey, ...options }: KeyStoreOptions,
  secrets: Set<string>,
) {
  return createKeyStore(
    // The old JAI kept only a Tavily key: no other secret is looked for in its Keychain.
    { ...options, readLegacy: async (id) => (id === "tavily" ? readLegacy(id) : null) },
    "tool-keys",
    allowList(secrets),
  );
}
/** The Gmail connection of Schedules (gmail.ts): its refresh token and address, as one JSON string. The old JAI kept none. */
export function createGoogleTokenStore(options: KeyStoreOptions) {
  return createKeyStore(
    { ...options, readLegacy: async () => null },
    "google-tokens",
    allowList(new Set(["gmail"])),
  );
}

/** An account's id: its provider and then what names the account there ("google:nick@example.com"). */
const accountId = (id: string) =>
  /^(google|microsoft):./.test(id) &&
  id.length <= 330 &&
  !Array.from(id).some((character) => character.charCodeAt(0) < 32 || character === "\u007f");
const accountScheme: Scheme = {
  file(id) {
    if (!accountId(id)) throw new Error("Unknown account.");
    // The id may hold anything an address can (a "/"), and the folder shouldn't name the accounts: the file is named by a hash of it.
    return createHash("sha256").update(id).digest("hex") + ".json";
  },
  valid: validAccountValue,
  tombstone: false,
  indexed: true,
};
/**
 * One saved value per account of Settings > Accounts (accounts.ts): a refresh token with what it was granted. Its own folder, so it
 * never touches `google-tokens/gmail.json`, which the build before it still reads. Removal deletes the account's file and its place in
 * the list: nothing is left that reads as "disconnected" to any other store. There is no Keychain fallback.
 */
export function createAccountTokenStore(options: KeyStoreOptions) {
  return createKeyStore(
    { ...options, readLegacy: async () => null },
    "account-tokens",
    accountScheme,
  );
}
