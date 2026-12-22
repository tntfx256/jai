// Operator tool: move the Marketplace to a new index key before the delegation expires.
// It signs locally and deploys nothing. See docs/public/developers/rotate-catalog-key.md.
// Usage: node scripts/rotate-catalog-key.mjs <master.pem> <catalog-dir> <new-key-dir> <new-output-dir>
//        [--days 30] [--offline]
// --offline skips the check that the input equals what the live site serves (rehearsals only).
import assert from "node:assert/strict";
import { createPrivateKey, createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, lstat, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { metadataPath } from "../packages/plugin-api/src/marketplace-paths.ts";
import { digest, parseJson } from "../packages/plugin-store/src/json.ts";
import {
  initializeTrust,
  keyId,
  publicKey,
  signDocument,
  signedMessage,
  validateMetadata,
} from "../packages/plugin-store/src/trust.ts";
import { acceptMarketplaceMetadata } from "../packages/plugin-store/src/verify.ts";

const ORIGIN = "https://jai.tntfx.io";
const KINDS = ["delegation", "revocations", "index"];
const DAY = 86_400_000;
const USAGE =
  "Usage: rotate-catalog-key.mjs <master.pem> <catalog-dir> <new-key-dir> <new-output-dir> [--days 30] [--offline]";

const file = (catalog, kind, extension) => join(catalog, metadataPath(kind, extension).slice(1));

/** The six signed files must be exactly what installed apps can download now. */
export async function assertMatchesLive(origin, catalog, fetcher = fetch) {
  for (const kind of KINDS)
    for (const extension of ["json", "sig"]) {
      const path = metadataPath(kind, extension);
      const response = await fetcher(new URL(path, origin), {
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
      const local = await readFile(file(catalog, kind, extension));
      if (!response.ok || !Buffer.from(await response.arrayBuffer()).equals(local))
        throw new Error(`${path} differs from the live site. Start from the deployed catalog.`);
    }
}

async function privatePem(path) {
  const info = await lstat(path);
  if (!info.isFile() || (info.mode & 0o077) !== 0)
    throw new Error("The master key must be a regular file that only you can read (chmod 600).");
  return createPrivateKey(await readFile(path));
}

/** A path that does not exist yet, with every symlink above it resolved. */
async function newPath(path) {
  const full = resolve(path);
  if (await lstat(full).catch(() => null)) throw new Error(`Already exists: ${full}`);
  return join(await realpath(dirname(full)), basename(full));
}

function contains(parent, child) {
  const path = relative(parent, child);
  return path === "" || (path !== ".." && !path.startsWith(".." + sep));
}

function inGitTree(path) {
  for (let current = path; ; current = dirname(current)) {
    if (existsSync(join(current, ".git"))) return true;
    if (current === dirname(current)) return false;
  }
}

export async function rotate({ master, catalog, keyDir, output, days, origin }) {
  if (!Number.isInteger(days) || days < 1 || days > 366)
    throw new Error("--days must be a whole number from 1 to 366.");
  const input = await realpath(catalog);
  const keys = await newPath(keyDir);
  const out = await newPath(output);
  const staging = await newPath(out + ".partial");
  for (const [a, b] of [
    [input, keys],
    [input, out],
    [keys, out],
  ])
    if (contains(a, b) || contains(b, a))
      throw new Error("The catalog, key and output directories must be separate.");
  if (inGitTree(keys)) throw new Error("Private keys must stay outside every Git repository.");

  const rootPublic = createPublicKey(await readFile(join(input, "root-public.pem")));
  const masterKey = await privatePem(master);
  const rootId = keyId(rootPublic);
  if (keyId(masterKey) !== rootId)
    throw new Error("This is not the master key of the catalog's root-public.pem.");

  if (origin) await assertMatchesLive(origin, input);

  const current = {};
  const values = {};
  for (const kind of KINDS) {
    const bytes = await readFile(file(input, kind, "json"));
    const signature = await readFile(file(input, kind, "sig"));
    current[kind] = { bytes, signature };
    values[kind] = parseJson(bytes, 4 * 1024 * 1024);
  }
  // Signatures are checked without the clock, so an expired set can still be replaced.
  const oldDelegate = publicKey(values.delegation.key);
  for (const kind of KINDS) {
    const signer = kind === "delegation" ? rootPublic : oldDelegate;
    const message = signedMessage(kind, current[kind].bytes);
    if (!verify(null, message, signer, current[kind].signature))
      throw new Error(`The current ${kind} signature is invalid.`);
  }
  if (values.delegation.root !== rootId) throw new Error("The delegation names another root.");

  const now = Date.now();
  const dates = (lifetime) => ({
    issuedAt: new Date(now - 1000).toISOString(),
    expiresAt: new Date(now - 1000 + lifetime * DAY).toISOString(),
  });
  const epoch = values.delegation.epoch + 1;
  const { publicKey: delegatePublic, privateKey: delegatePrivate } = generateKeyPairSync("ed25519");
  const retired = [...new Set([...values.delegation.revokedKeyIds, values.delegation.keyId])];
  // Apps apply retired key IDs to publishers too, so this would disable installed plugins.
  if (values.index.entries.some((entry) => retired.includes(entry.identity.keyId)))
    throw new Error("A retired index key also signs a catalog package. Do not continue.");

  const sign = (kind, value, key) => {
    const bytes = Buffer.from(JSON.stringify(value));
    validateMetadata(kind, bytes, now);
    return { ...signDocument(kind, bytes, key), value };
  };
  const delegation = sign(
    "delegation",
    {
      ...values.delegation,
      epoch,
      key: delegatePublic.export({ format: "der", type: "spki" }).toString("base64"),
      keyId: keyId(delegatePublic),
      revokedKeyIds: retired,
      ...dates(days),
    },
    masterKey,
  );
  const revocations = sign(
    "revocations",
    {
      ...values.revocations,
      epoch,
      sequence: values.revocations.sequence + 1,
      ...dates(7),
    },
    delegatePrivate,
  );
  const index = sign(
    "index",
    {
      ...values.index,
      epoch,
      sequence: values.index.sequence + 1,
      revocations: {
        epoch,
        sequence: revocations.value.sequence,
        sha256: digest(revocations.bytes),
      },
      ...dates(7),
    },
    delegatePrivate,
  );

  // The app's own verifier: a new install, and one that accepted the current set.
  const next = { delegation, revocations, index };
  acceptMarketplaceMetadata(rootPublic, initializeTrust(rootPublic), next, now);
  const lastSigned = Math.max(...KINDS.map((kind) => Date.parse(values[kind].issuedAt)));
  if (lastSigned < Date.parse(values.delegation.expiresAt)) {
    const seen = acceptMarketplaceMetadata(
      rootPublic,
      initializeTrust(rootPublic),
      current,
      lastSigned,
    );
    acceptMarketplaceMetadata(rootPublic, seen.state, next, now);
  } else {
    console.warn("The current set was signed after its delegation expired; no app accepted it.");
  }

  // The new key goes to disk first and the output is named last, so an output always has its key.
  await mkdir(keys, { mode: 0o700 });
  try {
    const keyFile = join(keys, "index.pem");
    await writeFile(keyFile, delegatePrivate.export({ format: "pem", type: "pkcs8" }), {
      flag: "wx",
      mode: 0o600,
    });
    await writeFile(
      join(keys, "master-public.pem"),
      rootPublic.export({ format: "pem", type: "spki" }),
      { flag: "wx", mode: 0o600 },
    );
    const stored = createPrivateKey(await readFile(keyFile));
    assert(
      signDocument("index", index.bytes, stored).signature.equals(index.signature),
      "The stored index key does not reproduce the signature.",
    );
    await cp(input, staging, { recursive: true, errorOnExist: true, force: false });
    for (const [kind, signed] of Object.entries(next)) {
      await writeFile(file(staging, kind, "json"), signed.bytes);
      await writeFile(file(staging, kind, "sig"), signed.signature);
    }
    await rename(staging, out);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    await rm(keys, { recursive: true, force: true });
    throw error;
  }
  return {
    epoch,
    sequence: index.value.sequence,
    keyId: delegation.value.keyId,
    delegationExpiresAt: delegation.value.expiresAt,
    indexExpiresAt: index.value.expiresAt,
    fixtureSha256: digest(delegation.bytes),
    keys,
    output: out,
  };
}

if (import.meta.main) {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: { days: { type: "string", default: "30" }, offline: { type: "boolean" } },
    });
    if (positionals.length !== 4) throw new Error(USAGE);
    const [master, catalog, keyDir, output] = positionals;
    const result = await rotate({
      master,
      catalog,
      keyDir,
      output,
      days: /^\d+$/.test(values.days) ? Number(values.days) : NaN,
      origin: values.offline ? null : ORIGIN,
    });
    console.log(
      [
        `Epoch ${result.epoch}, sequence ${result.sequence}`,
        `New index key ${result.keyId}`,
        `Delegation expires ${result.delegationExpiresAt}`,
        `Index and revocations expire ${result.indexExpiresAt}`,
        `delegation.json sourceSha256 for scripts/secret-fixtures.json: ${result.fixtureSha256}`,
        `Private key directory (back it up now): ${result.keys}`,
        `Signed catalog: ${result.output}`,
      ].join("\n"),
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Key rotation failed.");
    process.exitCode = 1;
  }
}
