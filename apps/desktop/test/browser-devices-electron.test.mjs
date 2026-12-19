import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { root, runElectron, skipReason } from "./fixtures/run-electron.mjs";
import { DEVICES, deviceShape } from "../src/browser-devices.ts";

// Each preset on a real page (fixtures/browser-devices-main.cjs). The fitting and the commands are unit-tested in browser-devices.test.mjs.
test(
  "against real Electron: each preset gives the page its size, screen, ratio, touch and user agent, and clearing gives them back",
  { skip: skipReason, timeout: 120_000 },
  async () => {
    const { result: r, err } = await runElectron({
      main: join(root, "test", "fixtures", "browser-devices-main.cjs"),
      bundles: { "devices.cjs": "src/browser-devices.ts" },
      timeoutMs: 100_000,
    });
    assert.equal(r.error, undefined, `${r.error}\n${err}`);
    for (const [key, read] of Object.entries(r.read)) {
      const [id, way] = key.split(" ");
      const shape = deviceShape({ id, ...(way ? { landscape: true } : {}) });
      assert.deepEqual(read.inner, [shape.width, shape.height], key);
      if (!shape.handheld) {
        assert.equal(read.touch, 0, key);
        assert.equal(read.userAgent, r.own.userAgent, key);
        continue;
      }
      assert.deepEqual(read.screen, [shape.screen.width, shape.screen.height], key);
      assert.equal(read.ratio, shape.ratio, key);
      assert.equal(read.touch, 5, key);
      assert.equal(read.coarse, true, key);
      assert.equal(read.platform, shape.agent.platform, key);
      assert.match(read.userAgent, id === "pixel-10" ? /Android/ : /Version\/27\.2/, key);
    }
    assert.equal(
      Object.keys(r.read).filter((key) => !key.includes(" ")).length,
      Object.keys(DEVICES).length,
    );
    assert.deepEqual(r.cleared, r.own);
  },
);
