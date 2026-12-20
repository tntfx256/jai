import test from "node:test";
import assert from "node:assert/strict";
import { modelHistory, TAIL_CLOSING_LINE } from "../src/index.ts";
import { ContextManager, ModelCompactor } from "../../plugins/context/src/context.ts";

const route = { contextWindow: 32000 };
let n = 0;
const user = (text) => ({
  id: `u${++n}`,
  role: "user",
  content: text,
  status: "complete",
  sender: "user",
  batchId: null,
});
const assistant = (text) => ({
  id: `a${++n}`,
  role: "assistant",
  content: text,
  status: "complete",
});
const report = (text, batchId = `b${++n}`) => ({
  id: `r${++n}`,
  role: "user",
  content: text,
  status: "complete",
  sender: "agent",
  sourceId: "agent-1",
  eventId: `e${n}`,
  batchId,
});
const payloadFor = () => ({
  title: "Compare stores",
  agentId: "agent-1",
  status: "completed",
  evidence: "tests pass",
  eventKind: "agent_reply",
});
const text = (messages, pattern) => messages.some((m) => pattern.test(m.content));

test("modelHistory marks the user's own messages and keeps agent batches out of the user turns, even when a batch also holds a user reply", () => {
  const history = modelHistory(
    [
      user("Compare the two stores"),
      assistant("Started."),
      report("first"),
      assistant("ok"),
      report("second"),
      { ...user("Also check shipping"), batchId: "mixed" },
      { ...report("third", "mixed") },
    ],
    payloadFor,
  );
  assert.deepEqual(
    history.map((m) => m.userLed ?? null),
    [true, null, false, null, false, true],
  );
  assert.equal(history[0].userText, "Compare the two stores");
  assert.equal(history[2].userText, "");
  assert.equal(history.at(-1).userText, "Also check shipping");
  assert.match(history.at(-1).content, /Also check shipping\n\nReply|Also check shipping\n\nAgent/);
});

test("three agent-only wakes after one request: the request is still in the context, and it is the first thing the compactor focuses on", async () => {
  n = 0;
  const messages = [
    user("Compare the two stores and tell me which ships faster."),
    assistant("Started two agents."),
  ];
  for (let i = 0; i < 8; i++)
    messages.push(report(`report ${i} ` + "x".repeat(12000)), assistant(`noted ${i}`));
  const calls = [];
  const compactor = {
    compact: async (request) => {
      calls.push(request);
      return "summary";
    },
  };
  const history = modelHistory(messages, payloadFor);
  const context = await new ContextManager().prepare({
    messages: history,
    route,
    compactor,
    chatId: "c",
  });
  assert.ok(calls.length >= 1);
  // After folding, the request is carried verbatim, outside the summary and labelled as the user's.
  assert.ok(
    context.messages.some(
      (m) =>
        m.role === "system" &&
        m.content.startsWith("The user's latest request") &&
        /which ships faster/.test(m.content),
    ),
  );
  assert.match(
    calls[0].focus,
    /^user \(latest request\): Compare the two stores and tell me which ships faster\./,
  );
  assert.match(calls[0].messages[0].content, /^user: Compare the two stores/);
  assert.match(calls[0].messages[0].content, /event \(not from the user\): Agent "Compare stores"/);
});

