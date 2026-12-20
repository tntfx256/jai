import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { inspectPlugin } from "../src/archive.ts";
import { acceptDelegation, initializeTrust, keyId } from "../src/trust.ts";
import { fixtureFiles, options, json } from "./fixtures.mjs";

const cli = fileURLToPath(new URL("../../../scripts/plugin-pack.mjs", import.meta.url));

test("production CLI builds reproducible archives and detached delegation signatures from explicit inputs", async () => {
  const root = await mkdtemp(join(tmpdir(), "jai-package-cli-"));
  try {
    const source = join(root, "source");
    await mkdir(source);
    for (const [name, data] of fixtureFiles()) {
      const path = join(source, name);
      await mkdir(join(path, ".."), { recursive: true });
      await writeFile(path, data);
    }
    for (const out of ["first", "second"])
      execFileSync(process.execPath, [cli, "plugin", source, join(root, out), options.apiVersion]);
    const name = "example-context-1.0.0.jaiplugin";
    const bytes = await readFile(join(root, "first", name));
    assert.deepEqual(bytes, await readFile(join(root, "second", name)));
    assert.equal((await inspectPlugin(bytes, options)).manifest.id, "example/context");

    const master = generateKeyPairSync("ed25519");
    const delegate = generateKeyPairSync("ed25519");
    const now = Date.now();
    const keyFile = join(root, "master.pem");
    await writeFile(keyFile, master.privateKey.export({ format: "pem", type: "pkcs8" }), {
      mode: 0o600,
    });
    const document = join(root, "input.json");
    await writeFile(
      document,
      json({
        format: 1,
        root: keyId(master.publicKey),
        epoch: 1,
        key: delegate.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
        keyId: keyId(delegate.publicKey),
        scope: ["index", "revocations"],
        revokedKeyIds: [],
        issuedAt: new Date(now - 1000).toISOString(),
        expiresAt: new Date(now + 60_000).toISOString(),
      }),
    );
    const output = join(root, "signed");
    execFileSync(process.execPath, [cli, "delegation", document, output, keyFile]);
    const signed = {
      bytes: await readFile(join(output, "delegation.json")),
      signature: await readFile(join(output, "delegation.sig")),
    };
    assert.equal(
      acceptDelegation(master.publicKey, initializeTrust(master.publicKey), signed, now).delegation
        .keyId,
      keyId(delegate.publicKey),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
