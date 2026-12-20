import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { createBashTool } from "@jai/bash-plugin/bash";
import { createManagedBashTool } from "@jai/bash-plugin/bash-jobs";
import { createMacTools } from "../../core/src/mac-tools.ts";
import { MAX_SPILL_BYTES, cleanupSpillDirs, writeSpill } from "@jai/plugin-api/spill";

function killIfAlive(pid) {
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

/** A plain command as it always ran, and as one that may go on as a job (bash-jobs.ts `keepRunning`): the same results. */
const ways = [
  ["plain", createBashTool],
  ["may go on", (options) => createManagedBashTool({ ...options, keepRunning: true })],
];
for (const [way, create] of ways)
  test(`foreground Bash inherits the host environment and can read, write and connect (${way})`, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "jai-bash-"));
    const server = http.createServer((request, response) => response.end("local-http-marker"));
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const previousPath = process.env.PATH,
      previousHome = process.env.HOME;
    process.env.PATH = "/usr/bin:/bin:/usr/sbin:/sbin:/jai-path-marker";
    process.env.HOME = path.join(root, "host-home-marker");
    try {
      const tool = create({ workspaceRoot: path.join(root, "work") });
      const run = (command, signal) => tool.execute({ command }, { chatId: "a", signal });
      const outside = path.join(root, "outside.txt");
      const result = await run(
        `printf 'outside-data' > '${outside}'; cat '${outside}'; printf '\\nPATH=%s\\nHOME=%s\\n' "$PATH" "$HOME"; /usr/bin/curl -fsS 'http://127.0.0.1:${server.address().port}'`,
      );
      assert.match(result.content, /outside-data/);
      assert.match(result.content, /PATH=.*jai-path-marker/);
      assert.ok(result.content.includes(`HOME=${process.env.HOME}`));
      assert.match(result.content, /local-http-marker/);
      assert.equal(await readFile(outside, "utf8"), "outside-data");
      assert.match((await run("exit 3")).content, /\[exit 3\]/);
      assert.equal((await run("exit 3")).isError, true);
      assert.match((await run("yes x | head -c 100000")).content, /output truncated/);
      await assert.rejects(
        tool.execute({ command: "true" }, { chatId: "../bad" }),
        /Invalid chatId/,
      );
    } finally {
      process.env.PATH = previousPath;
      process.env.HOME = previousHome;
      await new Promise((resolve) => server.close(resolve));
      await rm(root, { recursive: true, force: true });
    }
  });

for (const [way, create] of ways)
  test(
    `cancellation terminates a started foreground group child (${way})`,
    { skip: process.platform !== "darwin" },
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "jai-cancel-"));
      const controller = new AbortController();
      let childPid;
      let running;
      const alive = (pid) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch (error) {
          if (error.code === "ESRCH") return false;
          throw error;
        }
      };
      try {
        const tool = create({ workspaceRoot: root });
        running = tool.execute(
          { command: "sleep 30 & echo $! > child.pid; wait" },
          { chatId: "a", signal: controller.signal },
        );
        const pidFile = path.join(root, "a", "child.pid");
        const deadline = Date.now() + 3000;
        while (!childPid && Date.now() < deadline) {
          try {
            childPid = Number((await readFile(pidFile, "utf8")).trim());
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
          }
          if (!childPid) await delay(20);
        }
        assert.ok(Number.isInteger(childPid) && childPid > 0, "child did not start");
        assert.equal(alive(childPid), true, "child must be running before cancellation");
        controller.abort();
        assert.match((await running).content, /Cancelled/);
        const exitDeadline = Date.now() + 3000;
        while (alive(childPid) && Date.now() < exitDeadline) await delay(20);
        assert.equal(alive(childPid), false, "child survived cancellation");
      } finally {
        controller.abort();
        if (childPid) killIfAlive(childPid);
        if (running) await running.catch(() => {});
        await rm(root, { recursive: true, force: true });
      }
    },
  );

