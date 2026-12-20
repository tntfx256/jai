import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexCut } from "../../plugins/context/src/context-systems.ts";
import { contextSystems } from "../../plugins/context/src/slots.ts";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { runRounds } from "../src/rounds.ts";
import { exchangeOf } from "../src/tool-exchange.ts";
import { createMacTools } from "../../core/src/mac-tools.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { TurnTools } from "../src/tools/run.ts";
import { formatSpillPreview } from "@jai/plugin-api/spill";

// How long a tool result may be is the context choice's (docs/context-choice-plan.md, result departure 3): TurnTools cuts at the
// choice's limit, and the tool loop keeps what it was given.

const mac = { skip: process.platform !== "darwin" && "bash needs macOS" };
const WINDOW = 500_000;
const route = { id: "r", provider: "test", model: "m", contextWindow: WINDOW };

const temp = (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jai-result-limit-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const filesUnder = (dir) => {
  try {
    return readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name));
  } catch {
    return [];
  }
};
/** A text of `length` characters whose start, middle and end differ, so a cut shows. */
const textOf = (length) =>
  "a".repeat(Math.floor(length / 3)) +
  "b".repeat(Math.floor(length / 3)) +
  "c".repeat(length - 2 * Math.floor(length / 3));

/** A registry of one tool, `long`, that returns what `make` gives it. */
function registryOf(make, capability) {
  return new ToolRegistry([
    {
      name: "long",
      description: "long",
      inputSchema: { type: "object", properties: {} },
      parse: (input) => input,
      ...(capability ? { capability } : {}),
    },
  ]).register("long", { id: "long", version: "1", execute: async () => make() });
}

/** A turn's tools under a choice, wired as the engine wires them. */
function turn(choice, { registry, spillRoot, capability }) {
  const slot = contextSystems[choice];
  const rows = [];
  const tools = new TurnTools({
    bindings: registry.snapshot(),
    history: {
      start: { run() {} },
      finish: { run: (...args) => rows.push(args) },
      setSpill: { run() {} },
    },
    chatId: "chat",
    messageId: "message",
    signal: new AbortController().signal,
    spillRoot,
    capabilities: capability ? { [capability]: () => ({}) } : {},
    ...(slot.resultChars !== undefined
      ? { resultRule: { chars: slot.resultChars, shape: slot.shapeResult } }
      : {}),
  });
  return { slot, tools, rows };
}

/** One call through the tool loop: the result as the model is sent it. */
async function sentToModel(bridge, contextBudget, call, size = 100) {
  const sent = [];
  let requests = 0;
  const session = {
    size,
    contextWindow: WINDOW,
    async send({ onText }) {
      if (requests++) {
        onText("done");
        return { calls: [], chars: 4 };
      }
      return { calls: [{ id: "c1", arguments: {}, ...call }], chars: 40 };
    },
    results(list) {
      sent.push(...list.map((result) => result.content));
    },
  };
  await runRounds(session, {
    tools: bridge,
    ...(contextBudget ? { contextBudget } : {}),
    retry: { attempts: 0 },
  });
  assert.equal(sent.length, 1);
  return sent[0];
}

/** One `long` result under a choice: what TurnTools answers, what the model is then sent, the stored row and the files written. */
async function run(t, choice, content, { capability, result = {}, size } = {}) {
  const spillRoot = join(temp(t), "spills");
  const registry = registryOf(() => ({ content, ...result }), capability);
  const { slot, tools, rows } = turn(choice, { registry, spillRoot, capability });
  return tools.withTools(route, async (bridge) => {
    // The same call ID twice is one call: the second answer is the first one's.
    const response = await bridge.call({ id: "c1", name: "long", arguments: {} });
    const model = await sentToModel(bridge, slot.budget(route), { name: "long" }, size);
    const [status, stored, storedSpill] = rows[0];
    return { response, model, status, stored, storedSpill, files: filesUnder(spillRoot), slot };
  });
}

test("each slot names the limit its reply budget carries, with a known and an unknown window", () => {
  const limits = { "jai@1": undefined, "claude-code@1": 50_000, "codex@1": 48_000 };
  for (const [choice, chars] of Object.entries(limits)) {
    const slot = contextSystems[choice];
    assert.equal(slot.resultChars, chars, choice);
    for (const on of [route, { contextWindow: 200_000, provider: "claude" }, {}])
      assert.equal(slot.budget(on)?.resultChars, slot.resultChars, choice);
  }
});

test("Claude Code keeps a result of 50,000 characters whole, through the turn's tools and the tool loop", async (t) => {
  for (const length of [16_001, 50_000]) {
    const content = textOf(length);
    const out = await run(t, "claude-code@1", content);
    assert.equal(out.response.content, content);
    assert.equal(out.model, content);
    assert.equal(out.stored, content);
    assert.equal(out.response.spill, undefined);
    assert.deepEqual(out.files, []);
  }
});

