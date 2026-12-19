// What the aliases do, against Node's own modules wherever Node can answer: the aliases are the phone's, Node's are the reference.
import { test } from "node:test";
import assert from "node:assert/strict";
import nodeCrypto from "node:crypto";
import nodePath from "node:path";
import nodeNet from "node:net";
import nodeOs from "node:os";
import nodeZlib from "node:zlib";
import { setTimeout as nodeWait } from "node:timers/promises";
import { fileURLToPath as nodeFileURLToPath } from "node:url";
import * as path from "../src/node/path.ts";
import * as net from "../src/node/net.ts";
import * as crypto from "../src/node/crypto.ts";
import * as zlib from "../src/node/zlib.ts";
import * as url from "../src/node/url.ts";
import * as os from "../src/node/os.ts";
import { setTimeout as wait } from "../src/node/timers-promises.ts";
import * as util from "../src/node/util.ts";
import * as events from "../src/node/events.ts";
import * as child from "../src/node/child_process.ts";
import * as fs from "../src/node/fs.ts";
import * as fsp from "../src/node/fs-promises.ts";
import * as http from "../src/node/http.ts";
import { setNative } from "../src/node/native.ts";
import { Buffer } from "../src/node/buffer.ts";
import { process as phoneProcess } from "../src/node/process.ts";
import { initSqlite, DatabaseSync, removeSqliteDatabase } from "../src/node/sqlite.ts";

test("path: the names the code uses give Node's answers", () => {
  const cases = [
    ["join", ["/a", "b", "../c", "d.txt"]],
    ["resolve", ["/a/b", "../c", "./d"]],
    ["relative", ["/a/b/c", "/a/d"]],
    ["dirname", ["/a/b/c.txt"]],
    ["basename", ["/a/b/c.txt", ".txt"]],
    ["extname", ["x/y.tar.gz"]],
    ["isAbsolute", ["/x"]],
    ["isAbsolute", ["x"]],
  ];
  for (const [name, args] of cases)
    assert.equal(path[name](...args), nodePath[name](...args), name);
  assert.equal(path.sep, nodePath.sep);
});

test("zlib.crc32 is Node's, for text and bytes and with a seed", () => {
  for (const data of ["", "a", "hello phone", new Uint8Array([0, 255, 1, 2, 3])]) {
    assert.equal(zlib.crc32(data), nodeZlib.crc32(data));
    assert.equal(zlib.crc32(data, 123), nodeZlib.crc32(data, 123));
  }
});

test("url.fileURLToPath is Node's for a file URL, and refuses another scheme", () => {
  for (const u of ["file:///a/b%20c.txt", new URL("file:///x/y")])
    assert.equal(url.fileURLToPath(u), nodeFileURLToPath(u));
  // A Worker's `import.meta.url` is not a file: URL, and the engine's modules make paths from it as they load.
  assert.equal(url.fileURLToPath("capacitor://localhost/worker.js"), "/worker.js");
});

test("os supplies the four names the code reads", () => {
  for (const name of ["homedir", "tmpdir", "type", "release"]) {
    assert.equal(typeof os[name](), "string");
    assert.equal(typeof nodeOs[name](), "string");
  }
});

test("util.promisify passes a value and an error", async () => {
  const ok = util.promisify((a, cb) => cb(null, a + 1));
  assert.equal(await ok(1), 2);
  const bad = util.promisify((cb) => cb(new Error("no")));
  await assert.rejects(bad(), /no/);
});

test("events: an emitter, and once() waits for the event", async () => {
  const emitter = new events.EventEmitter();
  setTimeout(() => emitter.emit("go", 7), 1);
  assert.deepEqual(await events.once(emitter, "go"), [7]);
});

test("child_process says a phone starts no programs", () => {
  for (const name of ["spawn", "execFile"])
    assert.throws(() => child[name]("ls"), /Not on this device/);
});

test("the synchronous file calls find nothing, and are counted", () => {
  fs.fsCalls.clear();
  assert.equal(fs.existsSync("/x"), false);
  assert.throws(() => fs.readFileSync("/x"), { code: "ENOENT" });
  assert.throws(() => fs.mkdirSync("/x"), { code: "ENOENT" });
  assert.equal(fs.fsCalls.get("readFileSync"), 1);
  assert.equal(fs.promises, fsp.default);
});

