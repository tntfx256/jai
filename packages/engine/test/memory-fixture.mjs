import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { PERSONAL_STORE } from "../../plugins/memory/src/learned-store.ts";
import { createMacTools } from "../../core/src/mac-tools.ts";
import { createWorkspaceKnowledge } from "../src/workspace-knowledge.ts";

// Shared by the memory_write tests: a real engine, tool registry and workspace knowledge, with a hand-written memory.
export const route = { id: "one", provider: "test", account: "A", model: "model" };
export const call = (tools, name, id, args) => tools.call({ name, id, arguments: args });
export const reason = "The user said so.";
/** The JSON list a refused add returns after its first line. */
export const listed = (content) => JSON.parse(content.slice(content.indexOf("\n") + 1));
/**
 * One turn of an agent with this brief, as agent_start begins it: `text` is what wakes it (its last user message holds it). The agent is
 * of `starter`, or of a chat made for it. Its report then wakes that chat.
 */
export async function runAgent(engine, text, { brief, acceptance = null, starter } = {}) {
  const id = randomUUID(),
    now = new Date().toISOString();
  engine.db
    .prepare(
      "INSERT INTO chats(id,title,auto_title,role,parent_chat_id,brief,acceptance,work_state,created_at,updated_at,last_used_at) VALUES(?,'Agent',0,'agent',?,?,?,'working',?,?,?)",
    )
    .run(id, starter ?? engine.createChat("Starter").id, brief, acceptance, now, now, now);
  engine.insertEvent(id, { kind: "agent_kickoff", sender: "engine", payload: { content: text } });
  await engine.wake(id);
  const turnId = engine.db
    .prepare("SELECT id FROM messages WHERE chat_id=? AND role='assistant' ORDER BY rowid DESC")
    .get(id).id;
  return { chat: { id }, turnId };
}
/** The script registered for a request, by the text its last user message holds. */
export const scriptFor = (scripts, messages) => {
  const last = messages.findLast((m) => m.role === "user")?.content ?? "";
  return (
    scripts.get(last) ??
    [...scripts].find(([text]) => last.endsWith(text) && /not from/.test(last))?.[1]
  );
};
/** Each chat turn runs the script registered for its last user message. */
export async function fixture(t, options = {}) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-memory-write-")));
  const home = path.join(dir, "home");
  await fs.mkdir(path.join(home, ".agents", "memories"), { recursive: true });
  await fs.writeFile(
    path.join(home, ".agents", "memories", "style.md"),
    "Answer in plain sentences, not bullet fragments.\n",
  );
  const registry = createMacTools({ workspaceRoot: path.join(dir, "scratch") });
  const scripts = new Map(),
    requests = [],
    engines = [];
  const open = () => {
    const engine = new FixtureChatEngine({
      dbPath: path.join(dir, "chats.sqlite"),
      routes: [route],
      retriever: null,
      toolRegistry: registry,
      workspaceKnowledge: createWorkspaceKnowledge({ home }),
      ...options,
      transport: {
        run: async ({ messages, tools }) => {
          requests.push(messages);
          const text = messages.findLast((m) => m.role === "user")?.content;
          return (await scripts.get(text)?.(tools)) ?? "ok";
        },
      },
    });
    engines.push(engine);
    return engine;
  };
  const engine = open();
  t.after(async () => {
    for (const e of engines)
      if (!e.closed) {
        e.interruptRuns();
        await e.whenIdle();
        e.close();
      }
    await registry.shutdown();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const f = { dir, home, engine, storeId: PERSONAL_STORE, requests, open };
  /** Sends `text` in a new chat (or in `chat`), running `script` with that turn's tools. */
  f.turn = async (text, script, { chat = null, on = f.engine } = {}) => {
    const target = chat ?? on.createChat("Chat");
    const results = [];
    scripts.set(text, async (tools) => {
      await script?.(tools, results, target);
      return "ok";
    });
    await on.send(target.id, text, route.id);
    return { results, request: requests.at(-1), chat: target };
  };
  return f;
}