test("Claude Code at 50,001: a preview that names a file with the whole text, written once", async (t) => {
  const content = textOf(50_001);
  const out = await run(t, "claude-code@1", content);
  assert.equal(out.files.length, 1);
  assert.equal(readFileSync(out.files[0], "utf8"), content);
  assert.equal(out.response.spill.path, out.files[0]);
  assert.equal(JSON.parse(out.storedSpill).path, out.files[0]);
  assert.equal(
    out.response.content,
    out.slot.shapeResult(content, () => out.files[0]),
  );
  assert.match(out.response.content, /^\[Output too large \(50001 characters\)/);
  assert.ok(out.response.content.length < 2_400);
  assert.equal(out.model, out.response.content);
  assert.equal(out.stored, out.response.content);

  // A later turn shows the stored row as it is: the path is in the preview, so it is not appended again.
  const [exchange] = exchangeOf(
    [
      {
        id: "c1",
        name: "long",
        arguments: "{}",
        status: "complete",
        result: out.stored,
        spill: out.storedSpill,
      },
    ],
    WINDOW,
    undefined,
    contextSystems["claude-code@1"],
  );
  assert.equal(exchange.result, out.stored);
  assert.equal(exchange.result.split(out.files[0]).length, 2);
});

test("Claude Code names the file a tool already wrote, and writes no second one", async (t) => {
  const spill = { path: "/tmp/the-tools-own.log", bytes: 60_000, lines: 1 };
  const out = await run(t, "claude-code@1", textOf(60_000), { result: { spill } });
  assert.match(out.response.content, /The whole output is in \/tmp\/the-tools-own\.log/);
  assert.deepEqual(out.response.spill, spill);
  assert.equal(out.model, out.response.content);
  assert.deepEqual(out.files, []);
});

test("Codex keeps 48,000 characters whole and cuts 48,001 in the middle with its marker, keeping the whole in a file", async (t) => {
  const whole = textOf(48_000);
  const kept = await run(t, "codex@1", whole);
  assert.equal(kept.response.content, whole);
  assert.equal(kept.model, whole);
  const long = textOf(48_001);
  const cut = await run(t, "codex@1", long);
  assert.equal(cut.response.content, codexCut(long));
  assert.match(cut.response.content, /…\d+ tokens truncated…/);
  assert.equal(cut.response.content.match(/tokens truncated/g).length, 1);
  assert.equal(cut.model, cut.response.content);
  assert.equal(cut.stored, cut.response.content);
  assert.deepEqual(kept.files, []);
  assert.equal(cut.files.length, 1);
  assert.equal(readFileSync(cut.files[0], "utf8"), long);
  assert.equal(JSON.parse(cut.storedSpill).path, cut.files[0]);
});

test("cut again for lack of room, a result still names a file with what the tool returned, not the choice's cut", async (t) => {
  // 40,000 units under Codex's line on this window: the tool loop keeps at most half of them.
  const size = contextSystems["codex@1"].budget(route).soft * 4 - 40_000;
  const content = textOf(60_000);
  const out = await run(t, "codex@1", content, { size });
  assert.ok(out.model.length < 24_000);
  assert.equal(out.files.length, 1);
  assert.ok(out.model.includes(out.files[0]));
  assert.equal(readFileSync(out.files[0], "utf8"), content);
});

test("a preview says so when its file holds less than the whole", async (t) => {
  const out = await run(t, "claude-code@1", textOf(2_200_000));
  assert.match(out.response.content, /\[That file holds only the first 2097152 bytes\.\]$/);
  assert.equal(out.model, out.response.content);
});

test("a planner or knowledge result over the limit is cut and never written to a file", async (t) => {
  for (const capability of ["planner", "knowledge"]) {
    const content = textOf(50_001);
    const out = await run(t, "claude-code@1", content, { capability });
    assert.equal(out.status, "complete", capability);
    assert.equal(out.response.content, codexCut(content, 50_000), capability);
    assert.equal(out.model, out.response.content, capability);
    assert.equal(out.response.spill, undefined, capability);
    assert.deepEqual(out.files, [], capability);
  }
});

test("JAI's choice cuts at 16,000 as before: a preview of its own size and a file", async (t) => {
  const whole = textOf(16_000);
  const kept = await run(t, "jai@1", whole);
  assert.equal(kept.response.content, whole);
  assert.equal(kept.model, whole);
  assert.deepEqual(kept.files, []);
  const content = textOf(16_001);
  const out = await run(t, "jai@1", content);
  assert.equal(out.files.length, 1);
  assert.equal(
    out.response.content,
    formatSpillPreview("long", content, out.response.spill, 16_000),
  );
  assert.equal(out.model, out.response.content);
});

test("a tool's own record and its error stay within 16,000 under every choice", async (t) => {
  for (const choice of ["claude-code@1", "codex@1"]) {
    const recorded = await run(t, choice, "short", { result: { record: textOf(60_000) } });
    assert.ok(recorded.stored.length <= 16_000, choice);
    const registry = registryOf(() => {
      throw new Error(textOf(60_000));
    });
    const { tools } = turn(choice, { registry, spillRoot: join(temp(t), "spills") });
    await tools.withTools(route, async (bridge) => {
      const failed = await bridge.call({ id: "c1", name: "long", arguments: {} });
      assert.equal(failed.isError, true);
      assert.ok(failed.content.length <= 16_000, choice);
    });
  }
});

/** `length` characters of output from a command. */
const printing = (length) => `head -c ${length} /dev/zero | tr '\\0' a`;

test(
  "bash keeps output inline up to the choice's limit and previews it past that, in each of its ways of running",
  mac,
  async (t) => {
    for (const [name, options] of [
      ["waited for", {}],
      ["kept running", { keepRunning: true }],
      ["plain", { selection: { bash: "mac-bash@1" } }],
    ]) {
      const dir = temp(t);
      const registry = createMacTools({ workspaceRoot: dir, keepRunning: options.keepRunning });
      t.after(() => registry.shutdown());
      const bash = async (choice, command) => {
        const slot = contextSystems[choice];
        const tools = new TurnTools({
          bindings: registry.snapshot(options.selection),
          history: { start: { run() {} }, finish: { run() {} }, setSpill: { run() {} } },
          chatId: "a",
          messageId: "m",
          signal: new AbortController().signal,
          spillRoot: join(dir, "spills"),
          ...(slot.resultChars !== undefined
            ? { resultRule: { chars: slot.resultChars, shape: slot.shapeResult } }
            : {}),
        });
        return tools.withTools(route, async (bridge) => {
          const response = await bridge.call({ id: choice, name: "bash", arguments: { command } });
          const model = await sentToModel(bridge, slot.budget(route), {
            id: choice,
            name: "bash",
            arguments: { command },
          });
          assert.equal(model, response.content, `${name} ${choice}`);
          return response;
        });
      };
      const inline = `${"a".repeat(45_000)}\n[exit 0]`;
      for (const choice of ["claude-code@1", "codex@1"]) {
        const out = await bash(choice, printing(45_000));
        assert.equal(out.content, inline, `${name} ${choice}`);
        assert.equal(out.spill, undefined);
      }
      // JAI's own, as before: head and tail within 16,000 with the exit line.
      const own = await bash("jai@1", printing(45_000));
      assert.equal(
        own.content,
        `${formatSpillPreview("bash", "a".repeat(45_000), own.spill, 16_000 - "\n[exit 0]".length)}\n[exit 0]`,
        name,
      );
      // Past the limit bash keeps its own preview, with stderr and the exit line: the choice does not cut it again.
      for (const [choice, limit] of [
        ["claude-code@1", 50_000],
        ["codex@1", 48_000],
      ]) {
        const out = await bash(choice, `${printing(60_000)}; echo oops >&2; exit 3`);
        assert.ok(out.content.length <= limit && out.content.length > limit - 300, name);
        assert.match(out.content, /\[output truncated: bash output/);
        assert.ok(out.content.endsWith("\n[stderr]\noops\n\n[exit 3]"), name);
        assert.ok(out.content.includes(out.spill.path));
        assert.equal(
          readFileSync(out.spill.path, "utf8").length,
          60_000 + "\n[stderr]\noops\n".length,
        );
        // Two long streams share the limit.
        const both = await bash(choice, `${printing(40_000)}; ${printing(40_000)} >&2; echo`);
        assert.ok(both.content.length <= limit && both.content.length > limit - 600, name);
        assert.equal(both.content.match(/\[output truncated: bash output/g).length, 2);
      }
    }
  },
);

test("the engine gives a turn's tools the chosen limit and cut, and none under JAI's choice", async (t) => {
  const content = textOf(60_000);
  for (const [choice, check] of [
    ["jai@1", (out) => assert.match(out, /\[output truncated: long output/)],
    ["claude-code@1", (out) => assert.match(out, /^\[Output too large \(60000 characters\)/)],
    ["codex@1", (out) => assert.equal(out, codexCut(content))],
  ]) {
    const dir = temp(t);
    let answered;
    const engine = new FixtureChatEngine({
      dbPath: join(dir, "chats.sqlite"),
      routes: [route],
      retriever: null,
      toolRegistry: registryOf(() => ({ content })),
      contextOverride: choice,
      transport: {
        async run(request) {
          answered = await sentToModel(request.tools, request.contextBudget, { name: "long" });
          return "ok";
        },
      },
    });
    t.after(() => engine.close());
    const chat = engine.createChat();
    await engine.send(chat.id, "go", "test:m");
    await engine.whenIdle();
    check(answered);
  }
});
