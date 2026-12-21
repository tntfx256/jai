import assert from "node:assert/strict";
import test from "node:test";
import { InstallIntents } from "../src/plugin-install-intents.ts";
import { parseInstallLink, installLink } from "@jai/plugin-api/marketplace-links";

test("deep links accept only canonical plugin and pack intents, rejecting traversal and URL smuggling", () => {
  assert.deepEqual(parseInstallLink("jai://install/jai/context"), {
    kind: "plugin",
    id: "jai/context",
  });
  assert.equal(installLink({ kind: "pack", id: "jai/starter" }), "jai://install-pack/jai/starter");
  for (const value of [
    "jai://install/jai/../context",
    "jai://install/jai/%2e%2e",
    "jai://install/jai/context?x=1",
    "jai://install/jai/context#x",
    "jai://install@evil/jai/context",
    "JAI://install/jai/context",
    "jai://install/jai/Context",
    "https://install/jai/context",
    "jai://install/jai/context\n",
  ])
    assert.equal(parseInstallLink(value), null, value);
});

test("cold arrivals are bounded, deduplicated, catalog checked and replay only to a new trusted renderer until the sheet closes", () => {
  const queue = new InstallIntents();
  assert.equal(queue.offer("jai://install/jai/context"), true);
  assert.equal(queue.offer("jai://install/jai/context"), true);
  assert.equal(queue.offer("jai://install-pack/jai/starter"), true);
  assert.equal(
    queue.next("old", () => true),
    null,
  );
  queue.ready("first");
  const first = queue.next("first", () => true);
  assert.equal(first.id, "jai/context");
  assert.equal(
    queue.next("first", () => true),
    null,
  );
  queue.detach("first");
  queue.ready("reload");
  assert.deepEqual(
    queue.next("reload", () => true),
    first,
  );
  assert.equal(queue.acknowledge("first", first.requestId), false);
  assert.equal(queue.acknowledge("reload", first.requestId), true);
  assert.equal(
    queue.next("reload", (intent) => intent.id !== "jai/starter"),
    null,
  );
  for (let i = 0; i < 16; i++) assert.equal(queue.offer(`jai://install/example/item${i}`), true);
  assert.equal(queue.offer("jai://install/example/overflow"), false);
});
