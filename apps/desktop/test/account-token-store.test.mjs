import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ACCOUNT_VALUE_LIMIT,
  createAccountTokenStore,
  createGoogleTokenStore,
} from "../src/router-key-store.ts";

// The account token store (router-key-store.ts, createAccountTokenStore): any account id, a file named by a hash of it, a list of the
// accounts, a value long enough for a refresh token, and removal that leaves nothing a store of the build before it could read.

const safeStorage = {
  isAsyncEncryptionAvailable: async () => true,
  encryptStringAsync: async (text) => Buffer.from(`protected:${text}`),
  decryptStringAsync: async (buffer) => ({
    result: buffer.toString().replace(/^protected:/, ""),
    shouldReEncrypt: false,
  }),
};
async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), "jai-account-tokens-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return {
    dir,
    open: () => createAccountTokenStore({ userDataPath: dir, safeStorage }),
    folder: join(dir, "account-tokens"),
  };
}
const hashed = (id) => createHash("sha256").update(id).digest("hex") + ".json";

test("keeps a 4 KB token, and a value several times that, which the key stores refuse", async (t) => {
  const { open, dir } = await setup(t);
  const store = open();
  const token = "r".repeat(4096);
  // What the sign-ins save: JSON with the token, base64url-encoded, so longer than the token.
  const value = Buffer.from(JSON.stringify({ refreshToken: token, email: "a@b.test" })).toString(
    "base64url",
  );
  assert.ok(value.length > 5000);
  await store.setKey("microsoft:oid.tid", value);
  assert.equal(await open().getKey("microsoft:oid.tid"), value);
  await assert.rejects(store.setKey("microsoft:oid.tid", "x".repeat(ACCOUNT_VALUE_LIMIT + 1)));
  await assert.rejects(store.setKey("microsoft:oid.tid", ""));
  await assert.rejects(store.setKey("microsoft:oid.tid", "has space"));
  // The stores of the keys keep their 1,024 characters.
  await assert.rejects(
    createGoogleTokenStore({ userDataPath: dir, safeStorage }).setKey("gmail", "x".repeat(1025)),
    /valid API key/,
  );
});

test("takes any account of a provider, not a fixed list, and names the file by a hash of the id", async (t) => {
  const { open, folder } = await setup(t);
  const store = open();
  const ids = [
    "google:a/b+c@example.test",
    "google:nick@example.test",
    "microsoft:00000000-0000.9188",
  ];
  for (const id of ids)
    await store.setKey(id, `value-of-${createHash("md5").update(id).digest("hex")}`);
  for (const id of ids) assert.match(await store.getKey(id), /^value-of-/, id);
  const files = (await readdir(folder)).sort();
  assert.deepEqual(files, [...ids.map(hashed), "index.json"].sort());
  assert.equal(
    files.some((name) => /nick|example|a\/b/.test(name)),
    false,
  );
  assert.deepEqual(await store.list(), [...ids].sort());
  // The record is the encrypted value, never the value.
  const record = JSON.parse(await readFile(join(folder, hashed(ids[1])), "utf8"));
  assert.deepEqual(Object.keys(record), ["encrypted"]);
  assert.equal((await readFile(join(folder, hashed(ids[1])), "utf8")).includes("value-of"), false);
  for (const bad of [
    "gmail",
    "apple:x",
    "google:",
    "google:a\nb",
    "../x",
    `google:${"a".repeat(400)}`,
  ])
    await assert.rejects(store.setKey(bad, "v"), /Unknown account/, bad);
  await assert.rejects(store.getKey("gmail"), /Unknown account/);
});

test("saving an account again replaces it and lists it once", async (t) => {
  const { open } = await setup(t);
  const store = open();
  await store.setKey("google:a@example.test", "one");
  await store.setKey("google:a@example.test", "two");
  assert.equal(await store.getKey("google:a@example.test"), "two");
  assert.deepEqual(await open().list(), ["google:a@example.test"]);
});

test("removing one of two accounts leaves the other, the file is gone and no tombstone is written", async (t) => {
  const { open, folder } = await setup(t);
  const store = open();
  await store.setKey("google:a@example.test", "one");
  await store.setKey("google:b@example.test", "two");
  await store.removeKey("google:a@example.test");
  assert.equal(await store.getKey("google:a@example.test"), null);
  assert.equal(await store.getKey("google:b@example.test"), "two");
  assert.deepEqual(await open().list(), ["google:b@example.test"]);
  assert.deepEqual(
    (await readdir(folder)).sort(),
    [hashed("google:b@example.test"), "index.json"].sort(),
  );
  for (const name of await readdir(folder))
    assert.equal((await readFile(join(folder, name), "utf8")).includes("disabled"), false, name);
  // Removing what isn't there is not an error, and signing in again after a removal works.
  await store.removeKey("google:a@example.test");
  await store.setKey("google:a@example.test", "three");
  assert.equal(await store.getKey("google:a@example.test"), "three");
});

test("never touches the folder the build before it reads, whatever is saved or removed", async (t) => {
  const { open, dir } = await setup(t);
  const old = join(dir, "google-tokens");
  await mkdir(old);
  const bytes = JSON.stringify({
    encrypted: Buffer.from("protected:old-gmail-token").toString("base64"),
  });
  await writeFile(join(old, "gmail.json"), bytes);
  const store = open();
  await store.setKey("google:nick@example.test", "moved");
  await store.removeKey("google:nick@example.test");
  assert.deepEqual(await readdir(old), ["gmail.json"]);
  assert.equal(await readFile(join(old, "gmail.json"), "utf8"), bytes);
  // And the old store still reads its entry as it did.
  const legacy = createGoogleTokenStore({ userDataPath: dir, safeStorage });
  assert.equal(await legacy.getKey("gmail"), "old-gmail-token");
});

test("a save and a removal made one after the other land in order", async (t) => {
  const { open } = await setup(t);
  const store = open();
  const saved = store.setKey("google:a@example.test", "one");
  const removed = store.removeKey("google:a@example.test");
  const again = store.setKey("google:b@example.test", "two");
  await Promise.all([saved, removed, again]);
  assert.equal(await store.getKey("google:a@example.test"), null);
  assert.deepEqual(await store.list(), ["google:b@example.test"]);
});

test("a corrupt list is an error, not an empty one, and a missing one is empty", async (t) => {
  const { open, folder } = await setup(t);
  assert.deepEqual(await open().list(), []);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "index.json"), "{not json");
  await assert.rejects(open().list(), /list of saved accounts/);
});