test("fs/promises keeps what the accounts' code writes, in memory", async () => {
  fsp.resetFiles();
  await fsp.mkdir("/accounts", { recursive: true });
  await assert.rejects(fsp.mkdir("/accounts"), { code: "EEXIST" });
  await fsp.writeFile("/accounts/a.json.tmp", '{"a":1}');
  await assert.rejects(fsp.writeFile("/accounts/a.json.tmp", "x", { flag: "wx" }), {
    code: "EEXIST",
  });
  await fsp.rename("/accounts/a.json.tmp", "/accounts/a.json");
  assert.equal(await fsp.readFile("/accounts/a.json"), '{"a":1}');
  assert.equal(typeof (await fsp.stat("/accounts/a.json")).mtimeMs, "number");
  await assert.rejects(fsp.readFile("/accounts/a.json.tmp"), { code: "ENOENT" });
  await fsp.rename("/accounts", "/moved");
  assert.equal(await fsp.readFile("/moved/a.json"), '{"a":1}');
  await fsp.rm("/moved", { recursive: true });
  await assert.rejects(fsp.stat("/moved/a.json"), { code: "ENOENT" });
  await fsp.rm("/nothing", { force: true });
  await assert.rejects(fsp.rm("/nothing"), { code: "ENOENT" });
});

test("net.isIP is Node's on a table of addresses", () => {
  const table = [
    "1.2.3.4",
    "0.0.0.0",
    "255.255.255.255",
    "256.1.1.1",
    "1.2.3",
    "1.2.3.4.5",
    "01.2.3.4",
    "a.b.c.d",
    "",
    "::",
    "::1",
    "2001:db8::1",
    "fe80::1",
    "fe80::1%eth0",
    "::ffff:1.2.3.4",
    "1:2:3:4:5:6:7:8",
    "1:2:3:4:5:6:7:8:9",
    "1::2::3",
    ":::",
    "12345::1",
    "g::1",
    "example.com",
    "[::1]",
    "64:ff9b::1.2.3.4",
  ];
  for (const text of table) assert.equal(net.isIP(text), nodeNet.isIP(text), JSON.stringify(text));
});

test("net.BlockList answers as Node's does, for the rules web-url.ts adds and a table of addresses", () => {
  const rules4 = [
    ["0.0.0.0", 8],
    ["10.0.0.0", 8],
    ["100.64.0.0", 10],
    ["127.0.0.0", 8],
    ["169.254.0.0", 16],
    ["172.16.0.0", 12],
    ["192.168.0.0", 16],
    ["224.0.0.0", 4],
    ["240.0.0.0", 4],
  ];
  const rules6 = [
    ["::ffff:0:0", 96],
    ["64:ff9b::", 96],
    ["100::", 64],
    ["2001::", 23],
    ["2001:db8::", 32],
    ["fc00::", 7],
    ["fe80::", 10],
    ["ff00::", 8],
  ];
  const make = (BlockList) => {
    const list = new BlockList();
    for (const [a, b] of rules4) list.addSubnet(a, b, "ipv4");
    for (const [a, b] of rules6) list.addSubnet(a, b, "ipv6");
    list.addAddress("8.8.4.4", "ipv4");
    list.addRange("203.0.113.5", "203.0.113.9", "ipv4");
    return list;
  };
  const mine = make(net.BlockList);
  const real = make(nodeNet.BlockList);
  const v4 = [
    "8.8.8.8",
    "8.8.4.4",
    "10.1.2.3",
    "11.0.0.1",
    "100.64.0.1",
    "100.128.0.1",
    "127.0.0.1",
    "169.254.1.1",
    "172.15.0.1",
    "172.16.0.1",
    "172.31.255.255",
    "172.32.0.1",
    "192.168.5.5",
    "192.167.0.1",
    "203.0.113.4",
    "203.0.113.5",
    "203.0.113.9",
    "203.0.113.10",
    "224.0.0.1",
    "239.1.1.1",
    "240.0.0.1",
    "255.255.255.255",
    "1.1.1.1",
    "0.1.2.3",
  ];
  const v6 = [
    "::1",
    "::",
    "2606:4700::1111",
    "2001:db8::1",
    "2001:200::1",
    "2002::1",
    "fc00::1",
    "fd12::1",
    "fe80::1",
    "febf::1",
    "fec0::1",
    "ff02::1",
    "::ffff:10.0.0.1",
    "::ffff:8.8.8.8",
    "64:ff9b::1",
    "100::1",
    "2a00:1450::1",
  ];
  for (const a of v4) assert.equal(mine.check(a, "ipv4"), real.check(a, "ipv4"), `ipv4 ${a}`);
  for (const a of v6) assert.equal(mine.check(a, "ipv6"), real.check(a, "ipv6"), `ipv6 ${a}`);
  assert.throws(() => mine.addSubnet("10.0.0.0", 33, "ipv4"), TypeError);
});

