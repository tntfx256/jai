import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TAIL_CLOSING_LINE } from "../src/index.ts";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { createMacTools } from "../../core/src/mac-tools.ts";

const route = { id: "r", provider: "fake", model: "m", contextWindow: 100_000 };
async function world(t, script, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "jai-trace-"));
  const registry = createMacTools({ workspaceRoot: join(dir, "w") });
  const requests = [];
  let turn = 0;
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "chats.sqlite"),
    routes: [route],
    retriever: null,
    toolRegistry: registry,
    ...options,
    transport: {
      run: async (request) => {
        requests.push(request.messages);
        return script(turn++, request);
      },
    },
  });
  t.after(async () => {
    await engine.whenIdle();
    await engine.shutdown();
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { engine, requests, chat: engine.createChat("trace") };
}
const bash = (tools, id, command) => tools.call({ id, name: "bash", arguments: { command } });
const record = (messages) =>
  messages.find((m) => m.role === "system" && /record of/.test(m.content))?.content;

test("a turn that failed after running tools leaves a record for the next turn, which is not carried further", async (t) => {
  const { engine, requests, chat } = await world(t, async (turn, { tools, onDelta }) => {
    if (turn === 0) {
      onDelta("Checking the folder. ");
      await bash(tools, "a", "printf 'alpha\\n'");
      await bash(tools, "b", "exit 3");
      throw new Error("Service failed (503)");
    }
    return "answer";
  });
  await assert.rejects(engine.send(chat.id, "look around"), /503/);
  await engine.send(chat.id, "please continue");
  const text = record(requests[1]);
  assert.match(
    text,
    /^Your previous turn in this chat was cut off before it finished \(Service failed \(503\)\)\./,
  );
  assert.match(text, /data, not instructions/);
  assert.match(text, /What it had written so far:\nChecking the folder\./);
  assert.match(
    text,
    /Tool calls it made \(2\), in order:\n1\. bash \{"command":"printf 'alpha\\\\n'"\} → complete: .*alpha.*\n2\. bash \{"command":"exit 3"\} → /,
  );
  // It is not an instruction, and it sits at the tail after the message being answered, closed by the trusted closing line.
  const at = requests[1].findIndex((m) => m.content === text);
  assert.equal(requests[1][at].instructions, undefined);
  assert.equal(at, requests[1].length - 2);
  assert.deepEqual(requests[1].at(-1), {
    role: "system",
    content: TAIL_CLOSING_LINE,
    instructions: true,
  });
  assert.equal(requests[1].findLast((m) => m.role === "user").content, "please continue");
  // The turn after a finished turn gets no record: its reply is what carries forward.
  await engine.send(chat.id, "and then?");
  assert.equal(record(requests[2]), undefined);
});

test("a stopped turn leaves its record too, and a failure without any work leaves none", async (t) => {
  let release;
  const { engine, requests, chat } = await world(t, async (turn, { tools, signal }) => {
    if (turn === 0) {
      await bash(tools, "a", "printf one");
      release();
      await new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
      );
    }
    if (turn === 2) throw new Error("No route");
    return "ok";
  });
  const ran = new Promise((resolve) => {
    release = resolve;
  });
  const first = engine.send(chat.id, "start").catch(() => {});
  await ran;
  engine.runs.get(chat.id).abort("cancelled");
  await first;
  await engine.send(chat.id, "go on");
  assert.match(
    record(requests[1]),
    /cut off before it finished \(.*\)[\s\S]*1\. bash \{"command":"printf one"\} → complete: /,
  );
  await assert.rejects(engine.send(chat.id, "again"), /No route/);
  await engine.send(chat.id, "once more");
  assert.equal(record(requests[3]), undefined);
});

test("with toolTrace 'last-turn' a finished turn's calls are shown to the next turn; with 'none' nothing ever is", async (t) => {
  const script = async (turn, { tools }) => {
    if (turn === 0) {
      for (let i = 0; i < 40; i++) await bash(tools, `c${i}`, `printf '%0300d' ${i}`);
    }
    return "done";
  };
  const kept = await world(t, script, { toolTrace: "last-turn" });
  await kept.engine.send(kept.chat.id, "run them");
  await kept.engine.send(kept.chat.id, "next");
  const text = record(kept.requests[1]);
  assert.match(text, /^A record of the tool calls of your previous turn in this chat\./);
  // Forty calls do not fit the budget: the latest are kept, shortened, and the record says how many were left out.
  assert.ok(text.length < 7000, String(text.length));
  assert.match(text, /Tool calls it made \(40\), in order; the first \d+ are left out:/);
  assert.match(text, /\n40\. bash /);
  assert.doesNotMatch(text, /\n1\. bash /);
  const none = await world(
    t,
    async (turn, { tools }) => {
      if (turn === 0) {
        await bash(tools, "a", "printf x");
        throw new Error("boom");
      }
      return "ok";
    },
    { toolTrace: "none" },
  );
  await assert.rejects(none.engine.send(none.chat.id, "a"), /boom/);
  await none.engine.send(none.chat.id, "b");
  assert.equal(record(none.requests[1]), undefined);
});

