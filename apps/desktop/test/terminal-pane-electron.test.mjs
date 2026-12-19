import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { bundle, buildChunks, buildCss, design, rendererShell } from "../renderer/bundle.mjs";
import { root, runElectron, skipReason } from "./fixtures/run-electron.mjs";

// The Terminal pane under the real Electron: the app's own preload and CSP, the real terminal-ipc over real node-pty and a real shell, the real
// TerminalHost with xterm, driven as a person drives it. It needs the Electron binary; it skips under `test:electron`, like the other
// real-window tests.

const ptyDir = dirname(createRequire(join(root, "package.json")).resolve("node-pty/package.json"));

test(
  "against real Electron: a shell opens in the chat's folder, tabs, rename, resize, flood, theme, exit and restart",
  { skip: skipReason, timeout: 240_000 },
  async (t) => {
    const temp = await mkdtemp(join(tmpdir(), "jai-terminal-pane-"));
    t.after(() => rm(temp, { recursive: true, force: true }));
    const project = await realpath(
      await mkdir(join(temp, "project"), { recursive: true }).then(() => join(temp, "project")),
    );

    const pageDir = join(temp, "page");
    await mkdir(pageDir);
    const script = await bundle('import "../test/fixtures/terminal-pane-page.tsx";', {
      split: true,
    });
    await mkdir(join(pageDir, "chunks"));
    for (const [name, body] of Object.entries(await buildChunks()))
      await writeFile(join(pageDir, "chunks", name + ".js"), body);
    const css = await buildCss(temp);
    const html = await readFile(join(design, "src", "index.html"), "utf8");
    await writeFile(join(pageDir, "page.js"), script);
    await writeFile(join(pageDir, "renderer.css"), css);
    await writeFile(
      join(pageDir, "page.html"),
      rendererShell(html, '<script src="page.js"></script>'),
    );

    const { result } = await runElectron({
      main: join(root, "test", "fixtures", "terminal-pane-main.cjs"),
      bundles: {
        "preload.cjs": "src/preload.cts",
        "terminal.cjs": "src/terminal-ipc.ts",
        "pty.cjs": "src/terminal-pty.ts",
      },
      env: { JAI_TERM_ROOT: project, JAI_TERM_PAGE: pageDir, JAI_NODE_PTY_DIR: ptyDir },
      timeoutMs: 200_000,
    });
    assert.equal(result.error, undefined, result.error + "\n" + JSON.stringify(result.problems));
    const s = result.steps;
    assert.deepEqual(s.coldChunks, [true, true, true]);
    assert.equal(s.loadedChunks, true);
    // T1: the chat's folder; a chat with no folder gets the home folder, and the answer says it did not fall back from a folder that was there.
    assert.ok(s.pwdText.includes(project), `pwd: ${s.pwdText}`);
    assert.equal(s.homeFolder[1], false);
    assert.equal(await realpath(s.homeFolder[0]), await realpath(homedir()));
    // T2: the pane's width is the shell's columns.
    assert.equal(s.columns.narrower, true, JSON.stringify(s.columns));
    // T3: two shells; the first keeps its screen, its element and its text across a switch.
    assert.equal(s.keptScreen, true);
    assert.equal(s.keptText, true);
    assert.notEqual(s.firstPid, s.secondPid);
    // Rename: the right-click menu, the field with its text selected, a name that stays, an empty name that gives the title back, F2 and Escape.
    assert.deepEqual(s.menuItems, ["Rename", "Close Terminal"]);
    assert.equal(s.fieldSelected, true);
    assert.equal(s.nameKept, "tests");
    assert.equal(s.titleBack, "from-shell");
    assert.equal(s.escapeKept, "from-shell");
    // T6: 60 MB of output does not stall the page.
    assert.ok(s.flood.longestStallMs < 400, `the longest stall: ${s.flood.longestStallMs} ms`);
    // The colours are the app's, in both themes, and the screen follows the theme.
    assert.equal(s.light.screen, s.light.card);
    assert.equal(s.dark.screen, s.dark.card);
    assert.notEqual(s.light.screen, s.dark.screen);
    // Close from the menu; exit and Restart.
    assert.deepEqual([s.beforeClose, s.afterClose], [2, 1]);
    assert.equal(s.banner.startsWith("Exited with code 3"), true, s.banner);
    assert.equal(s.afterRestart, true);
    assert.equal(s.restartedSameTab, true);
    // T7: nothing a test shell started is left; the pane makes no console error or warning.
    // The check below is not vacuous: shells were still open when the page ended, and their pids were known.
    assert.ok(result.openAtEnd > 0 && (s.pids ?? []).length > 0, JSON.stringify(s.pids));
    assert.deepEqual(result.alive, []);
    assert.deepEqual(result.problems, []);
  },
);
