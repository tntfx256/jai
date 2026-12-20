import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { modelHistory, TAIL_CLOSING_LINE } from "@jai/engine";
import { ContextManager } from "../../plugins/context/src/context.ts";
import { TOOL_DATA_SENTENCE } from "@jai/plugin-api/exchange";
import { createChatGPT } from "../src/chatgpt.ts";
import { createKeyedRouters } from "../src/keyed-routers.ts";
import { createClaude } from "../src/claude.ts";
import { createAntigravity } from "../src/antigravity.ts";
import { createTransport } from "../src/index.ts";

// The wire golden: what each provider adapter puts on the wire for the same list of messages, and the lists the context manager
// builds (`prepare`), with every flag. It pins two things that docs/harness-architecture.md, step 4, moves into the core without
// changing a byte: the ORDER a request is put together in, and the LABELS that mark untrusted text ("Untrusted conversation context",
// the trusted or quoted choice per message, the sentences). It is taken with fakes: no accounts, keys or provider calls.
//
//   trust ......... hand-made lists, one per trust case, through ChatGPT, keyed routers and Claude, with the instruction channel on
//                   and off. `instructions` as true and as a truthy value that is not true (ChatGPT and keyed routers test `=== true`,
//                   Claude tests truthiness), `userInstructions`, `operating`, `choice`, an earlier reply's tool records, a text file.
//   prepared ...... lists from the real `ContextManager.prepare`, one per named case, each asserted to hold the sections it names; every
//                   section of the request is held by some case, and every pair of neighbouring sections by one. Each runs through the three adapters, channel on and off.
//   antigravity ... lists as the managed-session path sends them (they end with the user): it quotes the history as role and content.
//
// Normalised: Claude's random message mark becomes <mark>, and temporary folders <tmp>. A string over 600 characters is kept as its
// length, a hash and its start, so the golden stays readable and still moves with every byte.
//
// Rewrite the golden only on purpose: `UPDATE_GOLDEN=1 node --test test/request-assembly.test.mjs`.

process.env.TZ = "UTC";
const GOLDEN = new URL("./request-assembly.golden.json", import.meta.url);
const signedIn = {
  loggedIn: true,
  authMethod: "claude.ai",
  apiProvider: "firstParty",
  subscriptionType: "max",
  email: "test@example.test",
};

// ---- the order, as the sections of a request are named in the golden (a message belongs to the first rule that matches it) ----------
const ORDER = [
  "own",
  "operating",
  "roleInstructions",
  "systemGuides",
  "roleBlocks",
  "folder",
  "skills",
  "memoryCatalogue",
  "userGuides",
  "toolData",
  "rules",
  "summary",
  "kept",
  "artifacts",
  "carried",
  "conversation",
  "tail",
  "closing",
];
const sectionsOf = (messages) => {
  const conversation = messages.map((m, i) => (m.role !== "system" ? i : -1)).filter((i) => i >= 0);
  const first = conversation[0] ?? messages.length;
  const last = conversation.at(-1) ?? -1;
  return messages.map((m, i) => {
    if (i >= first && i <= last) return "conversation";
    if (i > last) return m.content === TAIL_CLOSING_LINE ? "closing" : "tail";
    const c = m.content;
    if (c.includes("OWN-TEXT")) return "own";
    if (m.operating) return "operating";
    if (m.userInstructions) return "userGuides";
    if (c.includes("ROLE-INSTR")) return "roleInstructions";
    if (c.includes("SYS-GUIDE")) return "systemGuides";
    if (c.includes("ROLE-BLOCK")) return "roleBlocks";
    if (c.startsWith("Working folder:")) return "folder";
    if (c.includes("SKILL-NAME")) return "skills";
    if (c.startsWith("Workspace memory catalogue")) return "memoryCatalogue";
    if (c === TOOL_DATA_SENTENCE) return "toolData";
    if (
      c.startsWith('The block "Earlier messages of the user"') ||
      c.startsWith('In the block "Earlier')
    )
      return "rules";
    if (c.startsWith("Earlier conversation summary:")) return "summary";
    if (c.startsWith("Folded tool artifacts")) return "artifacts";
    if (c.startsWith("Environment:\n")) return "carried";
    if (c.startsWith("Earlier messages of the user, word for word")) return "kept";
    return `unknown: ${c.slice(0, 40)}`;
  });
};

