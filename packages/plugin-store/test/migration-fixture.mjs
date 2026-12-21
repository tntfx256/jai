import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { chmod, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { buildPlugin } from "../src/archive.ts";
import { InstalledLedger, referencedVersions } from "../src/ledger.ts";
import { InstallerLifecycle } from "../src/lifecycle.ts";
import { ManagedFiles } from "../src/managed-files.ts";
import { approvalDigest, prepareInstallation, prepareRollback } from "../src/planner.ts";
import { initializeTrust } from "../src/trust.ts";
import { fixture, fixtureFiles, namespace, options } from "./fixtures.mjs";
import { HostFixture } from "./lifecycle-fixture.mjs";
import { nodeLauncher } from "../../plugin-host/src/node-launcher.ts";
import { runPluginMigration } from "../../plugin-host/src/migration.ts";
const bootstrap = fileURLToPath(
  new URL("../../plugin-host/src/node-bootstrap.ts", import.meta.url),
);
const migrate = `import { DatabaseSync } from "node:sqlite";
export function activate(){return {version:1,hostMethods:[],methods:{"migration.apply":{
 args:(v)=>v.from==="1.0.0"&&v.to==="2.0.0",result:(v)=>v===true,run(){
 const db=new DatabaseSync("memory.sqlite");db.exec("BEGIN IMMEDIATE; ALTER TABLE memories ADD COLUMN origin TEXT; UPDATE memories SET origin='migrated'; COMMIT;");db.close();return true;
 }}}}};`;
async function artifact(version, unsupported = false) {
  const raw = fixture();
  raw.version = version;
  raw.extensions[namespace].version = version;
  if (version === "2.0.0") raw.extensions[namespace].migrations = ["1.0.0"];
  const files = fixtureFiles(raw);
  if (version === "2.0.0")
    files.set(
      namespace + "/entry.mjs",
      Buffer.from(
        unsupported
          ? "export function activate(){return {version:1,methods:{},hostMethods:[]}}"
          : migrate,
      ),
    );
  return buildPlugin(files, options);
}
export async function migrationFixture(
  profile,
  { existing = false, fault, unsupportedHost = false, crashWork = false } = {},
) {
  const root = generateKeyPairSync("ed25519");
  const ledger = new InstalledLedger(
    profile,
    existing ? undefined : initializeTrust(root.publicKey),
  );
  const host = new HostFixture(profile);
  let deactivated = false;
  host.deactivate = async () => {
    assert(host.held);
    deactivated = true;
  };
  if (!unsupportedHost)
    host.migrateData = async (request) => {
      assert(host.held && deactivated);
      assert.ok(request.workingDirectory.startsWith(join(profile, "plugin-backups")));
      assert.ok(request.entry.startsWith(join(profile, "plugins", "versions")));
      await runPluginMigration(nodeLauncher(bootstrap), request);
      if (crashWork) process.kill(process.pid, "SIGKILL");
    };
  const lifecycle = new InstallerLifecycle(ledger, host, options, async () => {}, fault);
  await lifecycle.initialize();
  const context = async () => ({
    installed: ledger.read(),
    trust: ledger.trust(),
    settings: await host.settings(),
    root: root.publicKey,
    now: Date.now(),
    admission: options,
  });
  const execute = (plan) => lifecycle.execute(plan, approvalDigest(plan));
  const lineage = () => ledger.read().lineages.find((l) => l.current);
  const dataFile = () => join(profile, "plugins-data", lineage().lineage, "memory.sqlite");
  const install = async () => {
    await execute(
      await prepareInstallation(await context(), [
        { source: "local-copy", bytes: await artifact("1.0.0") },
      ]),
    );
    const file = dataFile();
    await mkdir(join(file, ".."), { mode: 0o700 });
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE memories (text TEXT); INSERT INTO memories VALUES ('before');");
    db.close();
    await chmod(file, 0o600);
    return readFile(file);
  };
  const update = async (unsupported = false) =>
    execute(
      await prepareInstallation(await context(), [
        {
          source: "local-copy",
          bytes: await artifact("2.0.0", unsupported),
          reuseLineage: lineage().lineage,
        },
      ]),
    );
  const rollback = async () => execute(prepareRollback(await context()));
  const close = () => {
    ledger.close();
    host.close();
  };
  const cleanup = async () => {
    const files = new ManagedFiles(profile);
    for (const { lineage, version } of referencedVersions(ledger.read()).values())
      await files.removeVersion(lineage, version.sha256);
    close();
  };
  return {
    ledger,
    host,
    lifecycle,
    context,
    execute,
    lineage,
    dataFile,
    install,
    update,
    rollback,
    close,
    cleanup,
  };
}
