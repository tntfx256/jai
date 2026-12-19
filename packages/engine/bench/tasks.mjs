import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createWorkspace } from "./harness.mjs";
import { memorySystems } from "@jai/memory-plugin/memory";

const words = (seed, chars) =>
  `${seed} `.repeat(Math.ceil(chars / (seed.length + 1))).slice(0, chars);
const bash = (id, command) => ({ id, name: "bash", arguments: { command } });
const isAgent = (request) =>
  request.messages.some((m) => m.role === "system" && m.content.startsWith("You are an agent:"));
const summary = {
  text: words("Earlier the user asked for a plan and the assistant gave one.", 1200),
};
let serial = 0;
const id = () => `call_${++serial}`;

function seedCodeWorkspace(root) {
  const src = join(root, "src");
  mkdirSync(src, { recursive: true });
  for (let i = 0; i < 20; i++) {
    const tag = String(i).padStart(2, "0");
    const lines = Array.from(
      { length: 35 },
      (_, line) => `export const helper_${tag}_${line} = (n: number): number => n + ${i + line};`,
    );
    if (i === 4 || i === 15) {
      lines.splice(
        18,
        0,
        "export const LEGACY_TIMEOUT_MS = 5000;",
        `export function timeoutBudget_${tag}(factor: number): number { return LEGACY_TIMEOUT_MS * factor; }`,
      );
    }
    writeFileSync(join(src, `module-${tag}.ts`), lines.join("\n") + "\n");
  }
  return src;
}

