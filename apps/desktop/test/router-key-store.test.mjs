import test from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as store from "../src/router-key-store.ts";
import { mkdir, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The synchronous safeStorage methods are removed in Electron 46: a fake that throws if they are ever called.
const asyncOnly = (methods) => ({
  isEncryptionAvailable() {
    throw new Error("synchronous safeStorage call");
  },
  encryptString() {
    throw new Error("synchronous safeStorage call");
  },
  decryptString() {
    throw new Error("synchronous safeStorage call");
  },
  ...methods,
});
// Ciphertext as protected:<key>, standing in for a record saved by the synchronous encryptString of earlier builds.
const legacyRecord = (key) =>
  JSON.stringify({ encrypted: Buffer.from(`protected:${key}`).toString("base64") });
async function withStore(t, safeStorage) {
  const dir = await mkdtemp(join(tmpdir(), "jai-key-async-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "router-keys"), { recursive: true });
  return {
    dir,
    file: join(dir, "router-keys", "openrouter.json"),
    keys: store.createRouterKeyStore({
      userDataPath: dir,
      safeStorage,
      readLegacy: async () => null,
    }),
  };
}

test("uses the legacy router key, protects a replacement, and remembers local removal", async () => {
  const dir = await mkdtemp(join(tmpdir(), "jai-key-store-"));
  const master = randomBytes(32);
  const safeStorage = asyncOnly({
    isAsyncEncryptionAvailable: async () => true,
    async encryptStringAsync(text) {
      const iv = randomBytes(16);
      const cipher = createCipheriv("aes-256-cbc", master, iv);
      return Buffer.concat([iv, cipher.update(text), cipher.final()]);
    },
    async decryptStringAsync(data) {
      const decipher = createDecipheriv("aes-256-cbc", master, data.subarray(0, 16));
      return {
        result: Buffer.concat([decipher.update(data.subarray(16)), decipher.final()]).toString(),
        shouldReEncrypt: false,
      };
    },
  });
  let oldReads = 0;
  const readLegacy = async (provider) => {
    oldReads++;
    return "fixture-old-" + provider;
  };
  const reopen = () => store.createRouterKeyStore({ userDataPath: dir, safeStorage, readLegacy });
  try {
    const keys = reopen();
    assert.equal(await keys.getKey("openrouter"), "fixture-old-openrouter");
    await keys.setKey("openrouter", "fixture-new-openrouter");
    const file = join(dir, "router-keys", "openrouter.json");
    assert.match(await readFile(file, "utf8"), /"encrypted":/);
    assert.doesNotMatch(await readFile(file, "utf8"), /fixture-new/);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal(await reopen().getKey("openrouter"), "fixture-new-openrouter");
    await keys.removeKey("openrouter");
    assert.equal(await reopen().getKey("openrouter"), null);
    assert.equal(oldReads, 1);
    assert.equal(await keys.getKey("orcarouter"), "fixture-old-orcarouter");
    await assert.rejects(keys.getKey("codex"), /Unknown API key provider/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("tool keys use the legacy Tavily account, preserve a good key on failure, and tombstone removal", async () => {
  const dir = await mkdtemp(join(tmpdir(), "jai-tool-key-store-"));
  let available = true;
  const safeStorage = asyncOnly({
    isAsyncEncryptionAvailable: async () => available,
    encryptStringAsync: async (text) => Buffer.from(`protected:${text}`),
    decryptStringAsync: async (data) => ({
      result: data.toString().replace(/^protected:/, ""),
      shouldReEncrypt: false,
    }),
  });
  const reads = [];
  const readLegacy = async (id) => {
    reads.push(id);
    return "legacy-key";
  };
  const reopen = () =>
    store.createToolKeyStore({ userDataPath: dir, safeStorage, readLegacy }, new Set(["tavily"]));
  try {
    const keys = reopen();
    assert.equal(await keys.getKey("tavily"), "legacy-key");
    assert.deepEqual(reads, ["tavily"]);
    await keys.setKey("tavily", "replacement-key");
    await assert.rejects(keys.setKey("tavily", "invalid\nkey"), /valid API key/);
    available = false;
    await assert.rejects(keys.setKey("tavily", "another-key"), /unavailable/);
    assert.equal(await reopen().getKey("tavily"), "replacement-key");
    await assert.rejects(keys.setKey("openrouter", "key"), /Unknown/);
    await assert.rejects(keys.removeKey("../tavily"), /Unknown/);
    await keys.removeKey("tavily");
    assert.equal(await reopen().getKey("tavily"), null);
    assert.deepEqual(reads, ["tavily"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("reads a record saved by an earlier build and re-encrypts it only when Electron asks", async (t) => {
  let encrypts = 0,
    reEncrypt = true;
  const safeStorage = asyncOnly({
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (text) => {
      encrypts++;
      return Buffer.from(`v2:${text}`);
    },
    decryptStringAsync: async (data) => ({
      result: data.toString().replace(/^(protected|v2):/, ""),
      shouldReEncrypt: reEncrypt && data.toString().startsWith("protected:"),
    }),
  });
  const { file, keys } = await withStore(t, safeStorage);
  await writeFile(file, legacyRecord("saved-key"));
  assert.equal(await keys.getKey("openrouter"), "saved-key");
  assert.equal(encrypts, 1);
  assert.equal(
    Buffer.from(JSON.parse(await readFile(file, "utf8")).encrypted, "base64").toString(),
    "v2:saved-key",
  );
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal(await keys.getKey("openrouter"), "saved-key");
  assert.equal(encrypts, 1, "no re-encryption when Electron does not ask for it");
});

test("a failed re-encryption still returns the key and leaves the record as it was", async (t) => {
  const safeStorage = asyncOnly({
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async () => {
      throw new Error("Keychain busy");
    },
    decryptStringAsync: async (data) => ({
      result: data.toString().replace(/^protected:/, ""),
      shouldReEncrypt: true,
    }),
  });
  const { file, keys } = await withStore(t, safeStorage);
  await writeFile(file, legacyRecord("saved-key"));
  assert.equal(await keys.getKey("openrouter"), "saved-key");
  assert.equal(await readFile(file, "utf8"), legacyRecord("saved-key"));
});

test("a re-encryption never overwrites a key removed while it was being decrypted", async (t) => {
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const safeStorage = asyncOnly({
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (text) => Buffer.from(`v2:${text}`),
    decryptStringAsync: async (data) => {
      await held;
      return { result: data.toString().replace(/^protected:/, ""), shouldReEncrypt: true };
    },
  });
  const { file, keys } = await withStore(t, safeStorage);
  await writeFile(file, legacyRecord("saved-key"));
  const reading = keys.getKey("openrouter");
  await keys.removeKey("openrouter");
  release();
  await reading;
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { disabled: true });
  assert.equal(await keys.getKey("openrouter"), null);
});

test("the key store no longer calls the synchronous safeStorage API", () => {
  const source = readFileSync(
    fileURLToPath(new URL("../src/router-key-store.ts", import.meta.url)),
    "utf8",
  );
  for (const name of ["encryptString(", "decryptString(", "isEncryptionAvailable("])
    assert.equal(source.includes(`.${name}`), false, name);
});

for (const [name, change, expected] of [
  ["a removal", (keys) => keys.removeKey("openrouter"), null],
  ["a newer key", (keys) => keys.setKey("openrouter", "newer-key"), "newer-key"],
])
  test(`a re-encryption already writing never overwrites ${name} saved meanwhile`, async (t) => {
    let release, started;
    const encrypting = new Promise((resolve) => {
      started = resolve;
    });
    const held = new Promise((resolve) => {
      release = resolve;
    });
    const safeStorage = asyncOnly({
      isAsyncEncryptionAvailable: async () => true,
      encryptStringAsync: async (text) => {
        if (text === "saved-key") {
          started();
          await held;
        }
        return Buffer.from(`v2:${text}`);
      },
      decryptStringAsync: async (data) => ({
        result: data.toString().replace(/^(protected|v2):/, ""),
        shouldReEncrypt: data.toString().startsWith("protected:"),
      }),
    });
    const { file, keys } = await withStore(t, safeStorage);
    await writeFile(file, legacyRecord("saved-key"));
    const reading = keys.getKey("openrouter");
    await encrypting;
    const changing = change(keys);
    release();
    assert.equal(await reading, "saved-key");
    await changing;
    assert.equal(await keys.getKey("openrouter"), expected);
  });

test("a failed re-encryption is tried once per run, not on every read", async (t) => {
  let encrypts = 0;
  const safeStorage = asyncOnly({
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async () => {
      encrypts++;
      throw new Error("Keychain busy");
    },
    decryptStringAsync: async (data) => ({
      result: data.toString().replace(/^protected:/, ""),
      shouldReEncrypt: true,
    }),
  });
  const { file, keys } = await withStore(t, safeStorage);
  await writeFile(file, legacyRecord("saved-key"));
  for (let i = 0; i < 3; i++) assert.equal(await keys.getKey("openrouter"), "saved-key");
  assert.equal(encrypts, 1);
});

test("a Keychain availability check that fails reads as unavailable", async (t) => {
  const safeStorage = asyncOnly({
    isAsyncEncryptionAvailable: async () => {
      throw new Error("raw Electron error");
    },
    encryptStringAsync: async (text) => Buffer.from(text),
    decryptStringAsync: async (data) => ({ result: data.toString(), shouldReEncrypt: false }),
  });
  const { keys } = await withStore(t, safeStorage);
  await assert.rejects(keys.setKey("openrouter", "a-key"), /macOS Keychain is unavailable/);
});

for (const [name, change, expected] of [
  ["a removal", (keys) => keys.removeKey("openrouter"), null],
  ["a newer key", (keys) => keys.setKey("openrouter", "newer-key"), "newer-key"],
])
  test(`a save still encrypting never overwrites ${name} made after it`, async (t) => {
    let release, started;
    const encrypting = new Promise((resolve) => {
      started = resolve;
    });
    const held = new Promise((resolve) => {
      release = resolve;
    });
    const safeStorage = asyncOnly({
      isAsyncEncryptionAvailable: async () => true,
      encryptStringAsync: async (text) => {
        if (text === "first-key") {
          started();
          await held;
        }
        return Buffer.from(`protected:${text}`);
      },
      decryptStringAsync: async (data) => ({
        result: data.toString().replace(/^protected:/, ""),
        shouldReEncrypt: false,
      }),
    });
    const { keys } = await withStore(t, safeStorage);
    const first = keys.setKey("openrouter", "first-key");
    await encrypting;
    const later = change(keys);
    // Let the later change get as far as it can (through its own Keychain calls) before the first save resumes.
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    await first;
    await later;
    assert.equal(await keys.getKey("openrouter"), expected);
  });

for (const [name, change, expected] of [
  ["a removal", (keys) => keys.removeKey("openrouter"), null],
  ["a replacement", (keys) => keys.setKey("openrouter", "newer-key"), "newer-key"],
])
  test(`a read still decrypting when ${name} completes does not return the old key`, async (t) => {
    let release, decrypting;
    const started = new Promise((resolve) => {
      decrypting = resolve;
    });
    const held = new Promise((resolve) => {
      release = resolve;
    });
    const safeStorage = asyncOnly({
      isAsyncEncryptionAvailable: async () => true,
      encryptStringAsync: async (text) => Buffer.from(`protected:${text}`),
      decryptStringAsync: async (data) => {
        const result = data.toString().replace(/^protected:/, "");
        if (result === "saved-key") {
          decrypting();
          await held;
        }
        return { result, shouldReEncrypt: false };
      },
    });
    const { file, keys } = await withStore(t, safeStorage);
    await writeFile(file, legacyRecord("saved-key"));
    const reading = keys.getKey("openrouter");
    await started;
    await change(keys);
    release();
    assert.equal(await reading, expected);
  });

test("a read of the old JAI key does not return it once a removal completes", async (t) => {
  let release, reading;
  const started = new Promise((resolve) => {
    reading = resolve;
  });
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const safeStorage = asyncOnly({
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (text) => Buffer.from(`protected:${text}`),
    decryptStringAsync: async (data) => ({
      result: data.toString().replace(/^protected:/, ""),
      shouldReEncrypt: false,
    }),
  });
  const dir = await mkdtemp(join(tmpdir(), "jai-key-legacy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const keys = store.createRouterKeyStore({
    userDataPath: dir,
    safeStorage,
    readLegacy: async () => {
      reading();
      await held;
      return "old-jai-key";
    },
  });
  const pending = keys.getKey("openrouter");
  await started;
  await keys.removeKey("openrouter");
  release();
  assert.equal(await pending, null);
  assert.equal(await keys.getKey("openrouter"), null);
});

test("a read that fails while a new key is saved reads the new key instead of failing", async (t) => {
  let release, decrypting;
  const started = new Promise((resolve) => {
    decrypting = resolve;
  });
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const safeStorage = asyncOnly({
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (text) => Buffer.from(`protected:${text}`),
    decryptStringAsync: async (data) => {
      if (data.toString() === "unreadable") {
        decrypting();
        await held;
        throw new Error("cannot decrypt");
      }
      return { result: data.toString().replace(/^protected:/, ""), shouldReEncrypt: false };
    },
  });
  const { file, keys } = await withStore(t, safeStorage);
  await writeFile(
    file,
    JSON.stringify({ encrypted: Buffer.from("unreadable").toString("base64") }),
  );
  const reading = keys.getKey("openrouter");
  await started;
  await keys.setKey("openrouter", "newer-key");
  release();
  assert.equal(await reading, "newer-key");
  await writeFile(
    file,
    JSON.stringify({ encrypted: Buffer.from("unreadable").toString("base64") }),
  );
  const failing = keys.getKey("openrouter");
  release();
  await assert.rejects(failing, /Unable to unlock the saved router key/);
});
