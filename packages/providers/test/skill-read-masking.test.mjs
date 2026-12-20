import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { FixtureChatEngine } from "../../engine/test/fixtures/engine.mjs";
import { createMacTools } from "../../core/src/mac-tools.ts";
import { createWorkspaceKnowledge } from "@jai/engine/workspace-knowledge";
import { createChatGPT } from "../src/chatgpt.ts";

// A real engine, the real v2 skill_read over a real skill, and the real ChatGPT adapter masking for real; only the model and the network are scripted.
const plainStub = /^\[Output of skill_read \(c\d+, \d+ chars\) masked to save context\.\]$/;
const account = {
  id: "archive-id",
  subject: "subject",
  connected: true,
  label: "Account",
  revision: 1,
};
const models = {
  models: [
    {
      slug: "gpt-test",
      display_name: "Test",
      visibility: "list",
      context_window: 30_000,
      supported_reasoning_levels: [{ effort: "low" }],
      default_reasoning_level: "low",
    },
  ],
};
const complete = {
  type: "response.completed",
  response: { usage: { input_tokens: 12, output_tokens: 3 } },
};
const sse = (events) =>
  new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), {
    headers: { "Content-Type": "text/event-stream" },
  });
const lines = (count) =>
  Array.from(
    { length: count },
    (_, i) =>
      `Step ${String(i).padStart(4, "0")}: do the thing and then check the result carefully.\n`,
  ).join("");

/**
 * One turn of the real engine over a skill `long` of `skillLines` lines, at a context window of `window` tokens. `model` gets the reads so far,
 * each with its arguments and its result, and answers with the arguments of the next call, or with text.
 */