test("the request is not repeated when it is still in the context as a message", async () => {
  n = 0;
  const history = modelHistory(
    [user("Compare the stores"), assistant("ok"), report("small")],
    payloadFor,
  );
  const context = await new ContextManager().prepare({ messages: history, route, chatId: "c" });
  assert.equal(context.messages.filter((m) => /Compare the stores/.test(m.content)).length, 1);
  assert.ok(!text(context.messages, /^The user's latest request/));
});

test("a hidden agent with ten wake batches still compacts, and has no user request block", async () => {
  n = 0;
  const messages = [];
  for (let i = 0; i < 10; i++)
    messages.push(
      report(`work ${i} ` + "x".repeat(8000)),
      assistant(`done ${i} ` + "y".repeat(4000)),
    );
  let compactions = 0;
  const compactor = {
    compact: async () => {
      compactions++;
      return "summary";
    },
  };
  const context = await new ContextManager().prepare({
    messages: modelHistory(messages, payloadFor),
    route,
    compactor,
    chatId: "c",
  });
  assert.ok(compactions >= 1);
  assert.ok(!text(context.messages, /^The user's latest request/));
  assert.ok(context.inputTokens <= route.contextWindow);
});

test("a chat with one request and thirty long agent replies stays under the window and keeps the request verbatim", async () => {
  n = 0;
  const request = "Find out whether the shop on Elm Street ships to Norway, and what it costs.";
  const messages = [user(request), assistant("On it.")];
  for (let i = 0; i < 30; i++)
    messages.push(report(`reply ${i} ` + "z".repeat(16000)), assistant(`ack ${i}`));
  const compactor = { compact: async () => "summary" };
  const context = await new ContextManager().prepare({
    messages: modelHistory(messages, payloadFor),
    route,
    compactor,
    chatId: "c",
  });
  assert.ok(context.inputTokens <= route.contextWindow, String(context.inputTokens));
  const block = context.messages.find((m) => m.content.startsWith("The user's latest request"));
  assert.ok(block && block.content.includes(request));
});

test("the compactor is told to keep who said what", async () => {
  let prompt;
  const transport = {
    run: async ({ messages }) => {
      prompt = messages;
      return "summary";
    },
  };
  await new ModelCompactor(transport).compact({
    summary: "",
    messages: [{ role: "system", content: "user: a\nevent (not from the user): b" }],
    route,
    focus: "user (latest request): a",
  });
  const all = prompt.map((m) => m.content).join("\n");
  assert.match(all, /Keep who said what/);
  assert.match(all, /never attribute/i);
});

test("the active brief is part of the compactor focus after the user's request", async () => {
  n = 0;
  const messages = [user("Compare the stores"), assistant("ok")];
  for (let i = 0; i < 3; i++) messages.push(report("r" + "x".repeat(30000)), assistant("n"));
  const calls = [];
  const compactor = {
    compact: async (request) => {
      calls.push(request);
      return "s";
    },
  };
  await new ContextManager().prepare({
    messages: modelHistory(messages, payloadFor),
    route,
    compactor,
    chatId: "c",
    roleContext: { brief: "Compare the stores by shipping time." },
  });
  assert.match(
    calls[0].focus,
    /^user \(latest request\): Compare the stores\nbrief: Compare the stores by shipping time\./,
  );
});

test("one or two agent-only wakes after the request: the compactor focus still leads with the request", async () => {
  for (const wakes of [1, 2]) {
    n = 0;
    const messages = [];
    for (let i = 0; i < 5; i++)
      messages.push(user(`earlier question ${i}`), assistant("answer " + "f".repeat(14000)));
    messages.push(
      user("Compare the two stores and tell me which ships faster."),
      assistant("Started."),
    );
    for (let i = 0; i < wakes; i++)
      messages.push(report(`report ${i} ` + "x".repeat(14000)), assistant("noted"));
    const calls = [];
    const compactor = {
      compact: async (request) => {
        calls.push(request);
        return "summary";
      },
    };
    await new ContextManager().prepare({
      messages: modelHistory(messages, payloadFor),
      route,
      compactor,
      chatId: "c",
    });
    assert.ok(calls.length >= 1, `wakes ${wakes}`);
    assert.ok(
      calls.every((c) => c.focus.startsWith("user (latest request): Compare the two stores")),
      `wakes ${wakes}: ${calls[0]?.focus.slice(0, 80)}`,
    );
  }
});

test("recalled earlier conversation says who wrote each line", async () => {
  n = 0;
  const report1 = report("earlier report");
  const messages = [
    user("Compare the stores"),
    assistant("ok"),
    report1,
    assistant("noted"),
    user("And now?"),
  ];
  const retriever = {
    retrieve: async () => ({
      messages: [{ id: report1.id, role: "user", content: "earlier report" }],
      backend: "test",
    }),
  };
  const history = modelHistory(messages, payloadFor);
  const context = await new ContextManager().prepare({
    messages: history,
    route,
    retriever,
    chatId: "c",
    compactedThrough: history[1].id,
    summary: "older summary",
  });
  const block = context.messages.find((m) => m.content.startsWith("Relevant earlier conversation"));
  assert.match(block.content, /event \(not from the user\): earlier report/);
  assert.doesNotMatch(block.content, /\nuser: earlier report/);
});

test("the compactor focus never exceeds its cap, even when the request and the brief alone are longer than it", async () => {
  n = 0;
  const small = { contextWindow: 4000 };
  const messages = [user("R".repeat(1600)), assistant("ok")];
  for (let i = 0; i < 3; i++) messages.push(report("x".repeat(4000)), assistant("noted"));
  const calls = [];
  const compactor = {
    compact: async (request) => {
      calls.push(request);
      return "summary";
    },
  };
  await new ContextManager().prepare({
    messages: modelHistory(messages, payloadFor),
    route: small,
    compactor,
    chatId: "c",
    roleContext: { brief: "B".repeat(1500) },
  });
  assert.ok(calls.length >= 1);
  const cap = Math.min(4000, Math.floor(Math.floor(4000 * 4 * 0.7) * 0.15));
  assert.ok(
    calls.every((c) => c.focus.length <= cap && c.focus.startsWith("user (latest request): RRRR")),
    calls.map((c) => c.focus.length).join(),
  );
});

test("what stays the same leads the request, what changes with the turn sits after the message being answered", async () => {
  n = 0;
  const roleContext = {
    roleInstructions: ["You are an agent.", "Use British spelling."],
    blocks: ["Brief: compare the shops", "Acceptance check: they are compared"],
    volatile: ['Your agents:\n- id a1 · "Compare" · running'],
  };
  const workspace = {
    guides: [{ source: "/w/AGENTS.md", text: "guide" }],
    memory: [{ source: "/w/.agents/memories/billing.md", text: "billing notes" }],
    memoryCatalog: [{ name: "billing", description: "About billing." }],
    canReadMemory: true,
    folder: "/w",
  };
  const first = [user("First question"), assistant("First answer"), user("Second question")];
  const one = (
    await new ContextManager().prepare({
      messages: modelHistory(first),
      route,
      chatId: "c",
      roleContext,
      workspace,
    })
  ).messages;
  const at = (text) => one.findIndex((m) => m.content.includes(text));
  // The conversation body ends with the message being answered; the volatile tail follows it.
  assert.equal(one.findLast((m) => m.role === "user").content, "Second question");
  // Stable blocks, in a fixed order, come before the conversation.
  for (const text of [
    "You are an agent.",
    "Use British spelling.",
    "guide",
    "Brief: compare the shops",
    "Acceptance check: they are compared",
    "Working folder: /w",
    "Workspace memory catalogue",
  ])
    assert.ok(at(text) >= 0 && at(text) < at("First question"), text);
  // The list of agents and the recalled memory change with the turn: they follow the message being answered.
  for (const text of ["Your agents:", "billing notes"])
    assert.ok(at(text) > at("Second question"), text);
  // On the next turn the list of agents and the recalled memory differ. Everything up to and including the previous
  // question is unchanged, so a prompt cache can serve it across turns; before, the changed blocks sat ahead of user_N.
  const next = [...first, assistant("Second answer"), user("Third question")];
  const two = (
    await new ContextManager().prepare({
      messages: modelHistory(next),
      route,
      chatId: "c",
      roleContext: {
        ...roleContext,
        volatile: ['Your agents:\n- id a1 · "Compare" · idle, completed'],
      },
      workspace: { ...workspace, memory: [] },
    })
  ).messages;
  const shared = one.findIndex((m, i) => JSON.stringify(m) !== JSON.stringify(two[i]));
  assert.equal(shared, at("Your agents:"));
  assert.ok(shared > at("Second question"));
  assert.equal(two.findLast((m) => m.role === "user").content, "Third question");
});

test("the anchor and the blocks that change follow the kept turns after a fold", async () => {
  n = 0;
  const messages = [
    user("Compare the two stores and tell me which ships faster."),
    assistant("Started two agents."),
  ];
  for (let i = 0; i < 8; i++)
    messages.push(report(`report ${i} ` + "x".repeat(12000)), assistant(`noted ${i}`));
  messages.push(report("final report"));
  const context = await new ContextManager().prepare({
    messages: modelHistory(messages, payloadFor),
    route,
    compactor: { compact: async () => "summary" },
    chatId: "c",
    roleContext: { volatile: ["Your agents:\n- id agent-1"], blocks: ["Brief: compare"] },
  });
  const order = [
    "Brief: compare",
    "Earlier conversation summary: summary",
    "final report",
    "Your agents:",
    "The user's latest request",
    TAIL_CLOSING_LINE,
  ].map((text) => context.messages.findIndex((m) => m.content.includes(text)));
  assert.deepEqual(
    order,
    [...order].sort((a, b) => a - b),
  );
  assert.ok(order.every((i) => i >= 0));
  assert.deepEqual(context.messages.at(-1), {
    role: "system",
    content: TAIL_CLOSING_LINE,
    instructions: true,
  });
  assert.ok(context.messages.findLast((m) => m.role === "user").content.includes("final report"));
});

test("the retriever is asked only once something was folded or is about to be, never for a result that would be dropped", async () => {
  n = 0;
  const asked = [];
  const retriever = {
    retrieve: async (request) => {
      asked.push(request.messages.length);
      return { backend: "test", messages: [] };
    },
  };
  const short = [];
  for (let i = 0; i < 6; i++) short.push(user(`question ${i}`), assistant(`answer ${i}`));
  short.push(user("latest"));
  const before = await new ContextManager().prepare({
    messages: modelHistory(short),
    route,
    retriever,
    chatId: "c",
  });
  assert.deepEqual(asked, []);
  assert.equal(before.retrievalBackend, null);
  // With a fold recorded, recalled turns are part of the context, so the retriever is asked.
  await new ContextManager().prepare({
    messages: modelHistory(short),
    route,
    retriever,
    chatId: "c",
    summary: "earlier",
    compactedThrough: short[3].id,
  });
  assert.equal(asked.length, 1);
  // A turn that folds asks too, because the fold reads the related turns.
  const long = [];
  for (let i = 0; i < 8; i++)
    long.push(user(`question ${i} ` + "x".repeat(12000)), assistant(`answer ${i}`));
  long.push(user("latest"));
  const folded = await new ContextManager().prepare({
    messages: modelHistory(long),
    route,
    retriever,
    compactor: { compact: async () => "summary" },
    chatId: "c",
  });
  assert.equal(asked.length, 2);
  assert.equal(folded.retrievalBackend, "test");
  // A failing retriever never fails context preparation or compaction.
  const broken = await new ContextManager().prepare({
    messages: modelHistory(short),
    route,
    retriever: {
      retrieve: async () => {
        throw new Error("fts down");
      },
    },
    chatId: "c",
    summary: "earlier",
    compactedThrough: short[3].id,
  });
  assert.equal(broken.retrievalBackend, null);
});

test("a prompt that is too large loses recalled turns, the turn notes and recalled memory before it is refused", async () => {
  n = 0;
  const small = { contextWindow: 1000 };
  const messages = modelHistory([
    user("First " + "a".repeat(400)),
    assistant("Answer " + "b".repeat(400)),
    user("Now " + "c".repeat(400)),
  ]);
  // About 300 tokens of conversation. Each optional part alone is larger than the room left.
  const notes = ["Record of the turn that was cut off: " + "n".repeat(3200)];
  const workspace = { memory: [{ source: "/w/m.md", text: "m".repeat(3200) }] };
  const retriever = {
    retrieve: async () => ({
      messages: [{ role: "user", content: "r".repeat(3900), sender: "user" }],
      backend: "local",
    }),
  };
  const base = { messages, route: small, chatId: "c" };
  const has = (context, pattern) => text(context.messages, pattern);
  // Notes alone do not fit: they are dropped, the reply goes on, and the report says so.
  const noNotes = await new ContextManager().prepare({ ...base, notes });
  assert.ok(!has(noNotes, /Record of the turn/));
  assert.deepEqual(noNotes.dropped, ["turn notes"]);
  assert.equal(noNotes.messages.at(-1).content, messages.at(-1).content);
  // With all three, the least needed goes first and only as much as it takes. Recalled turns are shown once something was folded.
  const folded = { ...base, summary: "earlier", compactedThrough: messages[1].id, retriever };
  // (The notes go first here because they and the memory are checked before anything is recalled.)
  const all = await new ContextManager().prepare({
    ...folded,
    notes,
    workspace: { memory: [{ source: "/w/m.md", text: "m".repeat(3700) }] },
  });
  assert.deepEqual([...all.dropped].sort(), ["recalled turns", "turn notes", "workspace memory"]);
  assert.ok(!has(all, /Relevant earlier conversation|Record of the turn|Workspace memory from/));
  assert.equal(all.sources.retrieved, false);
  assert.equal(all.messages.at(-1).content, messages.at(-1).content);
  // Only as much as it takes: memory that fits once the rest is gone stays.
  const some = await new ContextManager().prepare({ ...folded, notes, workspace });
  assert.deepEqual([...some.dropped].sort(), ["recalled turns", "turn notes"]);
  assert.ok(has(some, /Workspace memory from/));
  const one = await new ContextManager().prepare({ ...folded, notes: ["short note"] });
  assert.deepEqual(one.dropped, ["recalled turns"]);
  assert.ok(has(one, /short note/));
  // What fits is kept, and nothing is reported as dropped.
  const fits = await new ContextManager().prepare({
    ...base,
    notes: ["short note"],
    workspace: { memory: [{ source: "/w/m.md", text: "small" }] },
  });
  assert.equal(fits.dropped, undefined);
  assert.ok(has(fits, /short note/) && has(fits, /Workspace memory from/));
  // Required content that does not fit is still refused.
  await assert.rejects(
    new ContextManager().prepare({
      ...base,
      roleContext: { roleInstructions: ["i".repeat(8000)] },
    }),
    /context capacity/,
  );
});

test("pinned blocks, such as an agent's brief, are never compacted away", async () => {
  const compactions = [];
  const compactor = {
    compact: async ({ messages }) => {
      compactions.push(messages[0].content);
      return "summary of older turns";
    },
  };
  const messages = [];
  for (let n = 0; n < 40; n++)
    messages.push(
      {
        id: `u${n}`,
        role: "user",
        content: `question ${n} ${"x".repeat(400)}`,
        status: "complete",
      },
      {
        id: `a${n}`,
        role: "assistant",
        content: `answer ${n} ${"y".repeat(400)}`,
        status: "complete",
      },
    );
  const roleContext = {
    blocks: [
      "You are an agent: work alone.",
      "Brief:\nFind the cheapest store",
      "Context supplied with the brief:\nOnly Berlin",
    ],
  };
  const context = await new ContextManager({ contextWindow: 4000 }).prepare({
    messages,
    route: { ...route, contextWindow: 4000 },
    compactor,
    roleContext,
  });
  assert.ok(compactions.length >= 1);
  assert.equal(context.compactedThrough !== undefined, true);
  assert.deepEqual(
    context.messages.slice(0, 3).map((m) => m.content),
    roleContext.blocks,
  );
  assert.ok(
    context.messages.some((m) =>
      m.content.startsWith("Earlier conversation summary: summary of older turns"),
    ),
  );
  assert.ok(!compactions.join("\n").includes("Find the cheapest store"));
});
