import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { root, runElectron, skipReason } from "./fixtures/run-electron.mjs";

test(
  "the desktop supervisor loads an external plugin through real Electron utility-process RPC",
  { skip: skipReason, timeout: 60_000 },
  async () => {
    const { result } = await runElectron({
      main: join(root, "test/fixtures/plugin-utility-main.cjs"),
      bundles: {
        "launcher.cjs": "src/plugin-utility.ts",
        "bootstrap.cjs": "src/plugin-utility-bootstrap.cts",
        "supervisor.cjs": "../../packages/plugin-host/src/supervisor.ts",
      },
      timeoutMs: 45_000,
    });
    assert.equal(result.error, undefined, result.error);
    assert.equal(result.result, "complete");
    assert.deepEqual(result.events, ["read:hello"]);
    assert.deepEqual(result.states, [
      ...["starting", "ready", "stopping", "off"],
      ...["starting", "quarantined"],
    ]);
    assert.ok(result.printed.includes("printed hello"), String(result.printed));
    assert.ok(result.printed.includes("printed as an error"));
    assert.match(result.printed.join("\n"), /The plugin could not be loaded: .*missing\.mjs/);
  },
);