test("crypto hashes, hmacs, random and the constant-time compare agree with Node's", () => {
  for (const algorithm of ["sha1", "md5", "sha256", "sha512"]) {
    for (const data of ["", "hello phone", "é ü 你好"]) {
      for (const encoding of ["hex", "base64"])
        assert.equal(
          crypto.createHash(algorithm).update(data).digest(encoding),
          nodeCrypto.createHash(algorithm).update(data).digest(encoding),
        );
      assert.deepEqual(
        new Uint8Array(crypto.createHash(algorithm).update(data).digest()),
        new Uint8Array(nodeCrypto.createHash(algorithm).update(data).digest()),
      );
    }
  }
  assert.equal(
    crypto.createHash("sha256").update("a").update("b").digest("hex"),
    nodeCrypto.createHash("sha256").update("ab").digest("hex"),
  );
  assert.equal(
    crypto.createHmac("sha256", "key").update("msg").digest("hex"),
    nodeCrypto.createHmac("sha256", "key").update("msg").digest("hex"),
  );
  assert.throws(() => crypto.createHash("nope"), /not supported/);
  assert.match(crypto.randomUUID(), /^[0-9a-f-]{36}$/);
  assert.equal(crypto.randomBytes(16).length, 16);
  assert.equal(crypto.timingSafeEqual(Buffer.from("abc"), Buffer.from("abc")), true);
  assert.equal(crypto.timingSafeEqual(Buffer.from("abc"), Buffer.from("abd")), false);
  assert.throws(() => crypto.timingSafeEqual(Buffer.from("a"), Buffer.from("ab")), {
    code: "ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH",
  });
});

test("the alias's signature check is not here: the engine's Node default throws, and the host passes crypto.subtle's", () => {
  assert.throws(() => crypto.createPublicKey({ key: {}, format: "jwk" }), /crypto\.subtle/);
  assert.throws(
    () => crypto.verify("sha256", Buffer.from("x"), {}, Buffer.from("y")),
    /crypto\.subtle/,
  );
});

test("Buffer knows base64url, and the process says nothing is running", () => {
  const text = Buffer.from([251, 255, 254, 253]).toString("base64url");
  assert.equal(
    text,
    Buffer.from([251, 255, 254, 253])
      .toString("base64")
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replaceAll("=", ""),
  );
  assert.deepEqual([...Buffer.from(text, "base64url")], [251, 255, 254, 253]);
  assert.equal(phoneProcess.cwd(), "/");
  assert.throws(() => phoneProcess.kill(), /Not on this device/);
});

