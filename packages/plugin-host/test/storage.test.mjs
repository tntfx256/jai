import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { MAX_SECRET_BYTES, PluginStorage } from "../src/storage.ts";
import { PluginRpcError } from "../src/wire.ts";

const original = {
  id: "vendor/tool",
  principal: "lineage-1",
  sha256: "a".repeat(64),
  version: "1.0.0",
};
const owner = {
  chatId: "child",
  ownerChatId: "owner",
  turnId: "turn-1",
  permissions: new Set([
    "storage.get",
    "storage.set",
    "storage.delete",
    "secrets.get",
    "secrets.set",
    "secrets.delete",
  ]),
};
const permissionDenied = () => new PluginRpcError("PERMISSION_DENIED");
function fixture(db, backend) {
  const valid = new Set([original.sha256]);
  const storage = new PluginStorage(
    db,
    {
      current: (binding) => valid.has(binding.sha256),
      allowed: (binding) => valid.has(binding.sha256),
      ownsChat: (chat, id) => (chat === "child" && id === "owner") || chat === id,
    },
    backend,
  );
  const call = async (name, args, binding = original, authority = owner, check = () => {}) => {
    const service = storage.services().get(name);
    assert.ok(service);
    if (!service.args(args)) throw new PluginRpcError("INVALID_ARGUMENT");
    if (!service.allowed(binding, authority, args)) throw permissionDenied();
    const result = await service.run(
      args,
      { handle: "host-handle", signal: new AbortController().signal, emit: async () => {}, check },
      authority,
      binding,
    );
    assert.equal(service.result(result), true);
    return result;
  };
  return { storage, call, valid };
}
function secure() {
  const values = new Map();
  return {
    values,
    get: async (key, check) => {
      check();
      return values.get(key) ?? null;
    },
    set: async (key, value, check) => {
      check();
      values.set(key, value);
    },
    delete: async (key, check) => {
      check();
      values.delete(key);
    },
  };
}
const global = { scope: "plugin", key: "setting" };
const scoped = { scope: "chat", key: "setting" };

test("private storage persists by opaque lineage, separates chats and supports 16 KiB secure entries without plaintext in SQLite", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jai-plugin-storage-"));
  const file = join(dir, "state.sqlite");
  const backend = secure();
  const canary = "private-credential-canary".padEnd(MAX_SECRET_BYTES, "x");
  try {
    let db = new DatabaseSync(file);
    let f = fixture(db, backend);
    await f.call("storage.set", { ...global, value: { nested: [1, "text"] } });
    await f.call("storage.set", { ...scoped, value: "chat data" });
    await f.call("secrets.set", { ...scoped, value: canary });
    await f.call("secrets.set", { ...global, value: "global secret" });
    assert.deepEqual(await f.call("storage.get", global), { nested: [1, "text"] });
    assert.equal(await f.call("secrets.get", scoped), canary);
    assert.equal(
      await f.call("storage.get", scoped, original, {
        ...owner,
        chatId: "other",
        ownerChatId: "other",
      }),
      null,
    );
    assert.equal(
      await f.call("secrets.get", scoped, original, {
        ...owner,
        chatId: "other",
        ownerChatId: "other",
      }),
      null,
    );
    await assert.rejects(
      f.call("storage.get", scoped, original, { ...owner, ownerChatId: "other" }),
      { code: "PERMISSION_DENIED" },
    );
    await assert.rejects(f.call("secrets.set", { ...global, value: canary + "x" }), {
      code: "INVALID_ARGUMENT",
    });
    assert.equal(
      await f.call("storage.get", global, { ...original, principal: "lineage-replacement" }),
      null,
    );
    assert.equal(
      await f.call("secrets.get", global, { ...original, principal: "lineage-replacement" }),
      null,
    );
    db.close();
    assert.equal(readFileSync(file).includes(Buffer.from("private-credential-canary")), false);
    assert.equal(readFileSync(file).includes(Buffer.from("global secret")), false);
    db = new DatabaseSync(file);
    f = fixture(db, backend);
    const updated = { ...original, sha256: "b".repeat(64) };
    await assert.rejects(f.call("secrets.get", global, updated), { code: "PERMISSION_DENIED" });
    f.valid.add(updated.sha256);
    assert.equal(await f.call("secrets.get", scoped, updated), canary);
    f.valid.delete(original.sha256);
    await assert.rejects(f.call("storage.get", global, original), { code: "PERMISSION_DENIED" });
    assert.equal(await f.call("storage.get", scoped, updated), "chat data");
    await f.storage.deleteChat("owner");
    await assert.rejects(f.call("storage.get", scoped, updated), { code: "PERMISSION_DENIED" });
    assert.equal(backend.values.size, 1);
    await f.storage.deleteLineage(original.id, original.principal);
    assert.equal(backend.values.size, 0);
    await assert.rejects(
      f.call("storage.get", global, updated, { ...owner, chatId: "new", ownerChatId: "new" }),
      { code: "PERMISSION_DENIED" },
    );
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("revocation after async preparation blocks a mutation at the injected backend boundary; unavailable backend reveals no secrets", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    let unblock;
    let ready;
    const began = new Promise((resolve) => {
      ready = resolve;
    });
    const backend = secure();
    const originalSet = backend.set;
    backend.set = async (key, value, check) => {
      await new Promise((resolve) => {
        unblock = resolve;
        ready();
      });
      return originalSet(key, value, check);
    };
    const f = fixture(db, backend);
    const mutation = f.call("secrets.set", { ...global, value: "canary" });
    await began;
    f.valid.clear();
    unblock();
    await assert.rejects(mutation, { code: "PERMISSION_DENIED" });
    assert.equal(backend.values.size, 0);
    const noStore = fixture(db);
    await assert.rejects(noStore.call("secrets.get", global), { code: "CAPABILITY_UNAVAILABLE" });
    const bad = fixture(db, {
      ...backend,
      get: async () => {
        throw new Error("private secret canary");
      },
    });
    await assert.rejects(
      bad.call("secrets.get", global),
      (error) => error.code === "CAPABILITY_UNAVAILABLE" && !error.message.includes("canary"),
    );
  } finally {
    db.close();
  }
});

