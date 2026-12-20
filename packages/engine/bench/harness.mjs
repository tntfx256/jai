// A deterministic benchmark of the harness itself. A scripted model answers through the real engine, the real tool loop and
// the real tools, so every number below is produced by JAI's own code: how many requests a task takes, how large they are,
// and how much of each request repeats an earlier one (what a provider's prompt cache could serve). No provider is called.
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FixtureChatEngine } from "../test/fixtures/engine.mjs";
import { estimateMediaTokens } from "@jai/plugin-api/media";
import { formatMaskedToolResult, runRounds } from "../src/rounds.ts";
import { ToolRegistry, toolContracts } from "../src/tools/registry.ts";
import { createBashTool } from "@jai/bash-plugin/bash";
import {
  createBatchEditTool,
  createCompleteSearchTool,
  createFileTools,
  createStreamingReadTool,
} from "@jai/files-plugin/files";
import { createFindPathsTool } from "@jai/files-plugin/find-paths";
import { agentTools } from "../src/tools/agents.ts";
import { learningTools } from "../src/tools/chat.ts";
import { createWorkspaceKnowledge } from "../src/workspace-knowledge.ts";

/** Length of the longest common prefix of two strings. */
export function commonPrefix(a, b) {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}

/** A tool that stands for a read-only lookup with a fixed latency, so parallel dispatch shows in the wall time. */
export const lookupContract = {
  name: "lookup",
  description: "Look up one key.",
  parallel: true,
  inputSchema: {
    type: "object",
    properties: { key: { type: "string", maxLength: 100 } },
    required: ["key"],
    additionalProperties: false,
  },
  parse(input) {
    if (typeof input?.key !== "string") throw Error("Invalid key for lookup.");
    return { key: input.key };
  },
};
const lookup = (latencyMs) => ({
  id: "bench-lookup",
  version: "1",
  execute: async ({ key }) => {
    await new Promise((resolve) => setTimeout(resolve, latencyMs));
    return { content: `value of ${key}` };
  },
});

/**
 * One task's world: an engine on a fresh database, the tools, and a transport whose model is the task's script.
 * model({ request, round, results, compaction }) returns { text, calls } for one request.
 */