test("http: a loopback server answers a request the native side hands over", async () => {
  const handlers = new Map();
  const calls = [];
  setNative({
    on: (name, handler) => handlers.set(name, handler),
    call: async (method, args) => {
      calls.push([method, args]);
      return method === "listen" ? { server: "s1", port: 4242 } : {};
    },
  });
  const server = http.createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(`<p>${request.url}</p>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  assert.equal(server.address().port, 4242);
  handlers.get("loopback")({ server: "s1", request: "r1", method: "GET", url: "/?code=1" });
  assert.deepEqual(calls.at(-1), [
    "respond",
    { request: "r1", status: 200, type: "text/html", body: "<p>/?code=1</p>" },
  ]);
  server.close();
  assert.deepEqual(calls.at(-1), ["stopListening", { server: "s1" }]);
  setNative(undefined);
});

test("sqlite: the node:sqlite calls the engine makes, with full-text search", async () => {
  await initSqlite();
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, name TEXT, blob BLOB)");
  assert.equal(db.isTransaction, false);
  const insert = db.prepare("INSERT INTO t(name, blob) VALUES(?, ?)");
  assert.deepEqual(insert.run("a", new Uint8Array([1, 2])), { changes: 1, lastInsertRowid: 1 });
  insert.run("b", null);
  assert.deepEqual(db.prepare("SELECT id, name FROM t ORDER BY id").all(), [
    { id: 1, name: "a" },
    { id: 2, name: "b" },
  ]);
  assert.deepEqual(db.prepare("SELECT name FROM t WHERE id = :id").get({ id: 2 }), { name: "b" });
  assert.equal(db.prepare("SELECT name FROM t WHERE id = ?").get(99), undefined);
  assert.deepEqual([...db.prepare("SELECT blob FROM t WHERE id = 1").get().blob], [1, 2]);
  db.exec("BEGIN");
  assert.equal(db.isTransaction, true);
  db.exec("ROLLBACK");
  assert.throws(() => db.prepare("SELEKT nothing"), /syntax error/);
  assert.throws(() => insert.run(undefined, null), TypeError);
  db.exec("CREATE VIRTUAL TABLE docs USING fts5(text)");
  db.prepare("INSERT INTO docs(text) VALUES(?)").run("the ferry leaves at ten");
  db.prepare("INSERT INTO docs(text) VALUES(?)").run("lunch at the cistern");
  assert.equal(db.prepare("SELECT count(*) AS n FROM docs WHERE docs MATCH ?").get("ferry").n, 1);
  db.close();
  assert.equal(db.isOpen, false);
});

test("sqlite: a file opened again after it was closed is the same database", async () => {
  await initSqlite();
  const first = new DatabaseSync("/data/chats.sqlite");
  first.exec("CREATE TABLE kept(v TEXT)");
  first.prepare("INSERT INTO kept VALUES(?)").run("still here");
  first.close();
  const again = new DatabaseSync("/data/chats.sqlite");
  assert.deepEqual(again.prepare("SELECT v FROM kept").all(), [{ v: "still here" }]);
  again.close();
});

test("timingSafeEqual wants buffers, as Node does", () => {
  assert.throws(() => crypto.timingSafeEqual("ab", "cd"), { code: "ERR_INVALID_ARG_TYPE" });
});

test("Buffer.from(buffer, 'base64url') ignores the encoding, as Node does", () => {
  assert.deepEqual([...Buffer.from(Buffer.from([1, 2, 3]), "base64url")], [1, 2, 3]);
});

test("fs/promises keeps bytes as the text they decode to", async () => {
  fsp.resetFiles();
  await fsp.writeFile("/b.json", new TextEncoder().encode('{"k":1}'));
  assert.equal(await fsp.readFile("/b.json"), '{"k":1}');
});

test("sqlite: starting it again drops what an earlier start kept, and a file made again is whole", async () => {
  await initSqlite();
  const old = new DatabaseSync("/again.sqlite");
  old.exec("CREATE TABLE t(v)");
  old.close();
  await initSqlite();
  const fresh = new DatabaseSync("/again.sqlite");
  fresh.exec("CREATE TABLE t(v)");
  fresh.prepare("INSERT INTO t VALUES(?)").run(1);
  fresh.close();
  const reopened = new DatabaseSync("/again.sqlite");
  assert.deepEqual(reopened.prepare("SELECT v FROM t").all(), [{ v: 1 }]);
  reopened.close();
});

test("timers/promises setTimeout resolves with its value, takes ref, and rejects as Node's does when aborted", async () => {
  for (const sleep of [wait, nodeWait]) {
    assert.equal(await sleep(1, "late", { ref: false }), "late");
    assert.equal(await sleep(1), undefined);
    const controller = new AbortController();
    const pending = sleep(5000, "never", { signal: controller.signal });
    controller.abort(new Error("because"));
    await assert.rejects(pending, (error) => {
      assert.equal(error.name, "AbortError");
      assert.equal(error.code, "ABORT_ERR");
      return true;
    });
    // Already aborted: it does not start.
    await assert.rejects(sleep(5000, 1, { signal: AbortSignal.abort() }), { name: "AbortError" });
  }
});

test("sqlite: removing a database deletes that file and no other", async () => {
  await initSqlite();
  for (const name of ["/erase-me.sqlite", "/keep-me.sqlite"]) {
    const db = new DatabaseSync(name);
    db.exec("CREATE TABLE t(x)");
    db.exec("INSERT INTO t VALUES (1)");
    db.close();
  }
  assert.equal(await removeSqliteDatabase("/erase-me.sqlite"), 1);
  const gone = new DatabaseSync("/erase-me.sqlite");
  assert.throws(() => gone.prepare("SELECT x FROM t"), /no such table/);
  const kept = new DatabaseSync("/keep-me.sqlite");
  assert.equal(kept.prepare("SELECT x FROM t").get().x, 1);
  assert.equal(await removeSqliteDatabase("/never-written.sqlite"), 0);
});