async function turnOf(t, { skillLines, window, model, cpt = 0 }) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-skill-masking-")));
  const home = path.join(dir, "home"),
    folder = path.join(home, "project");
  await fs.mkdir(path.join(folder, ".agents/skills/long"), { recursive: true });
  await fs.writeFile(
    path.join(folder, ".agents/skills/long/SKILL.md"),
    `---\nname: long\ndescription: a long procedure\n---\n${lines(skillLines)}`,
  );
  const registry = createMacTools({
    workspaceRoot: path.join(dir, "scratch"),
    selection: { skill_read: "jai-workspace-skill@2" },
  });
  const requests = [];
  const respond = (body) => {
    const reads = [];
    for (const item of body.input) {
      if (item.type === "function_call")
        reads.push({ args: JSON.parse(item.arguments), id: item.call_id, tool: item.name });
      else if (item.type === "function_call_output") reads.at(-1).out = JSON.parse(item.output);
    }
    const cursorOf = (read) =>
      /"next_cursor":(?:null|"([^"]+)")/.exec(read.out.content)?.[1] ?? null;
    const next = model(
      reads.map((read) => ({ ...read, cursor: cursorOf(read) })),
      body,
    );
    // The provider counts the request's tokens as its characters over `cpt`: dense text is a small `cpt`. Without one the count is a constant.
    const counted = cpt
      ? {
          type: "response.completed",
          response: {
            usage: {
              input_tokens: Math.floor(JSON.stringify(body).length / cpt),
              output_tokens: 3,
            },
          },
        }
      : complete;
    return typeof next === "string"
      ? [{ type: "response.output_text.delta", delta: next }, counted]
      : [
          {
            type: "response.output_item.done",
            item: {
              type: "function_call",
              namespace: "jai",
              call_id: `c${reads.length}`,
              name: next.tool ?? "skill_read",
              arguments: JSON.stringify(next.tool ? next.args : { name: "long", ...next }),
            },
          },
          counted,
        ];
  };
  const gpt = createChatGPT({
    retry: { attempts: 0 },
    accounts: { list: async () => [account], accessToken: async () => "secret" },
    fetch: async (url, init) => {
      if (url.endsWith("/models")) return Response.json(models);
      requests.push(JSON.parse(init.body));
      return sse(respond(requests.at(-1)));
    },
  });
  const [gptRoute] = await gpt.routes();
  const route = { id: "one", provider: "test", account: "A", model: "model" };
  const engine = new FixtureChatEngine({
    dbPath: path.join(dir, "db"),
    routes: [route],
    toolRegistry: registry,
    workspaceKnowledge: createWorkspaceKnowledge({ home }),
    transport: {
      run: (request) => gpt.run({ ...request, route: { ...gptRoute, contextWindow: window } }),
    },
  });
  t.after(async () => {
    if (!engine.closed) {
      engine.interruptRuns();
      await engine.whenIdle();
      engine.close();
    }
    await registry.shutdown();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const chat = engine.createChat();
  await engine.setChatWorkspace(chat.id, folder);
  const turn = await engine.send(chat.id, "read the long skill", route.id);
  await engine.whenIdle();
  const wire = requests.map((post) =>
    post.input
      .filter((item) => item.type === "function_call_output")
      .map((item) => JSON.parse(item.output).content),
  );
  const calls = engine.listToolCalls(chat.id).filter((c) => c.name === "skill_read");
  const active = turn.messages
    .at(-1)
    .metrics.knowledge.filter((s) => s.kind === "skill" && s.activated)
    .map((s) => path.basename(path.dirname(s.source)));
  // A turn's first request carries no tool item; a checkpoint is the last request of its turn, which forbids calls.
  const turns = requests.filter(
    (post) =>
      !post.input.some(
        (item) => item.type === "function_call" || item.type === "function_call_output",
      ),
  ).length;
  const checkpoints = requests.filter((post) => post.tool_choice === "none").length;
  return { turn, requests, wire, calls, active, turns, checkpoints };
}

test("a skill read forward through a window too small for it reaches the last page and is activated, as on main, at 20k, 32k and 60k tokens", async (t) => {
  // 2,000 lines are 122,000 characters, eight pages, at windows that hold three or four, five or six, or all of them. The model reads page after page.
  const results = [];
  for (const window of [20_000, 32_000, 60_000]) {
    const { turn, wire, calls, active, turns, checkpoints } = await turnOf(t, {
      skillLines: 2000,
      window,
      model: (reads) =>
        reads.length && !reads.at(-1).cursor
          ? "Read it all."
          : reads.length
            ? { cursor: reads.at(-1).cursor }
            : {},
    });
    // What main does as well: every page arrives, no call fails, and the skill counts as read.
    assert.ok(
      calls.every((c) => c.status === "complete"),
      calls.map((c) => c.status).join(),
    );
    assert.equal(turn.messages.at(-1).content, "Read it all.");
    results.push([window, turns, calls.length, checkpoints, active]);
    // The masking, where the window needs it, is main's: the stub any result gets.
    const stubs = wire.at(-1).filter((content) => content.startsWith("[Output of skill_read"));
    assert.ok(
      stubs.every((content) => plainStub.test(content)),
      stubs.join("\n"),
    );
    if (window === 20_000) assert.ok(stubs.length >= 3, `${stubs.length} pages masked`);
  }
  assert.deepEqual(
    results,
    [20_000, 32_000, 60_000].map((window) => [window, 1, 8, 0, ["long"]]),
  );
});

test("a skill read again from page one after its pages were masked gets the same pages and cursors, with no stale cursor, and is activated once", async (t) => {
  // A four-page skill at a 60,000-token window, which holds two reads and not three. The model reads it four times (checking its work): the context
  // fills in the third, the pages that fell out are masked as any result is, and the fourth read starts over from page one.
  const finished = new Set();
  const { turn, wire, calls, active, turns, checkpoints } = await turnOf(t, {
    skillLines: 900,
    window: 60_000,
    model: (reads) => {
      if (!reads.length) return {};
      const last = reads.at(-1);
      if (last.cursor) return { cursor: last.cursor };
      finished.add(last.id);
      return finished.size < 4 ? {} : "Read it again.";
    },
  });
  const masked = wire.at(-1).filter((content) => content.startsWith("[Output of skill_read"));
  assert.ok(masked.length >= 4, `${masked.length} pages masked`);
  assert.ok(
    masked.every((content) => plainStub.test(content)),
    masked.join("\n"),
  );
  // What the model was shown for each call is the newest result of the request that follows it, never masked then: the first read, before
  // anything was masked, and the fourth, after: the same text with the same cursors, page by page.
  const shown = wire.slice(1).map((w) => w.at(-1));
  assert.equal(shown.length, 16);
  assert.ok(shown.every((content) => content.startsWith('{"name":"long"')));
  assert.deepEqual(shown.slice(-4), shown.slice(0, 4));
  assert.equal(JSON.parse(shown[3]).next_cursor, null);
  assert.equal(turn.messages.at(-1).content, "Read it again.");
  assert.ok(
    calls.every((c) => c.status === "complete"),
    calls.map((c) => c.status).join(),
  );
  assert.ok(!JSON.stringify(calls).includes("stale_cursor"));
  assert.deepEqual(active, ["long"]);
  assert.deepEqual([turns, checkpoints, calls.length], [1, 0, 16]);
});