/** The fixed tasks. Each names what it stresses; the scripts never change, so two runs of one build give the same counts. */
export const tasks = [
  {
    name: "chat-6",
    about: "Six short turns without tools: how much of each request repeats the one before.",
    world: () => ({
      model: async ({ compaction }) =>
        compaction ? summary : { text: words("A plain answer to the question.", 400) },
    }),
    async run({ engine, send }) {
      const chat = engine.createChat("chat");
      for (let i = 0; i < 6; i++)
        await send(chat.id, `Question ${i}: ${words("please explain the next part", 200)}`);
    },
  },
  {
    name: "tools-1x8",
    about: "One turn with eight tool rounds: request growth within a turn.",
    world: () => ({
      model: async ({ round }) =>
        round < 8
          ? { text: `Step ${round}.`, calls: [bash(id(), `printf 'line %s\\n' ${round}`)] }
          : { text: "All eight steps ran." },
    }),
    async run({ engine, send }) {
      await send(engine.createChat("tools").id, "Run the eight steps.");
    },
  },
  {
    name: "tools-3x3",
    about: "Three turns of three tool rounds each: what a follow-up turn keeps of the turn before.",
    world: () => ({
      model: async ({ round }) =>
        round < 3
          ? { calls: [bash(id(), `printf 'result %s\\n' ${round}`)] }
          : { text: words("Here is what the three commands showed.", 300) },
    }),
    async run({ engine, send }) {
      const chat = engine.createChat("tools");
      for (let i = 0; i < 3; i++) await send(chat.id, `Part ${i}: run the three checks.`);
    },
  },
  {
    name: "tools-3x3-trace",
    about:
      "The same three turns with toolTrace 'last-turn': what carrying a record of the previous turn's calls adds to the requests.",
    world: () => ({
      engineOptions: { toolTrace: "last-turn" },
      model: async ({ round }) =>
        round < 3
          ? { calls: [bash(id(), `printf 'result %s\\n' ${round}`)] }
          : { text: words("Here is what the three commands showed.", 300) },
    }),
    async run({ engine, send }) {
      const chat = engine.createChat("tools");
      for (let i = 0; i < 3; i++) await send(chat.id, `Part ${i}: run the three checks.`);
    },
  },
  {
    name: "parallel-4",
    about: "One round with four read-only lookups of 40 ms each: whether they run together.",
    world: () => ({
      model: async ({ round }) =>
        round === 0
          ? {
              calls: ["a", "b", "c", "d"].map((key) => ({
                id: id(),
                name: "lookup",
                arguments: { key },
              })),
            }
          : { text: "Four values read." },
    }),
    async run({ engine, send }) {
      await send(engine.createChat("parallel").id, "Look up a, b, c and d.");
    },
  },
  {
    name: "long-30",
    about:
      "Thirty long turns on a 6,000-token window: how often and how much the compactor is asked.",
    world: () => ({
      contextWindow: 6000,
      model: async ({ compaction }) =>
        compaction
          ? summary
          : { text: words("A long answer with detail on the point raised.", 1200) },
    }),
    async run({ engine, send }) {
      const chat = engine.createChat("long");
      for (let i = 0; i < 30; i++)
        await send(chat.id, `Topic ${i}: ${words("a long question with background", 1200)}`);
    },
  },
  {
    name: "delegate-2",
    about:
      "A chat starts two agents that each run two tool rounds and report: requests across the whole request.",
    world: () => ({
      model: async ({ request, round }) => {
        if (isAgent(request))
          return round < 2
            ? { calls: [bash(id(), `printf 'agent step %s\\n' ${round}`)] }
            : {
                text: "Did the work.\nEvidence: both commands printed their line.\nOutcome: completed",
              };
        const reports = request.messages.filter((m) =>
          /reports it completed its brief/.test(m.content),
        ).length;
        if (!reports && round === 0)
          return {
            calls: ["First part", "Second part"].map((title) => ({
              id: id(),
              name: "agent_start",
              arguments: {
                brief: `${title}\nRun two commands and report.`,
                acceptance: "Both commands print their line.",
              },
            })),
          };
        return { text: reports ? `Agents reported (${reports}).` : "Started two agents." };
      },
    }),
    async run({ engine, send }) {
      await send(engine.createChat("delegate").id, "Do the two parts with agents.");
    },
  },
  {
    name: "workspace-3",
    about:
      "Three turns on different topics in a folder with guides, twelve memories and three skills: the pinned prefix and its churn.",
    world: () => {
      const workspace = createWorkspace();
      tasks.workspace = workspace;
      return {
        home: workspace.home,
        model: async () => ({ text: words("An answer that uses the project notes.", 300) }),
      };
    },
    async run({ engine, send }) {
      const chat = engine.createChat("workspace");
      await engine.setChatWorkspace(chat.id, tasks.workspace.folder);
      for (const topic of [
        "the billing process the project agreed",
        "how deploy and testing work for the project",
        "the pricing notes and the legal process",
      ])
        await send(chat.id, `Tell me about ${topic}.`);
    },
  },
  {
    name: "file-ops-bash",
    about:
      "Multi-file search, batched inspection, edit and verification across 20 source files using bash alone.",
    world: () => ({
      fileTools: false,
      model: async ({ round }) => {
        if (round === 0) return { calls: [bash(id(), "grep -rn 'LEGACY_TIMEOUT_MS' src")] };
        if (round === 1)
          return {
            calls: [bash(id(), "nl -ba src/module-04.ts"), bash(id(), "nl -ba src/module-15.ts")],
          };
        if (round === 2)
          return {
            calls: [
              bash(
                id(),
                "node -e \"const fs=require('node:fs');for(const f of ['src/module-04.ts','src/module-15.ts'])fs.writeFileSync(f,fs.readFileSync(f,'utf8').replaceAll('LEGACY_TIMEOUT_MS','REQUEST_TIMEOUT_MS'));\"",
              ),
            ],
          };
        if (round === 3)
          return { calls: [bash(id(), "grep -rn 'REQUEST_TIMEOUT_MS\\|LEGACY_TIMEOUT_MS' src")] };
        return {
          text: "Renamed LEGACY_TIMEOUT_MS to REQUEST_TIMEOUT_MS in src/module-04.ts and src/module-15.ts.",
        };
      },
    }),
    async run({ engine, send, dir }) {
      const chat = engine.createChat("file-ops-bash");
      const src = seedCodeWorkspace(join(dir, "workspaces", chat.id));
      await send(
        chat.id,
        "Find every occurrence of LEGACY_TIMEOUT_MS under src/, inspect the matching files, rename it to REQUEST_TIMEOUT_MS, and verify the result.",
      );
      for (const file of ["module-04.ts", "module-15.ts"]) {
        const body = readFileSync(join(src, file), "utf8");
        assert.ok(!body.includes("LEGACY_TIMEOUT_MS"), `${file} still contains LEGACY_TIMEOUT_MS`);
        assert.equal(
          body.match(/REQUEST_TIMEOUT_MS/g)?.length,
          2,
          `${file} should have 2 occurrences of REQUEST_TIMEOUT_MS`,
        );
      }
    },
  },
  {
    name: "file-ops-tools",
    about:
      "The same multi-file search, inspection, edit and verification using read_file, edit_file and search_files (fileTools: true).",
    world: () => ({
      fileTools: true,
      model: async ({ round }) => {
        if (round === 0)
          return {
            calls: [
              {
                id: id(),
                name: "search_files",
                arguments: { pattern: "LEGACY_TIMEOUT_MS", path: "src" },
              },
            ],
          };
        if (round === 1)
          return {
            calls: [
              {
                id: id(),
                name: "read_file",
                arguments: { path: "src/module-04.ts", offset: 1, limit: 60 },
              },
              {
                id: id(),
                name: "read_file",
                arguments: { path: "src/module-15.ts", offset: 1, limit: 60 },
              },
            ],
          };
        if (round === 2)
          return {
            calls: [
              {
                id: id(),
                name: "edit_file",
                arguments: {
                  path: "src/module-04.ts",
                  old_text:
                    "export const LEGACY_TIMEOUT_MS = 5000;\nexport function timeoutBudget_04(factor: number): number { return LEGACY_TIMEOUT_MS * factor; }",
                  new_text:
                    "export const REQUEST_TIMEOUT_MS = 5000;\nexport function timeoutBudget_04(factor: number): number { return REQUEST_TIMEOUT_MS * factor; }",
                },
              },
              {
                id: id(),
                name: "edit_file",
                arguments: {
                  path: "src/module-15.ts",
                  old_text:
                    "export const LEGACY_TIMEOUT_MS = 5000;\nexport function timeoutBudget_15(factor: number): number { return LEGACY_TIMEOUT_MS * factor; }",
                  new_text:
                    "export const REQUEST_TIMEOUT_MS = 5000;\nexport function timeoutBudget_15(factor: number): number { return REQUEST_TIMEOUT_MS * factor; }",
                },
              },
            ],
          };
        if (round === 3)
          return {
            calls: [
              {
                id: id(),
                name: "search_files",
                arguments: { pattern: "REQUEST_TIMEOUT_MS|LEGACY_TIMEOUT_MS", path: "src" },
              },
            ],
          };
        return {
          text: "Renamed LEGACY_TIMEOUT_MS to REQUEST_TIMEOUT_MS in src/module-04.ts and src/module-15.ts.",
        };
      },
    }),
    async run({ engine, send, dir }) {
      const chat = engine.createChat("file-ops-tools");
      const src = seedCodeWorkspace(join(dir, "workspaces", chat.id));
      await send(
        chat.id,
        "Find every occurrence of LEGACY_TIMEOUT_MS under src/, inspect the matching files, rename it to REQUEST_TIMEOUT_MS, and verify the result.",
      );
      for (const file of ["module-04.ts", "module-15.ts"]) {
        const body = readFileSync(join(src, file), "utf8");
        assert.ok(!body.includes("LEGACY_TIMEOUT_MS"), `${file} still contains LEGACY_TIMEOUT_MS`);
        assert.equal(
          body.match(/REQUEST_TIMEOUT_MS/g)?.length,
          2,
          `${file} should have 2 occurrences of REQUEST_TIMEOUT_MS`,
        );
      }
    },
  },
  {
    name: "file-find",
    about: "Bash find and path search both locate empty staging directories and exclude a decoy.",
    world: () => ({
      fileTools: true,
      toolSelection: { find_paths: "mac-files@1" },
      model: async ({ round, results }) => {
        if (!round)
          return {
            calls: [bash(id(), "find . -type d -name staging ! -path './node_modules/*' | sort")],
          };
        if (round === 1) {
          assert.ok(results[0].content.includes("./apple/staging\n./mail/staging"));
          assert.ok(!results[0].content.includes("./node_modules/staging"));
          return {
            calls: [
              { id: id(), name: "find_paths", arguments: { glob: "staging", kind: "directory" } },
            ],
          };
        }
        const { matches, status } = JSON.parse(results[0].content);
        assert.equal(status, "complete");
        assert.deepEqual(
          matches,
          ["apple/staging", "mail/staging"].map((path) => ({ path, kind: "directory" })),
        );
        return { text: "apple/staging\nmail/staging" };
      },
    }),
    async run({ engine, send, dir }) {
      const chat = engine.createChat("file-find");
      const root = join(dir, "workspaces", chat.id);
      for (const folder of ["apple", "mail", "node_modules"])
        mkdirSync(join(root, folder, "staging"), { recursive: true });
      await send(chat.id, "Find the staging directories.");
      assert.equal(
        engine.listToolCalls(chat.id).find((call) => call.name === "find_paths")?.status,
        "complete",
      );
    },
  },
  {
    name: "file-edit-batch",
    about: "Apply two disjoint edits atomically in one call and grade the resulting file.",
    world: () => ({
      fileTools: true,
      toolSelection: { edit_file: "mac-files@2" },
      model: async ({ round, results }) => {
        if (!round)
          return {
            calls: [
              {
                id: id(),
                name: "edit_file",
                arguments: {
                  path: "config.ini",
                  edits: [
                    { old_text: "timeout=5", new_text: "timeout=9" },
                    { old_text: "queue=mail", new_text: "queue=jobs" },
                  ],
                },
              },
            ],
          };
        assert.deepEqual(JSON.parse(results[0].content).replacements, [1, 1]);
        return { text: "Updated both settings." };
      },
    }),
    async run({ engine, send, dir }) {
      const chat = engine.createChat("file-edit-batch");
      const root = join(dir, "workspaces", chat.id);
      mkdirSync(root, { recursive: true });
      const file = join(root, "config.ini");
      writeFileSync(file, "timeout=5\n# Keep this comment\nqueue=mail\n");
      await send(chat.id, "Update the timeout and queue.");
      assert.equal(readFileSync(file, "utf8"), "timeout=9\n# Keep this comment\nqueue=jobs\n");
    },
  },
  {
    name: "image-3",
    about:
      "Three turns where Turn 1 attaches a PNG and Turns 2-3 ask follow-ups: prompt-cache prefix stability with retained image parts.",
    world: () => ({
      model: async () => ({ text: words("Observed the diagram in the attached screenshot.", 300) }),
    }),
    async run({ engine, send }) {
      const chat = engine.createChat("image");
      const png = Buffer.alloc(4096);
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
      png.writeUInt32BE(13, 8);
      png.write("IHDR", 12, "ascii");
      png.writeUInt32BE(64, 16);
      png.writeUInt32BE(64, 20);
      const att = await engine.addDraftAttachment(chat.id, { filename: "diagram.png", bytes: png });
      await send(chat.id, "Describe this diagram.", { attachmentIds: [att.id] });
      await send(chat.id, "What is in the top-left corner?");
      await send(chat.id, "List the labels shown.");
    },
  },
  {
    name: "heavy-tools-12",
    about:
      "One turn with twelve heavy tool rounds (~14k chars/round) on a 60k window under budget pressure: Tier-1 proactive batch observation masking vs raw growth.",
    world: () => ({
      contextWindow: 60_000,
      model: async ({ round }) =>
        round < 12
          ? {
              text: `Inspecting chunk ${round}.`,
              calls: [
                bash(
                  id(),
                  `node -e "process.stdout.write('chunk_${round}_' + 'x'.repeat(14000) + '\\n')"`,
                ),
              ],
            }
          : { text: "Finished inspecting all 12 chunks." },
    }),
    async run({ engine, send }) {
      await send(engine.createChat("heavy-tools").id, "Inspect all twelve output chunks.");
    },
  },
  {
    name: "memory-write-cache-6",
    about:
      "Six-turn chat in a folder writing and updating memories mid-session: cross-turn prompt-cache prefix stability.",
    world: () => {
      const workspace = createWorkspace();
      tasks.memCacheWorkspace = workspace;
      let turn = 0;
      return {
        home: workspace.home,
        memoryTools: true,
        engineOptions: { memory: memorySystems["learned-v3"] },
        model: async ({ round }) => {
          if (round === 0 && turn === 1) {
            turn++;
            return {
              calls: [
                {
                  id: id(),
                  name: "memory_write",
                  arguments: {
                    op: "add",
                    name: "release-window",
                    text: "Releases deploy on Tuesdays at 14:00 UTC.",
                    reason: "User decided.",
                  },
                },
              ],
            };
          }
          if (round === 0 && turn === 3) {
            turn++;
            return {
              calls: [
                {
                  id: id(),
                  name: "memory_write",
                  arguments: {
                    op: "add",
                    name: "staging-region",
                    text: "Staging runs in eu-west-1 behind the internal VPN.",
                    reason: "User decided.",
                  },
                },
              ],
            };
          }
          if (round === 0) turn++;
          return { text: words("Noted and applied to the plan.", 350) };
        },
      };
    },
    async run({ engine, send }) {
      const { folders } = await engine.createFolder("Cache", null, tasks.memCacheWorkspace.folder);
      const chat = engine.createChat("mem-cache", { folderId: folders[0].id });
      for (let i = 0; i < 6; i++)
        await send(chat.id, `Turn ${i}: ${words("continue reviewing architecture details", 240)}`);
    },
  },
];
