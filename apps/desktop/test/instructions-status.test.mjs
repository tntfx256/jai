// `jai:instructions-status` (src/instructions-status.ts): the engine's choice, scope and files as Settings > Plugins shows them, home as `~`.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { instructionsStatusFor, tildePath } from "../src/instructions-status.ts";

const engine = (found, status = {}) => ({
  instructionsStatus: () => ({ value: "claude-code@1", defaultTag: "jai@1", ...status }),
  instructionsScope: () => "global",
  instructionsFound: async () => {
    if (found instanceof Error) throw found;
    return found;
  },
});

test("files under home show as ~/…, an import and a rule are marked, and skipped files keep their reason", async () => {
  const home = "/Users/someone";
  assert.deepEqual(
    await instructionsStatusFor(
      engine(
        {
          files: [
            { source: "/Users/someone/.claude/CLAUDE.md", kind: "guide" },
            { source: "/Users/someone/.agents/AGENTS.md", kind: "import" },
            { source: "/Users/someone/.claude/rules/git.md", kind: "rule" },
          ],
          skipped: [{ source: "/Users/someone/.gemini/GEMINI.md", reason: "a link" }],
        },
        { override: "claude-code@1", unknownSaved: "codex@3" },
      ),
      home,
    ),
    {
      value: "claude-code@1",
      defaultTag: "jai@1",
      scope: "global",
      launchSwitch: "claude-code@1",
      unknownSaved: "codex@3",
      files: [
        { path: "~/.claude/CLAUDE.md" },
        { path: "~/.agents/AGENTS.md", note: "imported" },
        { path: "~/.claude/rules/git.md", note: "a rule" },
      ],
      skipped: [{ path: "~/.gemini/GEMINI.md", reason: "a link" }],
    },
  );
});

test("files that couldn't be looked for are null, never an error", async () => {
  const status = await instructionsStatusFor(engine(new Error("secret")), "/Users/someone");
  assert.equal(status.files, null);
  assert.deepEqual(status.skipped, []);
  assert.equal((await instructionsStatusFor(engine(null), "/Users/someone")).files, null);
});

test("tildePath matches home as given and as its real path, and leaves other paths whole", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "jai-tilde-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const real = await fs.realpath(dir);
  assert.equal(tildePath(path.join(real, ".codex", "AGENTS.md"), dir), "~/.codex/AGENTS.md");
  assert.equal(tildePath(path.join(dir, "AGENTS.md"), dir), "~/AGENTS.md");
  assert.equal(tildePath("/etc/hosts", dir), "/etc/hosts");
  assert.equal(tildePath(`${dir}-other/AGENTS.md`, dir), `${dir}-other/AGENTS.md`);
  assert.equal(tildePath(dir, dir), dir);
});
