import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { pluginSecretStore } from "../src/plugin-secret-store.ts";

const name = `jai.plugin.${"a".repeat(64)}`;
function fakeSafeStorage() {
  const key = randomBytes(32);
  return {
    async isAsyncEncryptionAvailable() {
      return true;
    },
    async encryptStringAsync(value) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const body = Buffer.concat([cipher.update(value), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]);
    },
    async decryptStringAsync(bytes) {
      const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
      decipher.setAuthTag(bytes.subarray(12, 28));
      return {
        result: Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString(),
        shouldReEncrypt: false,
      };
    },
  };
}

test("plugin protected file store supports 16 KiB and rejects a grant revoked during encryption", async (t) => {
  const profile = await mkdtemp(join(tmpdir(), "jai-protected-"));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const safe = fakeSafeStorage();
  const store = pluginSecretStore(profile, safe);
  const secret = "a".repeat(16384);
  await store.set(name, secret, () => {});
  const raw = await readFile(join(profile, "plugin-secrets", name));
  assert.equal(raw.includes(Buffer.from(secret)), false);
  assert.equal(await store.get(name, () => {}), secret);
  const encrypt = safe.encryptStringAsync.bind(safe);
  let approved = true;
  safe.encryptStringAsync = async (value) => {
    const result = await encrypt(value);
    approved = false;
    return result;
  };
  await assert.rejects(
    store.set(name, "new value", () => {
      if (!approved) throw Error("revoked");
    }),
    /revoked/,
  );
  assert.equal(await store.get(name, () => {}), secret);
  assert.deepEqual(await readdir(join(profile, "plugin-secrets")), [name]);
  await store.delete(name, () => {});
  assert.equal(await store.get(name, () => {}), null);
  safe.isAsyncEncryptionAvailable = async () => false;
  await assert.rejects(
    store.get(name, () => {}),
    { code: "CAPABILITY_UNAVAILABLE" },
  );
});
