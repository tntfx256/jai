import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { prepareIsolatedWake } from "./fixtures/isolated-wake-build.mjs";

test("isolated wake sources use unique fork, daemon, event owner and plist identities", async (t) => {
  const first = await prepareIsolatedWake();
  const second = await prepareIsolatedWake();
  t.after(() =>
    Promise.all([first, second].map(({ dir }) => rm(dir, { recursive: true, force: true }))),
  );
  assert.notEqual(first.service, second.service);
  assert.notEqual(first.bundle, second.bundle);
  assert.equal(first.owner, first.service);
  const protocol = await readFile(path.join(first.dir, "WakeProtocol.swift"), "utf8");
  const client = await readFile(path.join(first.dir, "client.swift"), "utf8");
  const plist = await readFile(path.join(first.dir, `${first.service}.plist`), "utf8");
  assert.match(protocol, new RegExp(`let wakeServiceName = "${first.service}"`));
  assert.match(protocol, new RegExp(`let wakeEventOwner = "${first.owner}"`));
  assert.ok(client.includes(`Bundle.main.bundleIdentifier == "${first.bundle}"`));
  assert.ok(plist.includes(`<string>${first.service}</string>`));
  assert.ok(plist.includes(`<string>${first.bundle}</string>`));
});