// ---- the fakes ---------------------------------------------------------------------------------------------------------------------
const chatgptModels = {
  models: [
    {
      slug: "gpt-test",
      display_name: "Test",
      visibility: "list",
      context_window: 100000,
      supported_reasoning_levels: [],
    },
  ],
};
const keyedModels = {
  data: [
    {
      id: "lab/model",
      name: "Lab Model",
      context_length: 100000,
      architecture: { input_modalities: ["text"], output_modalities: ["text"] },
    },
  ],
};
async function adapters() {
  const bodies = { chatgpt: [], keyed: [] };
  const chatgpt = createChatGPT({
    retry: { attempts: 0 },
    accounts: {
      list: async () => [{ id: "a", subject: "s", connected: true, label: "A", revision: 1 }],
      accessToken: async () => "token",
    },
    fetch: async (url, init) => {
      if (url.endsWith("/models")) return Response.json(chatgptModels);
      bodies.chatgpt.push(JSON.parse(init.body));
      return new Response(
        [
          { type: "response.output_text.delta", delta: "ok" },
          { type: "response.completed", response: {} },
        ]
          .map((e) => `data: ${JSON.stringify(e)}\n\n`)
          .join(""),
      );
    },
  });
  const keyed = createKeyedRouters({
    retry: { attempts: 0 },
    getKey: async (id) => (id === "openrouter" ? "open-key" : null),
    fetch: async (url, init) => {
      if (url.endsWith("/key")) return Response.json({ data: { label: "k" } });
      if (url.endsWith("/models/user")) return Response.json(keyedModels);
      bodies.keyed.push(JSON.parse(init.body));
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\r\n\r\n`,
        { headers: { "Content-Type": "text/event-stream" } },
      );
    },
  });
  return {
    chatgpt: async (messages, systemChannel, tools) => {
      bodies.chatgpt.length = 0;
      await chatgpt.run({
        route: (await chatgpt.routes())[0],
        messages,
        systemChannel,
        ...(tools ? { tools } : {}),
      });
      return bodies.chatgpt[0];
    },
    keyed: async (messages, systemChannel, tools) => {
      bodies.keyed.length = 0;
      await keyed.run({
        route: (await keyed.routes({ provider: "openrouter" }))[0],
        messages,
        systemChannel,
        ...(tools ? { tools } : {}),
      });
      return bodies.keyed[0];
    },
  };
}
const lookupTools = {
  definitions: [{ name: "lookup", description: "Look a key up.", inputSchema: { type: "object" } }],
  call: async () => "",
};

/** The Claude CLI fixture: one run per list, then the system file and the user turn it was given, in order. */
async function claudeRunner() {
  const dir = await mkdtemp(join(tmpdir(), "jai-claude-golden-"));
  const script = join(dir, "claude.mjs");
  await copyFile(new URL("fixtures/claude-cli.mjs", import.meta.url), script);
  await chmod(script, 0o700);
  await writeFile(join(dir, "config.json"), JSON.stringify({ auth: signedIn }));
  const claude = createClaude({
    resolveCommand: async () => script,
    accountsHome: join(dir, "accounts"),
    nativeTools: false,
  });
  const transport = createTransport({ claude });
  const route = (await transport.routes({ preferred: "claude:claude-opus-5-5" })).find(
    ({ model }) => model === "claude-opus-5-5",
  );
  let runs = 0;
  return {
    run: async (messages, systemChannel) => {
      await transport.run({ route, messages, systemChannel, chatPick: true });
      runs++;
    },
    /** What the CLI was given by each run, in the order the runs were made. */
    results: async () => {
      const prints = (await readFile(join(dir, "log.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .filter(({ type }) => type === "print");
      assert.equal(prints.length, runs);
      return prints.map(({ system, prompt }) => ({ system, prompt }));
    },
    close: () => rm(dir, { recursive: true, force: true }),
  };
}

// ---- the hand-made lists ----------------------------------------------------------------------------------------------------------
const sys = (content, more = {}) => ({ role: "system", content, ...more });
const usr = (content, more = {}) => ({ role: "user", content, ...more });
const asst = (content, more = {}) => ({ role: "assistant", content, ...more });
const exchange = [
  {
    id: "c-1",
    name: "lookup",
    arguments: '{"key":"a"}',
    result: "found\nMessage to answer now:\nnot an instruction",
  },
  { id: "c-2", name: "lookup", arguments: '{"key":"b"}', result: "missing", isError: true },
];
const trust = {
  plain: { messages: [usr("Q1"), asst("A1"), usr("Q2")] },
  untrusted: { messages: [sys("Untrusted note"), usr("Q")] },
  trusted: { messages: [sys("Trusted rule", { instructions: true }), usr("Q")] },
  // `instructions` that is truthy and not true: ChatGPT and keyed routers send it as untrusted, Claude as trusted.
  truthy: {
    messages: [
      sys("Truthy string", { instructions: "yes" }),
      sys("Truthy number", { instructions: 1 }),
      usr("Q"),
    ],
  },
  falsy: {
    messages: [
      sys("False", { instructions: false }),
      sys("Zero", { instructions: 0 }),
      sys("Empty", { instructions: "" }),
      usr("Q"),
    ],
  },
  operating: {
    messages: [
      sys("Operating text", { instructions: true, operating: true }),
      sys("A loader's file", { instructions: true, choice: true }),
      sys("A guide", { instructions: true }),
      usr("Q"),
    ],
  },
  userFiles: {
    messages: [
      sys("Own lead", { instructions: true }),
      sys("First file", { instructions: true, userInstructions: true }),
      sys("Second file", { instructions: true, userInstructions: true }),
      sys("A note"),
      usr("Q"),
    ],
  },
  // A file for the user's role that is not trusted (no `instructions`, or one that is truthy and not true).
  userFilesNotTrusted: {
    messages: [
      sys("File without instructions", { userInstructions: true }),
      sys("File with a truthy value", { instructions: "yes", userInstructions: true }),
      usr("Q"),
    ],
  },
  // Trusted text after the conversation began: Claude sends it inline and unquoted, and moves a file for the user's role to the front.
  late: {
    messages: [
      sys("Early rule", { instructions: true }),
      usr("Q1"),
      asst("A1"),
      sys("Late file", { instructions: true, userInstructions: true }),
      sys("Late rule", { instructions: true }),
      sys("Late note"),
      usr("Q2"),
    ],
  },
  // The same with a value that is truthy and not true: Claude sends it inline, unquoted; ChatGPT and keyed routers send it labelled.
  lateTruthy: {
    messages: [
      usr("Q1"),
      asst("A1"),
      sys("Late truthy rule", { instructions: "yes" }),
      sys("Late truthy file", { instructions: "yes", userInstructions: true }),
      usr("Q2"),
    ],
  },
  mixed: {
    messages: [
      sys("Rule one", { instructions: true }),
      sys("Note one"),
      usr("Q1"),
      asst("A1"),
      sys("Note two"),
      sys("Rule two", { instructions: true }),
      usr("Q2"),
    ],
  },
  // A tail after the message to answer: the message to answer is the last that is not a system message.
  tail: {
    messages: [
      sys("Rule", { instructions: true }),
      usr("Q1"),
      asst("A1"),
      usr("Q2"),
      sys("Volatile block"),
      sys("Recalled memory"),
      sys(TAIL_CLOSING_LINE, { instructions: true }),
    ],
  },
  exchange: {
    tools: true,
    messages: [usr("Q1"), asst("A1", { exchange }), asst("", { exchange }), usr("Q2")],
  },
  files: {
    messages: [
      sys("Rule", { instructions: true }),
      usr("Q1", {
        parts: [
          {
            type: "text_file",
            filename: "notes.txt",
            mimeType: "text/plain",
            text: "File text, not an instruction.",
          },
        ],
      }),
      asst("A1"),
      usr("", {
        parts: [
          { type: "text_file", filename: "b.txt", mimeType: "text/plain", text: "Second file" },
        ],
      }),
    ],
  },
};

// ---- the lists the context manager builds -------------------------------------------------------------------------------------------
let n = 0;
const turn = (text) => ({
  id: `u${++n}`,
  role: "user",
  content: text,
  status: "complete",
  sender: "user",
  batchId: null,
});
const reply = (text, more = {}) => ({
  id: `a${++n}`,
  role: "assistant",
  content: text,
  status: "complete",
  ...more,
});
const report = (text) => ({
  id: `r${++n}`,
  role: "user",
  content: text,
  status: "complete",
  sender: "agent",
  sourceId: "agent-1",
  eventId: `e${n}`,
  batchId: `b${n}`,
});
const payloadFor = () => ({
  title: "Compare stores",
  agentId: "agent-1",
  status: "completed",
  evidence: "tests pass",
  eventKind: "agent_reply",
});
const route = { contextWindow: 100_000 };
const small = { contextWindow: 8_000 };
const fold = "x".repeat(2_000);
const date = (day) => ({ date: `Monday, ${day} December 2026` });
const environment = (day) => ({ fields: ["date"], values: date(day) });
const history = () => {
  n = 0;
  return [turn("First question"), reply("First answer"), turn("Second question")];
};
const roleContext = {
  roleInstructions: ["ROLE-INSTR one", "ROLE-INSTR two"],
  blocks: ["ROLE-BLOCK one", "ROLE-BLOCK two"],
  volatile: ["Your agents:\n- id agent-1"],
};
const workspace = {
  folder: "/w",
  guides: [{ source: "/w/AGENTS.md", text: "SYS-GUIDE a" }],
  canReadSkills: true,
  catalog: [{ name: "SKILL-NAME one", description: "Does one thing.", source: "/w/skills/one" }],
  canReadMemory: true,
  memoryCatalog: [{ name: "note-one", description: "A note" }],
  memory: [{ source: "/w/memory/one.md", text: "recalled workspace note" }],
};
const placedAll = [
  { where: "first", text: "OPERATING text", sources: ["/o"] },
  { where: "system", text: "SYS-GUIDE placed", sources: ["/w/AGENTS.md"] },
  { where: "user", text: "A user-placed file", sources: ["/w/USER.md"], choice: true },
];
/** A chat folded in two: twelve long turns behind it, and the summary the compactor gave. */
const longChat = (envAt) => {
  n = 0;
  const rows = [turn("One"), reply("A1", envAt ? { metrics: { env: date(envAt) } } : {})];
  for (let i = 0; i < 12; i++) rows.push(turn(`Q${i} ${fold}`), reply(`R${i}`));
  rows.push(turn("Last"));
  return rows;
};
const summarizer = { compact: async () => "summary" };
const reports = () => {
  n = 0;
  const rows = [turn("Compare the two stores and tell me which ships faster."), reply("Started.")];
  for (let i = 0; i < 8; i++)
    rows.push(report(`report ${i} ` + "y".repeat(12000)), reply(`noted ${i}`));
  rows.push(report("final report"));
  return modelHistory(rows, payloadFor);
};
/** A folded chat whose messages say what to keep: rows 0 to 3 are folded behind a summary the caller gives. */
const folded = (extra = {}) => {
  n = 0;
  const rows = [
    turn("Earlier request one"),
    reply("A1", extra.reply),
    turn("Earlier request two"),
    reply("A2"),
    turn("Third request"),
    reply("A3"),
    turn("Current request"),
  ];
  return { rows, through: rows[3].id };
};
const prepared = {
  "env-in-conversation-and-tail": {
    holds: ["conversation", "tail", "closing"],
    build: () => {
      const rows = [
        turn("One"),
        reply("A1", { metrics: { env: date("14") } }),
        turn("Two"),
        reply("A2"),
        turn("Three"),
      ];
      return {
        messages: modelHistory(rows),
        route,
        chatId: "c",
        workspace: { folder: "/w" },
        environment: environment("15"),
        roleContext: { volatile: roleContext.volatile },
      };
    },
  },
  "role-and-catalogues-no-environment": {
    holds: [
      "roleInstructions",
      "systemGuides",
      "roleBlocks",
      "folder",
      "skills",
      "memoryCatalogue",
      "toolData",
      "conversation",
      "tail",
      "closing",
    ],
    build: () => ({
      messages: modelHistory(history()),
      route,
      chatId: "c",
      workspace,
      roleContext,
      keepsResults: true,
      notes: ["The last reply was cut off."],
      lessons: "Lesson: run the tests first.",
    }),
  },
  "own-instructions-move-files-to-user": {
    holds: ["own", "userGuides", "conversation"],
    build: () => ({
      messages: modelHistory(history()),
      route,
      chatId: "c",
      ownInstructions: "OWN-TEXT: answer in rhymes.",
      operating: { text: "OPERATING text", source: "/o" },
      workspace: { guides: [{ source: "/w/AGENTS.md", text: "SYS-GUIDE a" }] },
    }),
  },
  "own-instructions-with-a-bare-first": {
    holds: ["own", "operating", "userGuides", "conversation"],
    build: () => ({
      messages: modelHistory(history()),
      route,
      chatId: "c",
      ownInstructions: "OWN-TEXT: answer in rhymes.",
      placed: [
        { where: "first", text: "A loader's lead", sources: [], choice: true },
        { where: "system", text: "SYS-GUIDE placed", sources: ["/w/AGENTS.md"] },
      ],
    }),
  },
  "guides-first-system-and-user": {
    holds: [
      "operating",
      "roleInstructions",
      "systemGuides",
      "userGuides",
      "conversation",
      "tail",
      "closing",
    ],
    build: () => ({
      messages: modelHistory(history()),
      route,
      chatId: "c",
      placed: placedAll,
      roleContext: { roleInstructions: ["ROLE-INSTR one"], volatile: roleContext.volatile },
    }),
  },
  "guides-default-placement": {
    holds: ["operating", "systemGuides", "conversation"],
    build: () => ({
      messages: modelHistory(history()),
      route,
      chatId: "c",
      operating: { text: "OPERATING text", source: "/o" },
      workspace: { guides: [{ source: "/w/AGENTS.md", text: "SYS-GUIDE a" }] },
    }),
  },
  "kept-block-after-a-fold": {
    holds: ["toolData", "rules", "summary", "kept", "conversation"],
    build: () => {
      const { rows, through } = folded();
      return {
        messages: modelHistory(rows, undefined, undefined, { userMessages: true }),
        route,
        chatId: "c",
        compactedThrough: through,
        summary: "older summary",
        keptMessages: true,
        keepsResults: true,
      };
    },
  },
  "codex-replica-in-an-agent-chat": {
    kind: "codex",
    holds: ["toolData", "rules", "summary", "kept", "conversation"],
    build: () => {
      const { rows, through } = folded();
      return {
        messages: modelHistory(rows, undefined, undefined, { userMessages: true }),
        route,
        chatId: "c",
        compactedThrough: through,
        summary: "older summary",
        keptMessages: true,
        keepsResults: true,
        agentChat: true,
      };
    },
  },
  "codex-replica-in-a-chat": {
    kind: "codex",
    holds: ["rules", "summary", "kept", "conversation"],
    build: () => {
      const { rows, through } = folded();
      return {
        messages: modelHistory(rows, undefined, undefined, { userMessages: true }),
        route,
        chatId: "c",
        compactedThrough: through,
        summary: "older summary",
        keptMessages: true,
      };
    },
  },
  "artifacts-and-recalled-turns": {
    holds: ["rules", "summary", "kept", "artifacts", "conversation", "tail", "closing"],
    build: () => {
      const { rows, through } = folded();
      return {
        messages: modelHistory(rows, undefined, undefined, { userMessages: true }),
        route,
        chatId: "c",
        compactedThrough: through,
        summary: "older summary",
        keptMessages: true,
        retriever: {
          retrieve: async () => ({
            messages: [{ id: rows[0].id, role: "user", content: "Earlier request one" }],
            backend: "test",
          }),
        },
        toolCalls: [
          {
            messageId: rows[1].id,
            name: "edit_file",
            arguments: JSON.stringify({ path: "packages/a.ts", old_text: "a", new_text: "b" }),
            status: "complete",
          },
        ],
      };
    },
  },
  "anchor-after-reports": {
    holds: ["roleBlocks", "summary", "conversation", "tail", "closing"],
    build: () => ({
      messages: reports(),
      route: { contextWindow: 32000 },
      chatId: "c",
      compactor: summarizer,
      roleContext: { volatile: ["Your agents:\n- id agent-1"], blocks: ["ROLE-BLOCK brief"] },
    }),
  },
  "carried-note-after-a-fold": {
    holds: ["summary", "carried", "conversation", "tail", "closing"],
    build: () => ({
      messages: modelHistory(longChat("14")),
      route: small,
      chatId: "c",
      compactor: summarizer,
      environment: environment("15"),
    }),
  },
  "everything-with-an-environment": {
    holds: [
      "own",
      "operating",
      "roleInstructions",
      "roleBlocks",
      "skills",
      "memoryCatalogue",
      "userGuides",
      "toolData",
      "rules",
      "summary",
      "kept",
      "artifacts",
      "carried",
      "conversation",
      "tail",
      "closing",
    ],
    build: () => {
      n = 0;
      const rows = [turn("First request"), reply("A1", { metrics: { env: date("14") } })];
      for (let i = 0; i < 8; i++) rows.push(turn(`Q${i} ${fold}`), reply(`R${i}`));
      rows.push(turn("Last"));
      return {
        messages: modelHistory(rows, undefined, undefined, { userMessages: true }),
        route: small,
        chatId: "c",
        compactor: summarizer,
        environment: environment("15"),
        ownInstructions: "OWN-TEXT: answer in rhymes.",
        placed: [
          { where: "first", text: "A loader's lead", sources: [] },
          { where: "system", text: "SYS-GUIDE placed", sources: ["/w/AGENTS.md"] },
          { where: "user", text: "A user-placed file", sources: ["/w/USER.md"] },
        ],
        workspace: { ...workspace, folder: undefined },
        roleContext,
        keepsResults: true,
        keptMessages: true,
        toolCalls: [
          {
            messageId: rows[1].id,
            name: "edit_file",
            arguments: JSON.stringify({ path: "packages/a.ts", old_text: "a", new_text: "b" }),
            status: "complete",
          },
        ],
      };
    },
  },
  "no-tail-no-closing-line": {
    holds: ["conversation"],
    build: () => ({ messages: modelHistory(history()), route, chatId: "c" }),
  },
  "claude-code-fold": {
    kind: "claude-code",
    holds: ["summary", "conversation"],
    build: () => ({
      messages: modelHistory(longChat()),
      route: small,
      chatId: "c",
      compactor: summarizer,
    }),
  },
};

// ---- the record ----------------------------------------------------------------------------------------------------------------------
/** A long string as its length, a hash and its start. */
const brief = (value) => {
  if (typeof value === "string")
    return value.length <= 600
      ? value
      : `<${value.length} chars, sha256 ${createHash("sha256").update(value).digest("hex").slice(0, 16)}, starts: ${value.slice(0, 60)}>`;
  if (Array.isArray(value)) return value.map(brief);
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, brief(v)]));
  return value;
};
const normalise = (value) =>
  JSON.parse(
    JSON.stringify(value)
      .replaceAll(tmpdir(), "<tmp>")
      .replace(/jai-claude-[A-Za-z0-9]{6}/g, "jai-claude-X")
      .replace(/\[Message [0-9a-f]{24}\]/g, "[Message <mark>]")
      .replace(/marker is `\[Message <mark>\]`/g, "marker is `[Message <mark>]`"),
  );
const flagsOf = (m) => ({
  role: m.role,
  content: m.content,
  ...Object.fromEntries(
    ["instructions", "operating", "choice", "userInstructions"]
      .filter((k) => k in m)
      .map((k) => [k, m[k]]),
  ),
  ...(m.exchange ? { exchange: m.exchange } : {}),
  ...(m.parts ? { parts: m.parts } : {}),
});

async function through(adapters, claude, messages, { tools = false } = {}) {
  const out = { messages: messages.map(flagsOf), chatgpt: {}, keyed: {}, claude: {} };
  for (const [name, channel] of [
    ["on", true],
    ["off", false],
  ]) {
    out.chatgpt[name] = await adapters.chatgpt(messages, channel);
    out.keyed[name] = await adapters.keyed(messages, channel);
    if (tools) {
      out.chatgpt[`${name}WithTools`] = await adapters.chatgpt(messages, channel, lookupTools);
      out.keyed[`${name}WithTools`] = await adapters.keyed(messages, channel, lookupTools);
    }
    await claude.run(messages, channel);
  }
  return out;
}

async function antigravityPrompts(lists) {
  const folder = await mkdtemp(join(tmpdir(), "jai-acp-golden-"));
  try {
    const fixture = fileURLToPath(new URL("./fixtures/agy-acp.mjs", import.meta.url));
    const quote = (value) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
    const command = join(folder, "agy");
    await writeFile(
      command,
      `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fixture)} ${quote(folder)} "$@"\n`,
      { mode: 0o700 },
    );
    await writeFile(join(folder, "connected"), "");
    const provider = createAntigravity({
      workspaceRoot: join(folder, "workspaces"),
      resolveCommand: async () => command,
      accountsHome: join(folder, "accounts"),
      readKeychainStamp: async () => undefined,
    });
    const [, route] = await provider.routes();
    for (const messages of Object.values(lists))
      await provider.run({
        route,
        agentSession: { chatId: "chat", cwd: null, sessionId: "missing", interactive: true },
        messages,
        onDelta: () => {},
      });
    return (await readFile(join(folder, "rpc.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter(({ method }) => method === "session/prompt")
      .map(({ params }) => params.prompt);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
const antigravityLists = {
  "trusted-and-untrusted-history": [
    sys("Trusted rule", { instructions: true }),
    sys("Untrusted note"),
    usr("Old question"),
    asst("Old answer", { exchange }),
    sys("Late rule", { instructions: true, userInstructions: true }),
    usr("Question now"),
  ],
  "only-the-user": [usr("Question now")],
};

async function record() {
  const adapter = await adapters();
  const claude = await claudeRunner();
  const out = { trust: {}, prepared: {}, antigravity: {} };
  const claudeOrder = [];
  const mismatches = [];
  try {
    for (const [name, { messages, tools }] of Object.entries(trust)) {
      out.trust[name] = await through(adapter, claude, messages, { tools });
      claudeOrder.push(out.trust[name]);
    }
    for (const [name, spec] of Object.entries(prepared)) {
      const { retriever, ...args } = spec.build();
      const context = await new ContextManager({ kind: spec.kind ?? "jai" }).prepare({
        ...args,
        ...(retriever ? { retriever } : {}),
      });
      const messages = context.messages;
      const sections = sectionsOf(messages);
      out.prepared[name] = {
        sections,
        ...(await through(adapter, claude, messages)),
      };
      claudeOrder.push(out.prepared[name]);
      mismatches.push(
        ...(JSON.stringify([...new Set(sections)].sort()) === JSON.stringify([...spec.holds].sort())
          ? []
          : [`${name}: holds ${[...new Set(sections)].join(", ")}`]),
      );
    }
    const results = await claude.results();
    let at = 0;
    for (const item of claudeOrder) {
      item.claude.on = results[at++];
      item.claude.off = results[at++];
    }
    const prompts = await antigravityPrompts(antigravityLists);
    Object.keys(antigravityLists).forEach((name, i) => (out.antigravity[name] = prompts[i]));
  } finally {
    await claude.close();
  }
  return { out: normalise(brief(out)), mismatches };
}

const { out: actual, mismatches } = await record();
if (process.env.UPDATE_GOLDEN === "1")
  writeFileSync(GOLDEN, JSON.stringify(actual, null, 1) + "\n");
const golden = JSON.parse(readFileSync(GOLDEN, "utf8"));

test("the golden has the same cases as the run", () => {
  for (const part of ["trust", "prepared", "antigravity"])
    assert.deepEqual(Object.keys(actual[part]), Object.keys(golden[part]), part);
});

test("each prepared list holds the sections it names", () => {
  assert.deepEqual(mismatches, []);
});

for (const part of ["trust", "prepared", "antigravity"])
  for (const name of Object.keys(actual[part]))
    test(`${part}: ${name}`, () => {
      assert.deepEqual(actual[part][name], golden[part][name]);
      // The order of the keys is on the wire too (a body is JSON text), and deepEqual does not see it.
      assert.equal(JSON.stringify(actual[part][name]), JSON.stringify(golden[part][name]));
    });

test("the lists together hold every section of a request, in the order it is put together in", () => {
  const seen = new Set();
  const pairs = new Set();
  for (const { sections } of Object.values(actual.prepared)) {
    const order = sections.map((s) => ORDER.indexOf(s));
    assert.deepEqual(
      order,
      [...order].sort((a, b) => a - b),
    );
    for (const s of sections) seen.add(s);
    const present = ORDER.filter((s) => sections.includes(s));
    present.forEach((s, i) => i && pairs.add(`${present[i - 1]}|${s}`));
  }
  assert.deepEqual(
    ORDER.filter((s) => !seen.has(s)),
    [],
  );
  // Each neighbouring pair is held together by some list.
  const missing = ORDER.slice(1)
    .map((s, i) => `${ORDER[i]}|${s}`)
    .filter((pair) => !pairs.has(pair));
  assert.deepEqual(missing, []);
});