test("interrupted protected-store mutation reports unknown and keeps enough host metadata to purge later", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const backend = secure();
    let finish;
    let started;
    const entered = new Promise((resolve) => {
      started = resolve;
    });
    const originalSet = backend.set;
    backend.set = async (key, value, check) => {
      await originalSet(key, value, check);
      await new Promise((resolve) => {
        finish = resolve;
        started();
      });
    };
    const f = fixture(db, backend);
    const writing = f.call("secrets.set", { ...global, value: "uncertain secret" });
    await entered;
    f.valid.clear();
    const deleteOperation = f.storage.deleteLineage(original.id, original.principal);
    finish();
    await assert.rejects(writing, { code: "OUTCOME_UNKNOWN" });
    await deleteOperation;
    assert.equal(backend.values.size, 0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM plugin_protected_keys").get().n, 0);
  } finally {
    db.close();
  }
});

test("a plugin's own keys need no chat and no permission; any other plugin and any other scope gets nothing", async () => {
  const db = new DatabaseSync(":memory:");
  const backend = secure();
  const { storage, call } = fixture(db, backend);
  const settings = { chatId: "", ownerChatId: "", turnId: "settings", permissions: new Set() };
  assert.deepEqual([...storage.base().keys()], ["secrets.get", "secrets.set", "secrets.delete"]);
  await call("secrets.set", { key: "api-key", value: "mine" }, original, settings);
  assert.equal(
    await call("secrets.get", { scope: "plugin", key: "api-key" }, original, settings),
    "mine",
  );
  for (const other of [{ principal: "lineage-2" }, { id: "vendor/other" }])
    assert.equal(
      await call("secrets.get", { key: "api-key" }, { ...original, ...other }, settings),
      null,
    );
  await assert.rejects(call("secrets.get", { scope: "chat", key: "api-key" }, original, settings), {
    code: "PERMISSION_DENIED",
  });
  await assert.rejects(call("secrets.get", { key: "api-key", chat: "owner" }, original, settings), {
    code: "INVALID_ARGUMENT",
  });
  // The person's form and the plugin use the same key.
  assert.equal(await storage.key(original, "api-key", () => {}), "mine");
  await storage.setKey(original, "api-key", "typed", () => {});
  assert.equal(await call("secrets.get", { key: "api-key" }, original, settings), "typed");
  await storage.setKey(original, "api-key", null, () => {});
  assert.equal(backend.values.size, 0);
  await storage.deleteLineage(original.id, original.principal);
  await assert.rejects(call("secrets.set", { key: "api-key", value: "x" }, original, settings), {
    code: "PERMISSION_DENIED",
  });
  db.close();
});

