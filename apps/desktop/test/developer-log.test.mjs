import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { DeveloperLog } from "@jai/plugin-host/developer-log";
import { marketplaceHost, publisherCatalog, signer } from "./fixtures/publisher-catalog.mjs";

const code = `export function activate() { console.log("token sk-secret"); throw new Error("no config"); }`;
const printed = async (host, lineage, pattern) => {
  const text = () =>
    (host.marketplace.readDeveloperLog(lineage) ?? []).map((line) => line.text).join("\n");
  for (let tries = 0; tries < 200 && !pattern.test(text()); tries++)
    await new Promise((resolve) => setTimeout(resolve, 25));
  return text();
};

test("JAI keeps what a plugin from a file prints, and nothing of the same plugin from the Marketplace", async (t) => {
  const catalog = publisherCatalog();
  const local = await catalog.plugin(signer("example"), "local", { code });
  const listed = await catalog.plugin(signer("other"), "listed", {
    code,
    kind: "logs",
    choices: [{ kind: "logs", tag: "file@1" }],
  });
  catalog.publish([listed]);
  const developerLog = new DeveloperLog();
  const kept = [];
  t.mock.method(developerLog, "add", (lineage, text) => {
    kept.push(lineage);
    DeveloperLog.prototype.add.call(developerLog, lineage, text);
  });
  const host = await marketplaceHost(catalog, null, { developerLog });
  t.after(() => host.close());
  const path = join(host.profile, "local.jaiplugin");
  await writeFile(path, local.bytes);
  await host.approve(await host.marketplace.prepareLocalSelection("renderer", path, false));
  await host.marketplace.refresh(true);
  await host.approve(await host.prepare(listed));
  const plugins = host.marketplace.listInstalled().lineages;
  const lineage = (id) => plugins.find((item) => item.id === id).lineage;
  // Both failed, and both say so only in JAI's words.
  assert.deepEqual(
    plugins.map(({ status, failure }) => [status, failure]),
    [
      ["quarantined", "start-failed"],
      ["quarantined", "start-failed"],
    ],
  );
  assert.doesNotMatch(JSON.stringify(host.marketplace.listInstalled()), /no config|sk-secret/);

  const text = await printed(host, lineage("example/local"), /activate\(\) failed/);
  assert.match(text, /^— Starting 1\.0\.0 —\n/);
  assert.match(text, /token sk-secret/);
  assert.match(text, /activate\(\) failed: Error: no config/);
  assert.equal(host.marketplace.readDeveloperLog(lineage("other/listed")), null);
  assert.deepEqual([...new Set(kept)], [lineage("example/local")]);

  assert.deepEqual(host.marketplace.readDeveloperLog(lineage("example/local"), true), []);
  assert.deepEqual(host.marketplace.readDeveloperLog(lineage("example/local")), []);
  // Removing the plugin forgets its log.
  developerLog.add(lineage("example/local"), "one more");
  await host.approve(
    await host.marketplace.prepareLifecycle("renderer", {
      kind: "remove",
      target: lineage("example/local"),
    }),
  );
  assert.deepEqual(developerLog.read(lineage("example/local")), []);
  developerLog.add(lineage("example/local"), "from a program it left behind");
  assert.deepEqual(developerLog.read(lineage("example/local")), []);
});
