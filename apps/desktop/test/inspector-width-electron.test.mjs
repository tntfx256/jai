import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundle, buildCss, design, rendererShell } from "../renderer/bundle.mjs";
import { root, runElectron, skipReason } from "./fixtures/run-electron.mjs";

// Each chat keeps its inspector width (Nick, 2026-12-09): the real MacFrame, laid out by the real Electron with the app's stylesheet, driven
// by dragging its divider, closing and opening it, and switching chats.
test(
  "against real Electron: each chat's inspector opens at the width it was last given, and a chat with none at the pane's default",
  { skip: skipReason, timeout: 120_000 },
  async (t) => {
    const temp = await mkdtemp(join(tmpdir(), "jai-inspector-width-"));
    t.after(() => rm(temp, { recursive: true, force: true }));
    const pageDir = join(temp, "page");
    await mkdir(pageDir);
    await writeFile(
      join(pageDir, "page.js"),
      await bundle('import "../test/fixtures/inspector-width-page.tsx";'),
    );
    await writeFile(join(pageDir, "renderer.css"), await buildCss(temp));
    const html = await readFile(join(design, "src", "index.html"), "utf8");
    await writeFile(
      join(pageDir, "page.html"),
      rendererShell(html, '<script src="page.js"></script>'),
    );
    const { result } = await runElectron({
      main: join(root, "test", "fixtures", "inspector-width-main.cjs"),
      env: { JAI_WIDTH_PAGE: pageDir },
      timeoutMs: 100_000,
    });
    assert.equal(result.error, undefined, result.error + "\n" + JSON.stringify(result.problems));
    const s = result.steps;
    assert.equal(s.first, 280, "a chat with no width opens at the default");
    assert.ok(s.dragged >= 390 && s.dragged <= 410, `dragged to about 400, got ${s.dragged}`);
    assert.equal(s.closed, 0);
    assert.ok(
      s.closedGap <= 8,
      `closed, the chat takes the whole card: ${s.closedGap}px left over`,
    );
    assert.equal(
      s.reopened,
      s.dragged,
      "closed and opened again: the chat's own width, not the default",
    );
    assert.equal(s.b, 280, "another chat with no width of its own: the default");
    assert.ok(
      s.bDragged >= 310 && s.bDragged <= 330,
      `chat b dragged to about 320, got ${s.bDragged}`,
    );
    assert.equal(s.backToA, s.dragged, "back to the first chat: its own width");
    assert.equal(s.bReopened, s.bDragged, "switched to while closed, then opened: its own width");
    assert.equal(s.c, 420, "a chat with none, on the Browser: the Browser's width");
    // A window or a sidebar that squeezes the inspector does not change the width the person gave it.
    const w = result.wide;
    assert.ok(w.dragged > 700, `dragged very wide with the sidebar collapsed, got ${w.dragged}`);
    assert.equal(w.storedDragged, w.dragged);
    assert.ok(w.squeezed < w.dragged, `the sidebar squeezes it, got ${w.squeezed}`);
    assert.equal(w.storedAfter, w.dragged, "the squeeze is not kept");
    assert.equal(result.narrowed.stored, w.dragged, "a narrower window is not kept");
    assert.equal(result.reopened.stored, w.dragged);
    // Back at the window's first width, with the sidebar shown: as wide as it can be there (as wide as the sidebar left it).
    assert.equal(result.reopened.width, w.squeezed);

    // A resize with the keyboard keeps the width it shows, not the one before the last press.
    assert.notEqual(result.keys.width, result.reopened.width, "the keys moved it");
    assert.equal(result.keys.stored, result.keys.width);
    // A press and a switch in the same task: chat a keeps its own width, not b's restored one, and opens at it again.
    const after = result.keys.pressedThenSwitched;
    assert.notEqual(after.stored, result.keys.b);
    assert.ok(after.stored > result.keys.width, `the last press widened it: ${after.stored}`);
    assert.equal(after.width, after.stored);
    // Made again after the window was too narrow to dock it: the width kept last, not an older one.
    assert.equal(result.remounted.width, after.stored);
    assert.equal(result.remounted.stored, after.stored);

    // Only the widths the person set are kept: a restore keeps nothing.
    assert.deepEqual(JSON.parse(s.stored), { a: s.dragged, b: s.bDragged });
    assert.deepEqual(result.problems, []);
  },
);
