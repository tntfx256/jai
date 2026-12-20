import {
  constants,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { AsyncSafeStorage } from "./router-key-store.ts";
import { PluginRpcError } from "@jai/plugin-host/wire";

const MAX_SECRET_BYTES = 16_384;
const MAX_CIPHER_BYTES = 256 * 1024;
const KEY = /^jai\.plugin\.[a-f0-9]{64}$/;
const unavailable = () => new PluginRpcError("CAPABILITY_UNAVAILABLE");
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

/** Encrypted plugin secrets live in the clean profile, addressed by host-derived lineage keys. */
export function pluginSecretStore(profile: string, safeStorage: AsyncSafeStorage) {
  const directory = join(profile, "plugin-secrets");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const checkDirectory = () => {
    const state = lstatSync(directory);
    if (!state.isDirectory() || state.isSymbolicLink() || (state.mode & 0o077) !== 0)
      throw unavailable();
  };
  checkDirectory();
  const file = (key: string) => {
    if (!KEY.test(key)) throw new PluginRpcError("INVALID_ARGUMENT");
    checkDirectory();
    return join(directory, key);
  };
  const available = async () => {
    if (!(await safeStorage.isAsyncEncryptionAvailable().catch(() => false))) throw unavailable();
  };
  const syncDirectory = () => {
    const fd = openSync(directory, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  };
  const read = (key: string): Buffer | null => {
    try {
      const path = file(key);
      const state = lstatSync(path);
      if (
        !state.isFile() ||
        state.nlink !== 1 ||
        state.size > MAX_CIPHER_BYTES ||
        (state.mode & 0o077) !== 0
      )
        throw unavailable();
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        return readFileSync(fd);
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      if (missing(error)) return null;
      throw unavailable();
    }
  };
  const write = (key: string, ciphertext: Buffer, check: () => void) => {
    if (ciphertext.length > MAX_CIPHER_BYTES) throw unavailable();
    const path = file(key);
    const temporary = join(directory, `.${randomUUID()}`);
    try {
      const fd = openSync(
        temporary,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
      try {
        writeFileSync(fd, ciphertext);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      check();
      checkDirectory();
      renameSync(temporary, path);
      syncDirectory();
    } finally {
      if (existsSync(temporary)) unlinkSync(temporary);
    }
  };
  return {
    async get(key: string, check: () => void): Promise<string | null> {
      await available();
      check();
      const ciphertext = read(key);
      if (!ciphertext) return null;
      try {
        const { result } = await safeStorage.decryptStringAsync(ciphertext);
        if (Buffer.byteLength(result) > MAX_SECRET_BYTES) throw unavailable();
        check();
        return result;
      } finally {
        ciphertext.fill(0);
      }
    },
    async set(key: string, secret: string, check: () => void): Promise<void> {
      if (Buffer.byteLength(secret) > MAX_SECRET_BYTES)
        throw new PluginRpcError("INVALID_ARGUMENT");
      await available();
      check();
      const ciphertext = await safeStorage.encryptStringAsync(secret);
      try {
        write(key, ciphertext, check);
      } finally {
        ciphertext.fill(0);
      }
    },
    async delete(key: string, check: () => void): Promise<void> {
      const path = file(key);
      check();
      try {
        unlinkSync(path);
        syncDirectory();
      } catch (error) {
        if (!missing(error)) throw unavailable();
      }
    },
  };
}