export function createWorld({
  model,
  contextWindow = 200_000,
  lookupMs = 40,
  home,
  fileTools = false,
  memoryTools = false,
  toolSelection = {},
  engineOptions = {},
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "jai-bench-"));
  const requests = [];
  const transport = {
    run(request) {
      const wire = {
        tools: request.tools?.definitions ?? [],
        messages: request.messages.map(({ role, content, instructions, parts }) => ({
          role,
          content,
          ...(instructions ? { instructions } : {}),
          ...(parts?.length ? { parts } : {}),
        })),
      };
      const semanticSize = () => {
        if (!wire.messages.some((m) => m.parts?.length)) return JSON.stringify(wire).length;
        const stripped = {
          tools: wire.tools,
          messages: wire.messages.map((m) =>
            m.parts?.length
              ? {
                  ...m,
                  parts: m.parts.map((p) => (p.type === "text_file" ? p : { ...p, data: "" })),
                }
              : m,
          ),
        };
        let mediaChars = 0;
        for (const m of wire.messages) {
          for (const p of m.parts ?? []) {
            if (p.type !== "text_file") mediaChars += estimateMediaTokens(p, request.route) * 4;
          }
        }
        return JSON.stringify(stripped).length + mediaChars;
      };
      const compaction =
        !request.tools &&
        (request.messages.at(-1)?.content ?? "").startsWith("Summarize the historical source");
      let round = 0,
        results = [];
      const resultBatches = [];
      const maskedCalls = new Set();
      const session = {
        size: semanticSize(),
        contextWindow: request.route.contextWindow,
        async send({ onText }) {
          const text = JSON.stringify(wire);
          const cached = requests.reduce(
            (best, earlier) => Math.max(best, commonPrefix(text, earlier.text)),
            0,
          );
          requests.push({ text, chars: text.length, cached, compaction });
          const step = await model({ request, round: round++, results, compaction });
          if (step.text) onText(step.text);
          const calls = step.calls ?? [];
          if (calls.length)
            wire.messages.push({ role: "assistant", content: step.text ?? "", calls });
          return {
            calls,
            chars: JSON.stringify(calls).length + (step.text?.length ?? 0),
            usage: {
              inputTokens: Math.ceil(text.length / 4),
              outputTokens: Math.ceil((step.text?.length ?? 0) / 4),
              cachedTokens: Math.floor(cached / 4),
            },
          };
        },
        results(list) {
          results = list;
          const batch = [];
          for (const r of list) {
            const wireIdx = wire.messages.length;
            wire.messages.push({
              role: "tool",
              id: r.call.id,
              content: r.content,
              isError: r.isError,
            });
            batch.push({
              wireIdx,
              callId: r.call.id,
              name: r.call.name,
              content: r.content,
              isError: r.isError,
              ...(r.spill ? { spill: r.spill } : {}),
            });
          }
          resultBatches.push(batch);
        },
        maskableChars(keepPreviousRounds) {
          const cutoff = resultBatches.length - Math.max(0, keepPreviousRounds);
          if (cutoff <= 0) return 0;
          let reclaimable = 0;
          for (let i = 0; i < cutoff; i++) {
            for (const entry of resultBatches[i]) {
              if (maskedCalls.has(entry.callId)) continue;
              const msg = wire.messages[entry.wireIdx];
              if (!msg || typeof msg.content !== "string") continue;
              const stub = formatMaskedToolResult({
                name: entry.name,
                callId: entry.callId,
                content: entry.content,
                isError: entry.isError,
                spill: entry.spill,
              });
              if (stub.length < msg.content.length) reclaimable += msg.content.length - stub.length;
            }
          }
          return reclaimable;
        },
        maskObservations(keepPreviousRounds) {
          const cutoff = resultBatches.length - Math.max(0, keepPreviousRounds);
          if (cutoff <= 0) return 0;
          let reclaimed = 0;
          for (let i = 0; i < cutoff; i++) {
            for (const entry of resultBatches[i]) {
              if (maskedCalls.has(entry.callId)) continue;
              const msg = wire.messages[entry.wireIdx];
              if (!msg || typeof msg.content !== "string") continue;
              const stub = formatMaskedToolResult({
                name: entry.name,
                callId: entry.callId,
                content: entry.content,
                isError: entry.isError,
                spill: entry.spill,
              });
              if (stub.length < msg.content.length) {
                reclaimed += msg.content.length - stub.length;
                msg.content = stub;
              }
              maskedCalls.add(entry.callId);
            }
          }
          return reclaimed;
        },
        steer(messages) {
          const items = messages
            .filter((m) => typeof m === "string" && m.trim().length > 0)
            .map((content) => ({ role: "user", content }));
          if (!items.length) return 0;
          wire.messages.push(...items);
          return JSON.stringify(items).length;
        },
      };
      return runRounds(session, { ...request, retry: { attempts: 0 } });
    },
  };
  const registry = new ToolRegistry([...toolContracts, lookupContract])
    .register("bash", createBashTool({ workspaceRoot: join(dir, "workspaces") }))
    .register("lookup", lookup(lookupMs));
  if (fileTools) {
    const workspaceRoot = join(dir, "workspaces");
    for (const [slot, tool] of Object.entries(createFileTools({ workspaceRoot }))) {
      registry.register(slot, tool);
    }
    registry.register("read_file", createStreamingReadTool({ workspaceRoot }));
    registry.register("search_files", createCompleteSearchTool({ workspaceRoot }));
    registry.register("edit_file", createBatchEditTool({ workspaceRoot }));
    if (toolSelection.find_paths)
      registry.register("find_paths", createFindPathsTool({ workspaceRoot }));
    const { skill_read: _skill, ...fileSelection } = toolSelection;
    registry.select(fileSelection);
  }
  for (const [slot, tool] of Object.entries(agentTools)) registry.register(slot, tool);
  if (memoryTools) {
    for (const [slot, tool] of Object.entries(learningTools)) registry.register(slot, tool);
    registry.register("memory_read", {
      id: "jai-workspace-memory",
      version: "1",
      execute: (input, { memory }) => memory.readMemory(input),
    });
    registry.register("memory_search", {
      id: "jai-workspace-memory-search",
      version: "1",
      execute: (input, { memory }) => memory.searchMemory(input),
    });
    registry.register("chat_search", {
      id: "jai-chat-history-search",
      version: "1",
      execute: (input, { history }) => history.searchHistory(input),
    });
  }
  registry.register("skill_read", {
    id: "jai-workspace-skill",
    version: "1",
    execute: (input, { knowledge }) => knowledge.readSkill(input),
  });
  registry.register("skill_read", {
    id: "jai-workspace-skill",
    version: "2",
    contractVersion: "2",
    execute: (input, { knowledge }) => knowledge.readSkillPage(input),
  });
  if (toolSelection.skill_read) registry.select({ skill_read: toolSelection.skill_read });
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "chats.sqlite"),
    transport,
    routes: [
      { id: "bench", provider: "bench", model: "scripted", contextWindow, supportsImages: true },
    ],
    toolRegistry: registry,
    retriever: null,
    ...(home ? { workspaceKnowledge: createWorkspaceKnowledge({ home }) } : {}),
    ...engineOptions,
  });
  return { engine, requests, dir };
}

