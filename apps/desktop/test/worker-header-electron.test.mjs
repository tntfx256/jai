import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { root, runElectron, skipReason } from "./fixtures/run-electron.mjs";

// docs/file-explorer-plan.md, decision 5c: pdf.js's worker is not bound by the page's <meta> policy, but a response header on its own
// script is. This runs the app's `bindPdfWorker` in a real window: a worker started from `pdf.worker.mjs` beside the page may not eval or
// fetch and may use WebAssembly; a worker from any other file is not given the policy.
const probe = `
const out = {};
try { new Function("return 1")(); out.eval = "allowed"; } catch { out.eval = "refused"; }
try { await fetch(location.href); out.fetch = "allowed"; } catch { out.fetch = "refused"; }
try { await WebAssembly.compile(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])); out.wasm = "allowed"; } catch { out.wasm = "refused"; }
postMessage(out);
`;

test(
  "against real Electron: the policy header binds pdf.js's worker and no other script",
  { skip: skipReason, timeout: 60_000 },
  async (t) => {
    const temp = await mkdtemp(join(tmpdir(), "jai-worker-header-"));
    t.after(() => rm(temp, { recursive: true, force: true }));
    const page = join(temp, "page");
    await mkdir(page);
    await writeFile(join(page, "page.html"), "<!doctype html><title>x</title>");
    await writeFile(join(page, "pdf.worker.mjs"), probe);
    await writeFile(join(page, "other.mjs"), probe);
    const { result } = await runElectron({
      main: join(root, "test", "fixtures", "worker-header-main.cjs"),
      bundles: { "files.cjs": "src/files-ipc.ts" },
      env: { JAI_WORKER_PAGE: page },
      timeoutMs: 40_000,
    });
    assert.deepEqual(result.bound, { eval: "refused", fetch: "refused", wasm: "allowed" });
    assert.deepEqual(result.other, { eval: "allowed", fetch: "allowed", wasm: "allowed" });
  },
);