for (const [way, create] of ways)
  test(
    `Bash preserves medium outputs inline and spills oversized outputs cleanly across astral boundaries (${way})`,
    { skip: process.platform !== "darwin" },
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "jai-boundary-"));
      try {
        const tool = create({ workspaceRoot: root });
        // ~7,900 chars fits inline without premature truncation.
        const inline = await tool.execute(
          { command: "printf '%07899d' 0; printf '😀'; sleep 0.05; printf Z" },
          { chatId: "a" },
        );
        assert.equal(inline.content, "0".repeat(7899) + "😀Z\n[exit 0]");
        assert.equal(inline.spill, undefined);

        // Oversized output with astral characters spills full raw output to disk and keeps head/tail previews surrogate-clean.
        const oversized = await tool.execute(
          {
            command:
              'python3 -c \'import sys; sys.stdout.write("HEAD-" + ("😀" * 9000) + "-TAIL")\'',
          },
          { chatId: "a" },
        );
        assert.ok(oversized.content.length <= 16_000);
        assert.ok(oversized.content.startsWith("HEAD-😀"));
        assert.match(oversized.content, /😀-TAIL\n\[exit 0\]$/);
        assert.match(
          oversized.content,
          /output truncated: bash output \(36010 bytes, 1 lines\) spilled to /,
        );
        assert.doesNotMatch(
          oversized.content,
          /\uFFFD|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u,
        );
        assert.ok(oversized.spill?.path && existsSync(oversized.spill.path));
        assert.deepEqual(
          {
            bytes: oversized.spill.bytes,
            lines: oversized.spill.lines,
            capped: oversized.spill.capped,
          },
          { bytes: 36010, lines: 1, capped: false },
        );
        const spilled = await readFile(oversized.spill.path, "utf8");
        assert.equal(spilled, "HEAD-" + "😀".repeat(9000) + "-TAIL");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

for (const [way, create] of ways)
  test(
    `disk spill enforces 2 MiB cap with stderr reserve, handles concurrency and pruning, refuses symlinks, and cleans up safely (${way})`,
    { skip: process.platform !== "darwin" },
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "jai-spill-"));
      const workRoot = path.join(root, "workspaces");
      const spillRoot = path.join(root, "spills");
      const outsideFile = path.join(root, "outside-secret.txt");
      await writeFile(outsideFile, "keep-safe", "utf8");
      let engine;
      let tools;
      try {
        // 1. Over-2MB stdout still reserves space for trailing stderr inside MAX_SPILL_BYTES and counts lines accurately across chunks.
        const bash = create({ workspaceRoot: workRoot });
        const huge = await bash.execute(
          {
            command:
              'python3 -c \'import sys; sys.stdout.write("A" * 2500000); sys.stderr.write("FATAL: real error\\n")\'',
          },
          { chatId: "capchat", spillRoot },
        );
        assert.ok(huge.spill?.path && existsSync(huge.spill.path));
        assert.equal(huge.spill.capped, true);
        assert.equal(huge.spill.lines, 2);
        assert.match(huge.content, /2500018 bytes, 2 lines, capped at 2097152 bytes/);
        assert.ok((await stat(huge.spill.path)).size <= MAX_SPILL_BYTES);
        const hugeDisk = await readFile(huge.spill.path, "utf8");
        assert.ok(hugeDisk.endsWith("FATAL: real error\n"));

        // 2. Concurrent writeSpill calls on a brand-new chat directory all succeed without EEXIST races.
        const concurrent = await Promise.all(
          Array.from({ length: 8 }, (_, i) =>
            writeSpill(spillRoot, "racechat", "read", `item-${i}-` + "x".repeat(20_000)),
          ),
        );
        assert.equal(new Set(concurrent.map((m) => m.path)).size, 8);
        for (const m of concurrent) assert.equal(existsSync(m.path), true);

        // 3. Per-chat pruning keeps at most 32 spill files.
        for (let i = 0; i < 35; i++) {
          await writeSpill(spillRoot, "prunechat", "bash", `entry-${i}`);
        }
        const { readdir, realpath } = await import("node:fs/promises");
        const kept = (await readdir(path.join(spillRoot, "prunechat"))).filter((f) =>
          f.endsWith(".log"),
        );
        assert.ok(kept.length <= 32, `expected <= 32 spill files, got ${kept.length}`);

        // 4. Symlink planted at <spillRoot>/<chatId> is refused during spill and unlinked without following during cleanup.
        const symlinkChat = "symchat";
        const outsideDir = path.join(root, "outside-dir");
        await mkdir(outsideDir, { recursive: true });
        const guardedFile = path.join(outsideDir, "guarded.txt");
        await writeFile(guardedFile, "untouched", "utf8");
        await mkdir(spillRoot, { recursive: true });
        await symlink(outsideDir, path.join(spillRoot, symlinkChat));
        await assert.rejects(
          writeSpill(spillRoot, symlinkChat, "bash", "x".repeat(20_000)),
          /Refused symlink/,
        );
        const fallback = await bash.execute(
          { command: "python3 -c 'import sys; sys.stdout.write(\"B\" * 20000)'" },
          { chatId: symlinkChat, spillRoot },
        );
        assert.equal(fallback.spill, undefined);
        assert.match(fallback.content, /\[output truncated\]/);
        await cleanupSpillDirs(spillRoot, [symlinkChat]);
        assert.equal(existsSync(path.join(spillRoot, symlinkChat)), false);
        assert.equal(await readFile(guardedFile, "utf8"), "untouched");

        // 5. Full engine turn stores spills under engine's own <dbDir>/spills/<chatId> (outside bash cwd), excludes skill_read from spilling, and preserves user files on deleteChat.
        tools = createMacTools({
          workspaceRoot: workRoot,
          alternatives: {
            web_fetch: [
              {
                id: "huge-fetch",
                version: "1",
                execute: async () => ({
                  content: "FETCH-HEAD-" + "y".repeat(25_000) + "-FETCH-TAIL",
                }),
              },
            ],
          },
          // The stub knowledge below returns an oversized result from readSkill, which only skill_read version 1 calls.
          selection: { web_fetch: "huge-fetch@1", skill_read: "jai-workspace-skill@1" },
        });
        const toolOutputs = [];
        const route = { id: "r1", provider: "test", account: "a", model: "m" };
        engine = new FixtureChatEngine({
          dbPath: path.join(root, "chats.sqlite"),
          routes: [route],
          toolRegistry: tools,
          retriever: null,
          workspaceKnowledge: {
            resolveFolder: async (p) => p,
            snapshot: async () => ({
              catalog: [
                {
                  name: "big-skill",
                  description: "Oversized test skill",
                  scope: "global",
                  source: "big-skill/SKILL.md",
                },
              ],
              memoryCatalog: [],
              instructions: [],
              memories: [],
              sources: [],
              readSkill: async () => ({ content: "S".repeat(24_000), isError: false }),
            }),
          },
          transport: {
            async run({ tools: host }) {
              toolOutputs.push(
                await host.call({
                  id: "c1",
                  name: "bash",
                  arguments: {
                    command: "python3 -c 'import sys; sys.stdout.write(\"X\" * 24000)'",
                  },
                }),
              );
              toolOutputs.push(
                await host.call({
                  id: "c2",
                  name: "web_fetch",
                  arguments: { url: "https://example.com" },
                }),
              );
              toolOutputs.push(
                await host.call({ id: "c3", name: "skill_read", arguments: { name: "big-skill" } }),
              );
              return "done";
            },
          },
        });
        const chat = engine.createChat("Spill test");
        await engine.send(chat.id, "run tools", route.id);
        assert.equal(toolOutputs.length, 3);
        const realRoot = await realpath(root);
        const chatSpillDir = path.join(realRoot, "spills", chat.id);
        const paths = toolOutputs.slice(0, 2).map((o) => {
          assert.ok(o.spill?.path && o.spill.path.startsWith(chatSpillDir), o.spill?.path);
          return o.spill.path;
        });
        // skill_read > 16k succeeds, is trimmed instead of spilling to disk.
        assert.equal(toolOutputs[2].isError, false);
        assert.equal(toolOutputs[2].spill, undefined);
        assert.match(toolOutputs[2].content, /\[output trimmed\]/);
        assert.doesNotMatch(toolOutputs[2].content, /spilled to/);
        // Bash scratch workspace contains no .spill files; cleanup removes JAI logs and preserves non-spill files in spill dir.
        const foreign = path.join(chatSpillDir, "custom-user-note.txt");
        await writeFile(foreign, "keep-me", "utf8");
        for (const p of paths) assert.equal(existsSync(p), true);
        await engine.deleteChat(chat.id);
        for (const p of paths) assert.equal(existsSync(p), false);
        assert.equal(existsSync(foreign), true);
      } finally {
        if (engine && !engine.closed) engine.close();
        if (tools) await tools.shutdown();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

test(
  "foreground timeout terminates a running command",
  { skip: process.platform !== "darwin" },
  async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "jai-timeout-"));
    const original = globalThis.setTimeout;
    // Accelerate only the foreground deadline; child-process I/O remains real.
    globalThis.setTimeout = (fn, ms, ...args) => original(fn, ms === 30_000 ? 100 : ms, ...args);
    try {
      const result = await createBashTool({ workspaceRoot: root }).execute(
        { command: "sleep 30" },
        { chatId: "a" },
      );
      assert.equal(result.isError, true);
      assert.match(result.content, /Timed out/);
    } finally {
      globalThis.setTimeout = original;
      await rm(root, { recursive: true, force: true });
    }
  },
);
