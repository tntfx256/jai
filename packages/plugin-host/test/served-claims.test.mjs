import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";
import { unservedReason } from "../src/served-claims.ts";

const root = new URL("../../../plugins/jai/", import.meta.url);
const claim = (kinds, choices = [], id = "example/plugin") => ({
  id,
  kinds,
  choices,
  operations: [],
});

test("JAI can serve every part of each of its own plugins", async () => {
  let checked = 0;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const raw = JSON.parse(await readFile(new URL(entry.name + "/plugin.json", root), "utf8"));
    const manifest = raw.extensions["io.tntfx.jai"];
    assert.equal(unservedReason(manifest), null, manifest.id);
    checked++;
  }
  assert.ok(checked >= 17);
});

test("a part JAI would never use has a stated reason", () => {
  for (const [manifest, reason] of [
    [claim(["tool"]), /adds a tool/],
    [claim(["organizer"]), /planner\.read and planner\.change/],
    [claim(["tool"], [{ kind: "tool", tag: "tavily@1" }]), /adds a tool/],
    [claim(["listener"]), /"listener" part/],
    [claim(["channel"]), /"channel" part/],
    [claim(["ui"]), /"ui" part/],
    [claim(["router"], [{ kind: "router", tag: "mine@1" }]), /no router interface named "mine@1"/],
    [claim(["skills"], [{ kind: "skills", tag: "mine@1" }]), /no skills interface/],
    [claim(["memory"], [{ kind: "memory", tag: "mine@1" }]), /no memory interface/],
    [claim(["logs"], [{ kind: "logs", tag: "mine@1" }]), /no logs interface/],
    [claim(["skills"]), /does not say which skills interface/],
    [claim(["instructions"], [{ kind: "instructions", tag: "codex@1" }]), /only in JAI's own/],
  ])
    assert.match(unservedReason(manifest), reason);
});

test("a custom Context tag and the open interfaces are accepted", () => {
  for (const manifest of [
    claim(["context"], [{ kind: "context", tag: "mine@1" }]),
    claim(["skills"], [{ kind: "skills", tag: "workspace@2" }]),
    claim(["instructions"], [{ kind: "instructions", tag: "jai@1" }]),
    claim(["provider"]),
  ])
    assert.equal(unservedReason(manifest), null);
});