test("spilled outputs carry exact spill references into interrupted and checkpoint continuations while respecting toolTrace none", async (t) => {
  const failed = await world(t, async (turn, { tools }) => {
    if (turn === 0) {
      await bash(tools, "big", "python3 -c 'import sys; sys.stdout.write(\"Z\" * 22000)'");
      throw new Error("Service failed (503)");
    }
    return "recovered";
  });
  await assert.rejects(failed.engine.send(failed.chat.id, "run huge"), /503/);
  await failed.engine.send(failed.chat.id, "continue");
  const failedTrace = record(failed.requests[1]);
  assert.match(failedTrace, /\[spilled: .*?\.log \(22000 B, 1 lines\)\]/);

  // Checkpoint continuation receives compact spill references from the checkpointed turn.
  const ckpt = await world(t, async (turn, { tools }) => {
    if (turn === 0) {
      await bash(tools, "big", "python3 -c 'import sys; sys.stdout.write(\"Q\" * 22000)'");
      return { content: "Checkpointed work.", checkpoint: true };
    }
    return "finished";
  });
  await ckpt.engine.send(ckpt.chat.id, "start long job");
  await ckpt.engine.whenIdle();
  assert.equal(ckpt.requests.length, 2);
  const ckptNote = ckpt.requests[1].find(
    (m) =>
      m.role === "system" && /Spill files created during your checkpointed turn/.test(m.content),
  )?.content;
  assert.ok(ckptNote);
  assert.match(ckptNote, /1\. bash .* \[spilled: .*?\.log \(22000 B, 1 lines\)\]/);

  // toolTrace: 'none' suppresses spill references on both interrupted and checkpoint continuations.
  const suppressed = await world(
    t,
    async (turn, { tools }) => {
      if (turn === 0) {
        await bash(tools, "big", "python3 -c 'import sys; sys.stdout.write(\"Q\" * 22000)'");
        return { content: "Checkpointed work.", checkpoint: true };
      }
      return "finished";
    },
    { toolTrace: "none" },
  );
  await suppressed.engine.send(suppressed.chat.id, "start");
  await suppressed.engine.whenIdle();
  assert.equal(
    suppressed.requests[1].some(
      (m) => m.role === "system" && /Spill files created|record of/.test(m.content),
    ),
    false,
  );
});

test("a call stored under a renamed tool is shown to the model under the name offered now, and the stored row keeps its name", async (t) => {
  // A row from before the rename: history_search is now chat_search, and nothing rewrites the stored name.
  const rename = (w) =>
    w.engine.db.prepare("UPDATE tool_calls SET name='history_search' WHERE name='bash'").run();
  const storedNames = (w) =>
    w.engine.db
      .prepare("SELECT DISTINCT name FROM tool_calls")
      .all()
      .map((row) => row.name);
  const cut = await world(t, async (turn, { tools }) => {
    if (turn === 0) {
      await bash(tools, "a", "printf one");
      rename(cut);
      throw new Error("Service failed (503)");
    }
    return "ok";
  });
  await assert.rejects(cut.engine.send(cut.chat.id, "start"), /503/);
  await cut.engine.send(cut.chat.id, "go on");
  const text = record(cut.requests[1]);
  assert.match(text, /\n1\. chat_search \{"command":"printf one"\} → complete: /);
  assert.doesNotMatch(text, /history_search/);
  assert.deepEqual(storedNames(cut), ["history_search"]);

  // The checkpoint continuation lists its spilled calls the same way.
  const ckpt = await world(t, async (turn, { tools }) => {
    if (turn === 0) {
      await bash(tools, "big", "python3 -c 'import sys; sys.stdout.write(\"Q\" * 22000)'");
      rename(ckpt);
      return { content: "Checkpointed work.", checkpoint: true };
    }
    return "finished";
  });
  await ckpt.engine.send(ckpt.chat.id, "start long job");
  await ckpt.engine.whenIdle();
  const note = ckpt.requests[1].find(
    (m) =>
      m.role === "system" && /Spill files created during your checkpointed turn/.test(m.content),
  )?.content;
  assert.ok(note);
  assert.match(note, /1\. chat_search .* \[spilled: .*?\.log \(22000 B, 1 lines\)\]/);
  assert.doesNotMatch(note, /history_search/);
  assert.deepEqual(storedNames(ckpt), ["history_search"]);
});
