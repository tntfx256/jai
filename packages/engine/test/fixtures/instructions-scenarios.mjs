// The requests that prove instructions `none@1` sends what the engine sent before the instructions slot existed (instructions.test.mjs). Each scenario
// opens a fresh engine on a fresh home, sends one message, and keeps the messages of the request it made, with the temp folder replaced by
// a placeholder. They were recorded on the commit before the slot (fixtures/instructions-none.json, with that commit) by
// record-instructions-none.mjs; record again only when today's requests are meant to change.
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createWorkspaceKnowledge } from "../../src/workspace-knowledge.ts";

// The recorder also copies this scenario into reference commits predating host composition.
const hasHostComposition = existsSync(
  new URL("../../../core/src/engine-defaults.ts", import.meta.url),
);
const { ChatEngine } = hasHostComposition
  ? { ChatEngine: (await import("./engine.mjs")).FixtureChatEngine }
  : await import("../../src/index.ts");
const { createMacTools } = hasHostComposition
  ? await import("../../../core/src/mac-tools.ts")
  : await import("../../src/tools/index.ts");

const route = { id: "one", provider: "test", account: "A", model: "model", efforts: ["low"] };

/** Home layouts: the shared guide, a project guide, both, or no workspace at all. */
export const SCENARIOS = Object.freeze({
  "shared and project guides": {
    shared: "Shared guide: act on requests.",
    project: "Project guide.",
  },
  "project guide only": { shared: null, project: "Project guide." },
  "no workspace": { workspace: false, shared: "Shared guide: act on requests." },
});

/**
 * Sends one message in a fresh engine and returns the request's messages and tool names, and the reply's metrics. `engineOptions`
 * is spread into the engine's options (the instructions, for the slot's tests).
 */
export async function requestFor(name, engineOptions = {}) {
  const scenario = SCENARIOS[name];
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-instructions-")));
  const home = path.join(dir, "home");
  const folder = path.join(home, "project");
  await fs.mkdir(folder, { recursive: true });
  if (scenario.shared != null) {
    await fs.mkdir(path.join(home, ".agents"), { recursive: true });
    await fs.writeFile(path.join(home, ".agents", "AGENTS.md"), scenario.shared);
  }
  if (scenario.project != null)
    await fs.writeFile(path.join(folder, "AGENTS.md"), scenario.project);
  const registry = createMacTools({ workspaceRoot: path.join(dir, "scratch") });
  let captured = null;
  const engine = new ChatEngine({
    dbPath: path.join(dir, "db"),
    routes: [route],
    toolRegistry: registry,
    workspaceKnowledge: createWorkspaceKnowledge({ home }),
    transport: {
      async run({ messages, tools }) {
        captured ??= {
          messages: messages.map((m) => ({ ...m })),
          tools: (tools?.definitions ?? []).map((d) => d.name),
        };
        return "Done.";
      },
    },
    ...engineOptions,
  });
  try {
    const chat = engine.createChat("Instructions");
    if (scenario.workspace !== false) await engine.setChatWorkspace(chat.id, folder);
    await engine.send(chat.id, "Please check the plan.", route.id);
    await engine.whenIdle();
    const reply = engine.getChat(chat.id).messages.at(-1);
    const text = JSON.stringify({ ...captured, metrics: reply?.metrics ?? null }).replaceAll(
      dir,
      "<dir>",
    );
    return JSON.parse(text);
  } finally {
    engine.interruptRuns();
    await engine.whenIdle();
    engine.close();
    await registry.shutdown();
    await fs.rm(dir, { recursive: true, force: true });
  }
}