test("a key an older JAI kept elsewhere is moved once, and a stop at any point loses nothing", async () => {
  const keys = oldKeys;
  // Every step of the store fails once, in turn, as if JAI stopped there. The next start finishes the move.
  for (let stopAt = 1; ; stopAt++) {
    const db = new DatabaseSync(":memory:");
    const backend = secure();
    backend.values.set(from, "old key");
    let step = 0;
    const stopping = Object.fromEntries(
      ["get", "set", "delete"].map((name) => [
        name,
        async (...args) => {
          if (++step >= stopAt) throw new Error("old key: stopped");
          return backend[name](...args);
        },
      ]),
    );
    await fixture(db, stopping).storage.moveKeys(keys);
    assert.ok([...backend.values.values()].includes("old key"), `lost at step ${stopAt}`);
    const finished = step < stopAt;
    const { storage } = fixture(db, backend);
    // Asked for at once: the move goes first.
    void storage.moveKeys(keys);
    assert.equal(await storage.key(original, "api-key", () => {}), "old key", `step ${stopAt}`);
    assert.equal(backend.values.has(from), false);
    assert.equal(backend.values.size, 1);
    db.close();
    if (finished) {
      assert.equal(stopAt, 5);
      break;
    }
  }
});

const from = "jai.plugin." + "0".repeat(64);
const oldKeys = [{ owner: original, name: "api-key", from }];
/** The store refuses these steps, as a locked Keychain or a full disk does. */
const refusing = (backend, ...steps) => ({
  ...backend,
  ...Object.fromEntries(
    steps.map((name) => [
      name,
      async (key, ...rest) => {
        if (key === from) throw new Error("old key: refused");
        return backend[name](key, ...rest);
      },
    ]),
  ),
});

test("a key typed or removed after a move that failed is not undone by the next start", async () => {
  // The old key can't be read, or it is copied and can't be deleted. Then the person changes the key, in the same session.
  for (const step of ["get", "delete"])
    for (const typed of ["new key", null]) {
      const db = new DatabaseSync(":memory:");
      const backend = secure();
      backend.values.set(from, "old key");
      const first = fixture(db, refusing(backend, step)).storage;
      await first.moveKeys(oldKeys);
      await first.setKey(original, "api-key", "new key", () => {});
      if (!typed) await first.setKey(original, "api-key", null, () => {});
      const { storage } = fixture(db, backend);
      await storage.moveKeys(oldKeys);
      const label = `${step}, ${typed}`;
      assert.equal(await storage.key(original, "api-key", () => {}), typed, label);
      assert.deepEqual([...backend.values.values()], typed ? [typed] : [], label);
      db.close();
    }
});

test("a new key that could not be saved after a move that failed leaves the old one", async () => {
  // The store asks first, as the real one does, and stops before, or right after, it has written.
  for (const written of [false, true]) {
    const db = new DatabaseSync(":memory:");
    const backend = secure();
    backend.values.set(from, "old key");
    const failing = {
      ...refusing(backend, "get"),
      set: async (key, value, check) => {
        check();
        if (written) backend.values.set(key, value);
        throw new Error("no encryption");
      },
    };
    const first = fixture(db, failing).storage;
    await first.moveKeys(oldKeys);
    await assert.rejects(
      first.setKey(original, "api-key", "new key", () => {}),
      { code: "OUTCOME_UNKNOWN" },
    );
    const { storage } = fixture(db, backend);
    await storage.moveKeys(oldKeys);
    const kept = written ? "new key" : "old key";
    assert.equal(await storage.key(original, "api-key", () => {}), kept);
    assert.deepEqual([...backend.values.values()], [kept]);
    // Removed later, it stays removed.
    await storage.setKey(original, "api-key", null, () => {});
    const next = fixture(db, backend).storage;
    await next.moveKeys(oldKeys);
    assert.equal(await next.key(original, "api-key", () => {}), null);
    db.close();
  }
});

test("a copy that reads back wrong is dropped, and the good key stays until a copy is right", async () => {
  const db = new DatabaseSync(":memory:");
  const backend = secure();
  backend.values.set(from, "old key");
  const garbling = { ...backend, set: (key, _value, check) => backend.set(key, "garbled", check) };
  await fixture(db, garbling).storage.moveKeys(oldKeys);
  assert.deepEqual([...backend.values.values()], ["old key"]);
  const { storage } = fixture(db, backend);
  await storage.moveKeys(oldKeys);
  assert.equal(await storage.key(original, "api-key", () => {}), "old key");
  assert.equal(backend.values.size, 1);
  db.close();
});

test("Delete Data finds an old key that could not be moved, or not be deleted after its move", async () => {
  for (const step of ["get", "delete"]) {
    const db = new DatabaseSync(":memory:");
    const backend = secure();
    backend.values.set(from, "old key");
    await fixture(db, refusing(backend, step)).storage.moveKeys(oldKeys);
    await fixture(db, backend).storage.deleteLineage(original.id, original.principal);
    assert.equal(backend.values.size, 0, step);
    db.close();
  }
});
