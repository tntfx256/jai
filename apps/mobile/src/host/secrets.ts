// What the phone keeps in its keychain (the native plugin's `secretSet`, `secretGet` and `secretDelete`: Keychain on iPhone, a
// Keystore-sealed store on Android): the router keys, the tool keys, the accounts' refresh tokens and ChatGPT's two account files.
// The plugin has no listing, so the accounts have an index of their own.
import type { KeyStore } from "@jai/engine/tool-plugins-view";
import type { TokenStore } from "@jai/accounts/account-session";
import { forgetFile, type FilePersist } from "../node/fs-promises.ts";

export interface SecretStore {
  get(name: string): Promise<string | null>;
  set(name: string, value: string): Promise<void>;
  delete(name: string): Promise<void>;
}

/** One saved value per allowed id (`<prefix>:<id>`). An id the store does not take is refused, as the Mac's stores refuse it. */
export function createKeyStore(
  secrets: SecretStore,
  prefix: string,
  allowed: (id: string) => boolean,
): KeyStore {
  const name = (id: string) => {
    if (!allowed(id)) throw new Error("Unknown key.");
    return `${prefix}:${id}`;
  };
  return {
    getKey: async (id) => (await secrets.get(name(id))) || null,
    setKey: (id, key) => {
      // As the Mac's key stores take a value: printable ASCII, 1 to 1024 characters.
      if (typeof key !== "string" || !/^[!-~]{1,1024}$/.test(key))
        throw new Error("Enter a valid API key.");
      return secrets.set(name(id), key);
    },
    removeKey: (id) => secrets.delete(name(id)),
  };
}

const INDEX = "account-index";

/**
 * The accounts' token store. `list()` is the index, a JSON list of ids kept as a secret, which changes under one lock and in an order
 * that cannot orphan a token: an id is in the index before its token is written, and its token is gone before the id leaves the index
 * (a token missing from the index is one `eraseAll` never reaches, and iOS keychain items outlive an uninstall).
 */
export function createAccountTokenStore(secrets: SecretStore): TokenStore {
  let queue: Promise<unknown> = Promise.resolve();
  const locked = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  };
  // Only a missing index is an empty one. A keychain that cannot be read, or an index that is not a list of ids, rejects: the next write
  // would otherwise replace it, and every token it named would be one nothing lists or erases.
  const ids = async (): Promise<string[]> => {
    const text = await secrets.get(INDEX);
    if (text === null) return [];
    let list: unknown;
    try {
      list = JSON.parse(text);
    } catch {}
    if (!Array.isArray(list) || !list.every((id) => typeof id === "string"))
      throw new Error("JAI could not read the list of accounts. Nothing was changed.");
    return list;
  };
  const valid = (id: string) => {
    if (typeof id !== "string" || !/^(google|microsoft):./.test(id) || id.length > 330)
      throw new Error("Unknown account.");
    return id;
  };
  return {
    getKey: async (id) => (await secrets.get(`account:${valid(id)}`)) || null,
    setKey: (id, value) =>
      locked(async () => {
        valid(id);
        const list = await ids();
        if (!list.includes(id)) await secrets.set(INDEX, JSON.stringify([...list, id]));
        await secrets.set(`account:${id}`, value);
      }),
    removeKey: (id) =>
      locked(async () => {
        valid(id);
        await secrets.delete(`account:${id}`);
        const list = await ids();
        if (list.includes(id))
          await secrets.set(INDEX, JSON.stringify(list.filter((x) => x !== id)));
      }),
    list: () => ids(),
  };
}

/** Removes every account token and the index. What the token store lists is what is removed, then the index itself. */
export async function eraseAccountTokens(secrets: SecretStore): Promise<void> {
  const store = createAccountTokenStore(secrets);
  for (const id of await store.list()) await store.removeKey(id);
  await secrets.delete(INDEX);
}

/** The ChatGPT account's files, kept in the keychain: loaded at start, kept on each write, rename onto and removal (fs-promises.ts). */
export function createFilePersist(secrets: SecretStore, paths: readonly string[]) {
  const named = new Set(paths);
  const persist: FilePersist = {
    has: (path) => named.has(path),
    write: (path, data) => secrets.set(`file:${path}`, data),
    remove: (path) => secrets.delete(`file:${path}`),
  };
  return {
    persist,
    /** Each kept file, as it was kept. */
    async load(): Promise<[string, string][]> {
      const found: [string, string][] = [];
      for (const path of paths) {
        const data = await secrets.get(`file:${path}`);
        if (data) found.push([path, data]);
      }
      return found;
    },
    async erase(): Promise<void> {
      for (const path of paths) {
        // Out of memory first, so the account is signed out here and nothing writes the file back.
        forgetFile(path);
        await secrets.delete(`file:${path}`);
      }
    },
  };
}
