import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildPublicPlugins } from "../../../plugins/jai/build-public-plugins.mjs";
import { buildNativeModel } from "../../../plugins/jai/build-native-models.mjs";
import { stagePlugin } from "../../plugin-store/src/archive.ts";
import { PluginSupervisor } from "../src/supervisor.ts";
import { nodeLauncher } from "../src/node-launcher.ts";

const bootstrap = fileURLToPath(new URL("../src/node-bootstrap.ts", import.meta.url));
const admission = { apiVersion: "1.0.0" };
const processIds = (entry) =>
  execFileSync("ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8" })
    .split("\n")
    .filter((line) => line.includes(entry))
    .map((line) => Number(line.trim().split(/\s+/)[0]));

test(
  "all 17 exact official archives activate in separate processes and stop without leftovers",
  { timeout: 120_000 },
  async (t) => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "jai-artifact-activation-")));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const artifacts = [
      ...(await buildPublicPlugins(admission)),
      await buildNativeModel("claude", admission),
      await buildNativeModel("antigravity", admission),
    ];
    assert.equal(artifacts.length, 17);
    const seen = new Set();
    for (const artifact of artifacts) {
      const staged = await stagePlugin(artifact.bytes, admission, directory);
      const binding = {
        id: staged.manifest.id,
        version: staged.manifest.version,
        principal: `fixture-${seen.size}`,
        sha256: staged.sha256,
        cwd: directory,
        entry: join(staged.directory, staged.manifest.entry),
        environment: { HOME: directory, TMPDIR: directory },
      };
      assert.ok(!seen.has(binding.id));
      seen.add(binding.id);
      const supervisor = new PluginSupervisor(nodeLauncher(bootstrap), {
        current: (candidate) =>
          candidate === binding ||
          (candidate.id === binding.id && candidate.sha256 === binding.sha256),
        outbound: () => new Map(),
        services: () => new Map(),
        onStatus() {},
      });
      try {
        await supervisor.activate(binding);
        assert.equal(supervisor.status(binding.id), "ready");
        const pids = processIds(binding.entry);
        assert.equal(pids.length, 1);
        assert.notEqual(pids[0], process.pid);
        await supervisor.close();
        assert.deepEqual(processIds(binding.entry), []);
        t.diagnostic(
          `${binding.id} ${binding.version} ${binding.sha256} pid ${pids[0]} ready and stopped`,
        );
      } finally {
        await supervisor.close();
      }
    }
    assert.equal(seen.size, 17);
  },
);
