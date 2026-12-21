import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync } from "node:crypto";
import { keyId } from "../../plugin-store/src/trust.ts";
import { buildProvider } from "../../../plugins/jai/build-provider.mjs";
import { officialPacks } from "../../../plugins/jai/official-packs.mjs";
import { parsePack } from "../../plugin-store/src/pack.ts";

const choices = {
  context: ["context", "jai@1"],
  instructions: ["instructions", "jai@1"],
  logger: ["logs", "file@1"],
  memory: ["memory", "learned@4"],
  web: ["tool", "tavily@1"],
  planner: null,
  skills: ["skills", "workspace@2"],
  files: ["tool", "mac-files@1"],
  images: ["tool", "mac-images@1"],
  browser: ["tool", "jai-browser@1"],
  bash: ["tool", "mac-bash@2"],
  router: ["router", "cards@1"],
};

test("the prescribed packs pin exactly seven and twelve independently supplied plugin entries", () => {
  const { publicKey } = generateKeyPairSync("ed25519");
  const identity = {
    publisherId: "jai",
    lineageId: "fixture",
    policy: "ed25519",
    keyId: keyId(publicKey),
    publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
  const entries = Object.entries(choices).map(([name, choice], i) => {
    const id = `jai/${name}`;
    return {
      entry: {
        id,
        kind: "plugin",
        version: "1.0.0",
        sha256: i.toString(16).padStart(64, "0"),
        identity,
      },
      manifest: {
        id,
        version: "1.0.0",
        choices: choice ? [{ kind: choice[0], tag: choice[1] }] : [],
        settings: [],
      },
    };
  });
  const [starter, pro] = officialPacks(entries);
  assert.deepEqual(starter.bytes, officialPacks(entries)[0].bytes);
  assert.deepEqual(
    parsePack(starter.bytes).members.map((m) => m.id),
    entries.slice(0, 7).map(({ entry }) => entry.id),
  );
  assert.deepEqual(
    parsePack(pro.bytes).members.map((m) => m.id),
    entries.map(({ entry }) => entry.id),
  );
  assert.deepEqual(pro.pack.members.slice(0, 7), starter.pack.members);
  assert.equal(
    starter.pack.choices.some(({ kind }) => kind === "router"),
    false,
  );
  assert.equal(
    pro.pack.choices.some(({ kind, tag }) => kind === "router" && tag === "cards@1"),
    true,
  );
  assert.deepEqual(pro.pack.settings, []);
  assert.throws(() => officialPacks(entries.slice(0, -1)), /Expected one exact/);
  assert.throws(() => officialPacks([...entries, entries[0]]), /Expected one exact/);
  assert.throws(
    () =>
      officialPacks(
        entries.map((item) =>
          item.entry.id === "jai/memory"
            ? { ...item, manifest: { ...item.manifest, choices: [] } }
            : item,
        ),
      ),
    /choice is not declared/,
  );
});

test("all three public Models packages reproduce byte-identically with source inventory and notices", async () => {
  for (const name of ["chatgpt", "openrouter", "orcarouter"]) {
    const first = await buildProvider(name);
    assert.deepEqual((await buildProvider(name)).bytes, first.bytes);
    assert.equal(first.inspected.manifest.id, `jai/${name}`);
    assert.ok(first.inspected.inventory.some(({ path }) => path === "LICENSE"));
    assert.ok(first.inspected.inventory.some(({ path }) => path === "NOTICE"));
  }
});