/** Runs one task and returns its measurements. */
export async function runTask(task, { toolSelection } = {}) {
  const options = task.world?.() ?? {};
  const world = createWorld({
    ...options,
    toolSelection: { ...options.toolSelection, ...toolSelection },
  });
  const started = performance.now();
  let turns = 0;
  const send = async (chatId, text, options) => {
    turns++;
    const result = await world.engine.send(chatId, text, undefined, options);
    await world.engine.whenIdle();
    return result;
  };
  await task.run({ ...world, send });
  await world.engine.whenIdle();
  const ms = performance.now() - started;
  const replies = world.engine.db
    .prepare("SELECT count(*) AS n FROM messages WHERE role='assistant' AND status='complete'")
    .get().n;
  const failed = world.engine.db
    .prepare("SELECT count(*) AS n FROM messages WHERE role='assistant' AND status<>'complete'")
    .get().n;
  const toolCalls = world.engine.db.prepare("SELECT count(*) AS n FROM tool_calls").get().n;
  const model = world.requests.filter((r) => !r.compaction),
    compaction = world.requests.filter((r) => r.compaction);
  const chars = model.reduce((n, r) => n + r.chars, 0),
    cached = model.reduce((n, r) => n + r.cached, 0);
  await world.engine.shutdown();
  world.engine.close();
  return {
    task: task.name,
    turns,
    replies,
    failed,
    modelRequests: model.length,
    compactionRequests: compaction.length,
    toolCalls,
    requestChars: chars,
    freshChars: chars - cached,
    repeatedShare: chars ? +(cached / chars).toFixed(3) : 0,
    firstRequestChars: model[0]?.chars ?? 0,
    largestRequestChars: model.reduce((n, r) => Math.max(n, r.chars), 0),
    compactionChars: compaction.reduce((n, r) => n + r.chars, 0),
    ms: Math.round(ms),
  };
}

/** Writes a small workspace under a fresh home: guides, memories with frontmatter, and skills. */
export function createWorkspace({ memories = 12, memoryChars = 3000, skills = 3 } = {}) {
  const home = mkdtempSync(join(tmpdir(), "jai-bench-home-"));
  const folder = join(home, "project");
  mkdirSync(join(folder, ".agents", "memories"), { recursive: true });
  mkdirSync(join(home, ".agents"), { recursive: true });
  writeFileSync(
    join(home, ".agents", "AGENTS.md"),
    "# Shared guide\n\n" + "Answer briefly and verify before claiming. ".repeat(40),
  );
  writeFileSync(
    join(folder, "AGENTS.md"),
    "# Project guide\n\n" + "Run the checks before a change is called done. ".repeat(50),
  );
  const topics = [
    "billing",
    "deploy",
    "testing",
    "design",
    "accounts",
    "search",
    "reports",
    "mobile",
    "pricing",
    "hiring",
    "legal",
    "support",
  ];
  for (let i = 0; i < memories; i++) {
    const topic = topics[i % topics.length];
    writeFileSync(
      join(folder, ".agents", "memories", `${topic}-${i}.md`),
      `---\nname: ${topic}-${i}\ndescription: What was decided about ${topic} for the project and why.\n---\n\n` +
        `Notes on ${topic} for the project: the project team agreed the ${topic} process. `
          .repeat(Math.ceil(memoryChars / 75))
          .slice(0, memoryChars),
    );
  }
  for (let i = 0; i < skills; i++) {
    mkdirSync(join(folder, ".agents", "skills", `skill-${i}`), { recursive: true });
    writeFileSync(
      join(folder, ".agents", "skills", `skill-${i}`, "SKILL.md"),
      `---\nname: skill-${i}\ndescription: How to do procedure ${i} in this project, step by step.\n---\n\n# Procedure ${i}\n\nDo the steps.`,
    );
  }
  return { home, folder };
}
