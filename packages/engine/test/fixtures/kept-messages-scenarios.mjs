// The histories that prove the option off sends what the engine sent before the option existed (kept-messages.test.mjs).
// Each scenario is deterministic: fixed ids, fixed times, a compactor that writes a fixed summary of what it was given, and for the
// engine ones, ids and times that the engine makes are replaced by placeholders. Their output was recorded on the commit before the
// option existed (fixtures/kept-messages-off.json, with the commit of each scenario) by recordOff(), and the test replays them against
// the current code and says which turn and which message of a scenario differs. How to record one again: record-kept-messages-off.mjs.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modelHistory } from "../../src/index.ts";
import { ContextManager, SUMMARY_SECTIONS } from "../../../plugins/context/src/context.ts";
import * as context from "../../../plugins/context/src/context.ts";
import { runRounds } from "../../src/rounds.ts";
import { ToolRegistry, toolContracts } from "../../src/tools/registry.ts";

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

// The sentence exists where the option does: the recorder runs these scenarios on the commit before it, which has no such export (a named
// import of it would not link there). Only the scenarios that count the block's tokens use it, and they run with the option on.
const KEPT_MESSAGES_SENTENCE = context.KEPT_MESSAGES_SENTENCE ?? "";

export const filler = (chars, seed = "lorem ipsum ") =>
  seed.repeat(Math.ceil(chars / seed.length)).slice(0, chars);

/** A stored message as the engine's getChat returns it. */
export const row = (id, role, content, extra = {}) => ({
  id,
  role,
  content,
  status: "complete",
  sender: role === "user" ? "user" : undefined,
  batchId: null,
  createdAt: new Date(
    Date.UTC(2026, 10, 1, 8, 0) +
      (Number(id.replace(/\D/g, "") || 0) * 2 + (/^[ar]/.test(id) ? 1 : 0)) * 60_000,
  ).toISOString(),
  ...extra,
});

/** Turns i0..i1-1: a user message and a reply, with unique words so a test can find each. */
export function turns(i0, i1, { userChars = 600, replyChars = 2000, extra = () => ({}) } = {}) {
  const out = [];
  for (let i = i0; i < i1; i++) {
    out.push(
      row(`u${i}`, "user", `Question ${i}: ${filler(userChars, `ask${i} `)}`, extra(i)),
      row(`a${i}`, "assistant", `Answer ${i}: ${filler(replyChars, `reply${i} `)}`),
    );
  }
  return out;
}

export const summaryText = (tag) =>
  SUMMARY_SECTIONS.map((name) => `## ${name}\n- ${tag}`).join("\n");

/** A compactor that writes a summary that names the size of what it was given, and counts its calls. */
export function fixedCompactor() {
  const seen = { calls: 0 };
  return {
    seen,
    compact: async ({ messages }) => {
      seen.calls++;
      return summaryText(`folded ${messages[0].content.length} characters`);
    },
  };
}

/** The sources of a prompt. What a turn is given besides its messages was called `project` when most scenarios were recorded. */
const sourcesView = ({ role, project = role, ...rest }) => ({ ...rest, project });
const view = (result) => ({
  keys: Object.keys(result).sort(),
  ...JSON.parse(JSON.stringify(result, (key, v) => (key === "sources" && v ? sourcesView(v) : v))),
});
/** Long instructions of a role, with a line before them. */
export const instructed = (text) => ({
  roleInstructions: [`Standing instructions of this role:\n${text}`],
});

/** What a turn does with a stored chat: prepares it and keeps the saved fold, as the engine saves it, for the next turn. */
export function chat({
  window,
  manager = new ContextManager(),
  compactor = fixedCompactor(),
  route,
}) {
  const state = { summary: undefined, compactedThrough: undefined };
  return {
    state,
    compactor,
    async turn(rows, options = {}, { payloadFor } = {}) {
      const result = await manager.prepare({
        // The user's own messages are recorded only for a turn that lists them: off, the history is what it always was.
        messages: modelHistory(
          rows,
          payloadFor,
          undefined,
          options.keptMessages ? { userMessages: true } : undefined,
        ),
        route: route ?? { contextWindow: window },
        compactor,
        chatId: "scenario",
        summary: state.summary,
        compactedThrough: state.compactedThrough,
        ...options,
        // The recorder runs on commits that called it project.
        ...(options.roleContext ? { project: options.roleContext } : {}),
      });
      if (result.compactedThrough) {
        state.summary = result.summary;
        state.compactedThrough = result.compactedThrough;
      }
      return result;
    },
  };
}

const image = (id, filename) => ({
  id,
  kind: "image",
  filename,
  mimeType: "image/png",
  byteSize: 1200,
  width: 40,
  height: 30,
  estimatedTokens: 20,
  status: "ready",
});
const textFile = (id, filename, extractedText) => ({
  id,
  kind: "text",
  filename,
  mimeType: "text/plain",
  byteSize: extractedText.length,
  estimatedTokens: 10,
  status: "ready",
  extractedText,
});

const withAttachments = (i) =>
  i === 3
    ? { attachments: [image("att1", "photo.png"), textFile("att2", "notes.txt", "file body one")] }
    : i === 4
      ? { content: "", attachments: [image("att3", "only.png")] }
      : {};

/** Every scenario returns what the context manager made of it, for each turn it ran. The names are the fixture's keys. */
export const SCENARIOS = {
  "a short chat, nothing folded": async () => {
    const c = chat({ window: 32_000 });
    const rows = turns(0, 3, { userChars: 80, replyChars: 120 });
    rows.push(row("u3", "user", "Third question."));
    return [view(await c.turn(rows))];
  },
  "one compaction": async () => {
    const c = chat({ window: 32_000 });
    const rows = turns(0, 30);
    rows.push(row("u30", "user", "Where were we?"));
    return [view(await c.turn(rows)), c.compactor.seen.calls];
  },
  "two compactions, then a quiet turn": async () => {
    const c = chat({ window: 32_000 });
    const rows = turns(0, 30);
    rows.push(row("u30", "user", "First follow-up."));
    const first = view(await c.turn(rows));
    rows.push(
      row("a30", "assistant", "Done."),
      ...turns(31, 62),
      row("u62", "user", "Second follow-up."),
    );
    const second = view(await c.turn(rows));
    rows.push(row("a62", "assistant", "Also done."), row("u63", "user", "Third follow-up."));
    const third = view(await c.turn(rows));
    return [first, second, third, c.compactor.seen.calls];
  },
  "a compactor that fails takes the fallback trim": async () => {
    const manager = new ContextManager({ breakerCooldownTurns: 2 });
    const compactor = {
      compact: async () => {
        throw new Error("the summary model is down");
      },
    };
    const c = chat({ window: 32_000, manager, compactor });
    const rows = turns(0, 30);
    rows.push(row("u30", "user", "Where were we?"));
    const first = view(await c.turn(rows));
    rows.push(row("a30", "assistant", "Here."), row("u31", "user", "And now?"));
    const second = view(await c.turn(rows));
    return [first, second];
  },
  "a batch of user messages and an agent's report, folded": async () => {
    const c = chat({ window: 32_000 });
    const rows = [];
    for (let i = 0; i < 12; i++) {
      rows.push(
        row(`b${i}a`, "user", `Batch ${i}, first: ${filler(300, `one${i} `)}`, {
          batchId: `batch${i}`,
        }),
        row(`b${i}b`, "user", `Report from the agent ${i}: ${filler(2500, `agent${i} `)}`, {
          sender: "agent",
          batchId: `batch${i}`,
        }),
        row(`b${i}c`, "user", `Batch ${i}, second: ${filler(300, `two${i} `)}`, {
          batchId: `batch${i}`,
        }),
        row(`r${i}`, "assistant", `Reply ${i}: ${filler(2500, `reply${i} `)}`),
      );
    }
    rows.push(row("u99", "user", "Anything else?"));
    return [view(await c.turn(rows))];
  },
  "attachments, one with no words": async () => {
    const c = chat({ window: 32_000 });
    const rows = turns(0, 20, { extra: withAttachments });
    rows.push(row("u20", "user", "What did the pictures show?"));
    return [view(await c.turn(rows))];
  },
  "attachments, folded": async () => {
    const c = chat({ window: 32_000 });
    const rows = turns(0, 34, { extra: withAttachments });
    rows.push(row("u34", "user", "What did the pictures show?"));
    return [view(await c.turn(rows)), c.compactor.seen.calls];
  },
  "a role, workspace and notes, folded": async () => {
    const c = chat({ window: 32_000 });
    const rows = turns(0, 30);
    rows.push(row("u30", "user", "Continue."));
    return [
      view(
        await c.turn(rows, {
          roleContext: {
            roleInstructions: ["You are an agent.", "Keep answers brief."],
            blocks: ["Brief: compare the stores", "Acceptance check: they are compared"],
            volatile: ["Your agents:\n- id a1 running"],
          },
          workspace: { folder: "/w", memory: [{ source: "/w/m.md", text: "Memory" }] },
          notes: ["A note for this turn."],
          lessons: "Lessons:\n- Check the tests.",
        }),
      ),
    ];
  },
  "a small window with optional blocks shed": async () => {
    const c = chat({
      window: 3_000,
      manager: new ContextManager({ recentTurns: 1 }),
    });
    const rows = turns(0, 8, { userChars: 400, replyChars: 600 });
    rows.push(row("u8", "user", "Last one."));
    return [
      view(
        await c.turn(rows, {
          workspace: { folder: "/w", memory: [{ source: "/w/m.md", text: filler(2000, "mem ") }] },
          notes: [filler(1500, "note ")],
        }),
      ),
    ];
  },
  "a route with a window of 200,000 and a long history": async () => {
    const c = chat({ window: 200_000 });
    const rows = turns(0, 80, { userChars: 1200, replyChars: 9000 });
    rows.push(row("u80", "user", "Summarise the work."));
    return [view(await c.turn(rows)), c.compactor.seen.calls];
  },
};

/** The engine's own requests for a chat of a few turns, as the transport received them. */
export async function engineRequests({
  extra = {},
  inspect,
  between,
  userChars = 2400,
  replyChars = 3200,
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "jai-kept-off-"));
  const seen = [];
  const engine = new ChatEngine({
    dbPath: join(dir, "chats.sqlite"),
    routes: [{ id: "r", provider: "test", model: "m", contextWindow: 32_000 }],
    retriever: null,
    transport: {
      run: async (request) => {
        const last = request.messages.at(-1)?.content ?? "";
        if (String(last).startsWith("Summarize the historical source")) {
          seen.push({ compaction: true });
          return summaryText("engine fold");
        }
        seen.push({
          systemChannel: request.systemChannel,
          messages: request.messages,
          tools: request.tools ? true : false,
        });
        return `Reply ${seen.length}. ${filler(replyChars, "engine reply ")}`;
      },
    },
    ...extra,
  });
  try {
    const chat = engine.createChat();
    for (let i = 0; i < 18; i++) {
      await engine.send(chat.id, `Engine question ${i}. ${filler(userChars, `eq${i} `)}`, "r");
      await engine.whenIdle();
      between?.(i, engine, chat.id);
    }
    inspect?.(engine, chat.id);
    return seen;
  } finally {
    await engine.shutdown();
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
SCENARIOS["the engine, 18 turns that compact, tracker off"] = () => engineRequests();
// JAI's own context choice, fixed for the launch (context plugin, slots.ts): recorded on a commit from before the choice existed, where the
// option means nothing, so the file proves `jai@1` chosen sends what the engine sent before there was a choice.
SCENARIOS["the engine, 18 turns that compact, jai@1 chosen for the launch"] = () =>
  engineRequests({ extra: { contextOverride: "jai@1" } });

// --- More of what a turn carries: recalled turns, answers to questions, resume and checkpoint notes, pictures and PDFs, instructions
// --- that leave no room, and the cadence of compaction under tool definitions -------------------------------------------

const png1x1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const gif = (name) => ({
  type: "image",
  mimeType: "image/gif",
  filename: name,
  byteSize: 40,
  width: 8,
  height: 8,
  estimatedTokens: 12,
  data: "R0lGODlhAQABAAAAACw=",
});
const pdf = (name, pages) => ({
  type: "pdf",
  mimeType: "application/pdf",
  filename: name,
  byteSize: 90_000 * pages,
  pageCount: pages,
  estimatedTokens: 1500 * pages,
  data: "JVBERi0xLjQK",
});

SCENARIOS["retrieval recalls folded turns into the tail"] = async () => {
  const c = chat({ window: 32_000 });
  const rows = turns(0, 30);
  rows.push(row("u30", "user", "What did we say about question 3?"));
  const retriever = {
    retrieve: async ({ messages }) => ({
      backend: "test",
      messages: messages
        .filter((m) => m.id === "u3" || m.id === "a3")
        .map(({ id, role, content }) => ({ id, role, content })),
    }),
  };
  const first = view(await c.turn(rows, { retriever }));
  rows.push(row("a30", "assistant", "We said it."), row("u31", "user", "And question 4?"));
  const second = view(await c.turn(rows, { retriever }));
  return [first, second];
};

SCENARIOS["answers to questions, typed and picked, folded"] = async () => {
  const c = chat({ window: 32_000 });
  const rows = turns(0, 30, {
    extra: (i) =>
      i % 5 === 2
        ? {
            decisionAnswer: { question: `Which option for ${i}?`, options: ["red", "blue"] },
            batchId: `decision${i}`,
          }
        : {},
  });
  const payloads = new Map(
    rows
      .filter((m) => m.decisionAnswer)
      .map((m, k) => [
        m.id,
        {
          eventKind: "decision_answered",
          question: m.decisionAnswer.question,
          options: ["red", "blue"],
          answer: m.content,
          ...(k % 2 ? { picked: true } : {}),
        },
      ]),
  );
  rows.push(row("u30", "user", "Which did I pick?"));
  return [view(await c.turn(rows, {}, { payloadFor: (m) => payloads.get(m.id) ?? null }))];
};

SCENARIOS["resume and checkpoint notes, folded"] = async () => {
  const c = chat({ window: 32_000 });
  const rows = [];
  for (let i = 0; i < 16; i++) {
    rows.push(
      row(`u${i}`, "user", `Question ${i}: ${filler(500, `ask${i} `)}`),
      row(`a${i}`, "assistant", `Answer ${i}: ${filler(2400, `reply${i} `)}`),
    );
    if (i === 5)
      rows.push(
        row("n1", "user", "Reopened.", { sender: "engine", batchId: "resume1", eventId: "e1" }),
        row("a-r1", "assistant", "Continuing."),
      );
    if (i === 9)
      rows.push(
        row("n2", "user", "Checkpoint.", { sender: "engine", batchId: "cp1", eventId: "e2" }),
        row("a-r2", "assistant", "Next step."),
      );
  }
  rows.push(row("u99", "user", "Where are we?"));
  const payloads = new Map([
    ["n1", { eventKind: "resume", resume: true }],
    ["n2", { eventKind: "checkpoint", n: 1 }],
  ]);
  return [view(await c.turn(rows, {}, { payloadFor: (m) => payloads.get(m.id) ?? null }))];
};

SCENARIOS["a steered batch, folded"] = async () => {
  const c = chat({ window: 32_000 });
  const rows = [];
  for (let i = 0; i < 12; i++)
    rows.push(
      row(`s${i}a`, "user", `Start ${i}: ${filler(250, `go${i} `)}`, { batchId: `steer${i}` }),
      row(`s${i}b`, "user", `Steer ${i}: ${filler(250, `turn${i} `)}`, {
        batchId: `steer${i}`,
      }),
      row(`r${i}`, "assistant", `Done ${i}: ${filler(3000, `reply${i} `)}`),
    );
  rows.push(row("u99", "user", "Anything open?"));
  return [view(await c.turn(rows))];
};

SCENARIOS["a GIF to convert and a PDF to paginate, in the turn and folded"] = async () => {
  const route = {
    contextWindow: 32_000,
    supportsImages: true,
    supportedImageFormats: ["image/png"],
    supportsPdf: true,
  };
  const c = chat({ window: 32_000, route });
  const rows = turns(0, 24, {
    extra: (i) => (i === 3 ? { parts: [gif("old.gif"), pdf("old.pdf", 2)] } : {}),
  });
  rows.push(row("u24", "user", "Read these.", { parts: [gif("new.gif"), pdf("new.pdf", 2)] }));
  return [
    view(
      await c.turn(rows, {
        canPaginatePdf: true,
        convertGifToPng: async () => png1x1,
        routeCapabilities: { canConvertGif: true },
      }),
    ),
  ];
};

SCENARIOS["24,000 tokens, 95,200 characters of instructions"] = async () => {
  const c = chat({ window: 24_000 });
  // An earlier fold, so that the option on has messages to list: the prompt only just fits without them.
  c.state.summary = summaryText("older");
  c.state.compactedThrough = "a5";
  const rows = turns(0, 6, { userChars: 120, replyChars: 200 });
  rows.push(row("u6", "user", "Go on."));
  return [
    view(await c.turn(rows, { roleContext: instructed(filler(95_200, "Instruction line. ")) })),
  ];
};

SCENARIOS[
  "32,000 tokens, a failing compactor, 24,000 characters of instructions, 14,000-character replies"
] = async () => {
  const compactor = {
    compact: async () => {
      throw new Error("the summary model is down");
    },
  };
  const c = chat({ window: 32_000, compactor });
  const rows = turns(0, 12, { userChars: 400, replyChars: 14_000 });
  rows.push(row("u12", "user", "Where were we?"));
  return [
    view(await c.turn(rows, { roleContext: instructed(filler(24_000, "Instruction line. ")) })),
  ];
};

SCENARIOS["32,000 tokens, 64,000 to 68,000 characters of instructions, a 2-page PDF"] =
  async () => {
    const route = { contextWindow: 32_000, supportsPdf: true };
    const out = [];
    for (const chars of [64_000, 65_500, 67_000, 68_000]) {
      const c = chat({ window: 32_000, route });
      const rows = turns(0, 5, { userChars: 200, replyChars: 300 });
      rows.push(row("u5", "user", "Read this.", { parts: [pdf("two.pdf", 2)] }));
      out.push(
        view(
          await c.turn(rows, {
            canPaginatePdf: true,
            roleContext: instructed(filler(chars, "Instruction line. ")),
          }),
        ),
      );
    }
    return out;
  };

SCENARIOS[
  "a folded 1,500-character message with ten long file names, at 16,000 and 24,000 tokens"
] = async () => {
  const out = [];
  for (const window of [16_000, 24_000]) {
    const c = chat({ window });
    const names = Array.from({ length: 10 }, (_, k) => `${"n".repeat(230)}${k}.png`);
    const rows = turns(0, 30, {
      userChars: 150,
      replyChars: 1_800,
      extra: (i) =>
        i === 28
          ? {
              content: filler(1_500, "long ask "),
              attachments: names.map((n, k) => image(`f${k}`, n)),
            }
          : {},
    });
    rows.push(row("u30", "user", "What next?"));
    out.push(view(await c.turn(rows)));
  }
  return out;
};

/** A seeded random number in [0, 1), the same sequence for the same seed. */
export const random = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
};
/**
 * How much a turn weighs next to the base turn (the sizes a case names), by its number: steady, jittering between a tenth and twice,
 * mostly small with a turn six times as big now and then, bursts of four big turns among small ones, growing over 40 turns and then
 * dropping back, and alternating between small and big. `r` is the case's random sequence.
 */
export const TURN_SHAPES = {
  even: () => 1,
  jitter: (r) => 0.1 + 1.9 * r(),
  heavy: (r) => (r() < 0.1 ? 6 : 0.45),
  burst: (r, i) => (i % 12 < 4 ? 2.4 : 0.3),
  rising: (r, i) => 0.3 + (i % 40) / 25,
  alt: (r, i) => (i % 2 ? 1.8 : 0.2),
};
/** How long the summary a fold writes is, in characters, by the number of folds before it and the cap it is asked to keep to. */
export const SUMMARY_SHAPES = {
  short: () => 300,
  grow: (folds, cap) => Math.min(cap, 600 + 500 * folds),
  cap: (folds, cap) => cap,
  rand: (folds, cap, r) => Math.floor(cap * (0.2 + 0.8 * r())),
};
/** A summary with every section, about `chars` characters long. */
export const sizedSummary = (chars) => {
  const per = Math.max(1, Math.floor(chars / SUMMARY_SECTIONS.length) - 30);
  return SUMMARY_SECTIONS.map((name) => `## ${name}\n- ${"s".repeat(per)}`)
    .join("\n")
    .slice(0, chars);
};

/**
 * Which turns compact, for a chat of `turnsCount` turns (a user message of 300 characters, a reply of 1,200) under a fixed overhead of
 * tool definitions and a block in the tail that the prompt never sheds (`volatile`, its size in tokens), at a window: the rows the engine would send, and the size the provider reports for the turn
 * before, which is the estimate plus the overhead. Returns a string of the turns that compacted ("x") and the quiet ones (".").
 * `renew` gives the chat a new manager every that many turns (a restart, or another process: what a manager remembers is lost), and
 * `alternate` sends every other turn to a route whose window is that many times the window (the account the turn falls back to).
 * `verbatim` is, for each turn, how many user messages the prompt carried word for word. `shape` (one of TURN_SHAPES) makes the turns
 * uneven, and `summaryShape` (one of SUMMARY_SHAPES) makes the summaries a fold writes differ in length; `seed` fixes what is random.
 */
export async function cadenceDetail({
  window,
  overhead,
  volatile,
  turnsCount = 60,
  userChars = 300,
  replyChars = 1200,
  keptMessages = false,
  renew = 0,
  alternate = 0,
  summaryChars = 0,
  shape = "even",
  summaryShape = "",
  seed = 1,
}) {
  let manager = new ContextManager();
  let calls = 0,
    folds = 0,
    refused = 0;
  const turnRandom = random(seed),
    summaryRandom = random(seed + 99);
  const compactor = {
    compact: async ({ maxSummaryChars }) => {
      calls++;
      if (summaryShape)
        return sizedSummary(SUMMARY_SHAPES[summaryShape](folds, maxSummaryChars, summaryRandom));
      return summaryText(summaryChars ? filler(summaryChars, "fold detail ") : "a fold");
    },
  };
  const rows = [];
  let summary,
    compactedThrough,
    previous,
    line = "",
    withBlock = 0,
    biggest = 0;
  const verbatim = [],
    // The tokens the block and its sentence take in each turn's prompt, 0 where there is none.
    keptTokens = [];
  for (let i = 0; i < turnsCount; i++) {
    if (renew && i % renew === 0) manager = new ContextManager();
    // The measured size belongs to the route that was asked: with another window the turn before is not a measure of this one.
    const route = { contextWindow: alternate && i % 2 ? Math.round(window * alternate) : window };
    const weight = TURN_SHAPES[shape](turnRandom, i);
    const askChars =
      shape === "even" ? userChars : Math.max(20, Math.floor(userChars * (0.5 + weight / 2)));
    const answerChars =
      shape === "even" ? replyChars : Math.max(40, Math.floor(replyChars * weight));
    rows.push(row(`u${i}`, "user", `Question ${i}: ${filler(askChars, `ask${i} `)}`));
    const before = calls;
    const ask = () =>
      manager.prepare({
        messages: modelHistory(
          rows,
          undefined,
          undefined,
          keptMessages ? { userMessages: true } : undefined,
        ),
        route,
        compactor,
        chatId: "cadence",
        summary,
        compactedThrough,
        measured: previous && {
          inputTokens: previous.estimatedTokens + overhead,
          estimatedTokens: previous.estimatedTokens,
        },
        ...(volatile
          ? { roleContext: { volatile: [filler(volatile * 4 - 2, "tail detail ")] } }
          : {}),
        ...(keptMessages ? { keptMessages: true } : {}),
      });
    let result;
    try {
      result = await ask();
    } catch {
      // A chat whose turns do not fit the window is refused, as the engine refuses it; the turn is over and the chat goes on.
      refused++;
      rows.push(row(`a${i}`, "assistant", `Answer ${i}: ${filler(answerChars, `reply${i} `)}`));
      continue;
    }
    if (result.compactedThrough) {
      summary = result.summary;
      compactedThrough = result.compactedThrough;
      folds++;
    }
    if (result.keptMessages?.length) withBlock++;
    biggest = Math.max(biggest, result.inputTokens);
    verbatim.push(result.messages.filter((m) => m.role === "user").length);
    keptTokens.push(
      result.messages
        .filter(
          (m) =>
            m.role === "system" &&
            (m.content.startsWith("Earlier messages of the user") ||
              m.content === KEPT_MESSAGES_SENTENCE),
        )
        .reduce((n, m) => n + Math.ceil(m.content.length / 4), 0),
    );
    previous = result;
    line += calls > before ? "x" : ".";
    rows.push(row(`a${i}`, "assistant", `Answer ${i}: ${filler(answerChars, `reply${i} `)}`));
  }
  return { line, withBlock, calls, biggest, verbatim, keptTokens, refused };
}
/**
 * The folds of a chat run without the block (the rows, the summary and the fold are off's, turn after turn), each asked again from that
 * same state by a manager that lists the user's messages: so the two folds start from exactly the same chat and their prompts can be
 * compared one for one. Returns, for each turn where both fold, how many user messages each prompt carries word for word, and the size
 * of the block and of its sentence in tokens.
 */
export async function foldPairs({
  window,
  overhead,
  volatile,
  turnsCount = 80,
  userChars = 300,
  replyChars = 1200,
}) {
  const off = new ContextManager();
  const compactor = { compact: async () => summaryText("a fold") };
  const rows = [];
  const pairs = [];
  let summary, compactedThrough, previous;
  for (let i = 0; i < turnsCount; i++) {
    rows.push(row(`u${i}`, "user", `Question ${i}: ${filler(userChars, `ask${i} `)}`));
    const ask = (keptMessages, manager) =>
      manager.prepare({
        messages: modelHistory(
          rows,
          undefined,
          undefined,
          keptMessages ? { userMessages: true } : undefined,
        ),
        route: { contextWindow: window },
        compactor,
        chatId: "pairs",
        summary,
        compactedThrough,
        measured: previous && {
          inputTokens: previous.estimatedTokens + overhead,
          estimatedTokens: previous.estimatedTokens,
        },
        ...(volatile
          ? { roleContext: { volatile: [filler(volatile * 4 - 2, "tail detail ")] } }
          : {}),
        ...(keptMessages ? { keptMessages: true } : {}),
      });
    const base = await ask(false, off);
    const kept = await ask(true, new ContextManager());
    if (base.compactedThrough && kept.compactedThrough) {
      const users = (r) => r.messages.filter((m) => m.role === "user").length;
      pairs.push({
        turn: i,
        off: users(base),
        on: users(kept),
        keptTokens: kept.messages
          .filter(
            (m) =>
              m.role === "system" &&
              (m.content.startsWith("Earlier messages of the user") ||
                m.content === KEPT_MESSAGES_SENTENCE),
          )
          .reduce((n, m) => n + Math.ceil(m.content.length / 4), 0),
        // Whether the fold the option off makes has room, under the goal, for the block.
        offAt: base.inputTokens,
        onAt: kept.inputTokens,
      });
    } else if (Boolean(base.compactedThrough) !== Boolean(kept.compactedThrough)) {
      pairs.push({ turn: i, off: null, on: null, lone: base.compactedThrough ? "off" : "on" });
    }
    if (base.compactedThrough) {
      summary = base.summary;
      compactedThrough = base.compactedThrough;
    }
    previous = base;
    rows.push(row(`a${i}`, "assistant", `Answer ${i}: ${filler(replyChars, `reply${i} `)}`));
  }
  return pairs;
}
export const cadence = async (options) => (await cadenceDetail(options)).line;
SCENARIOS["compaction cadence at 16,000, 24,000 and 32,000 tokens under tool definitions"] =
  async () => ({
    "16,000": await cadence({ window: 16_000, overhead: 4_800 }),
    "24,000": await cadence({ window: 24_000, overhead: 8_400 }),
    "32,000": await cadence({ window: 32_000, overhead: 11_200 }),
    "32,000 without overhead": await cadence({ window: 32_000, overhead: 0 }),
  });

/**
 * The engine over `turnsCount` turns of a chat with tools, as headroom's setup() runs it: each turn reads a file
 * once and answers. The request's size, for the turn's budget and for the provider's count of it, is its messages, the tool definitions
 * and a fixed padding that brings the definitions to `overhead` tokens (the app's plain chat has about 5,400 tokens of them). Returns
 * the replies that compacted first ("x") and the others ("."), how many summaries were asked for, the checkpoints, how many replies
 * carried a block, the turns each reply's request carried word for word, and the replies' metrics.
 */
export async function engineCadence({
  window,
  overhead,
  userChars,
  replyChars,
  turnsCount = 40,
  extra = {},
}) {
  const dir = mkdtempSync(join(tmpdir(), "jai-kept-cadence-"));
  const workspace = join(dir, "workspace");
  mkdirSync(workspace);
  writeFileSync(join(workspace, "notes.txt"), filler(600, "notes line. "));
  const tools = createMacTools({ workspaceRoot: workspace, fileTools: true });
  let requests = 0;
  // The turns the first request of each reply carried word for word (user messages), as the model was sent them.
  const verbatim = [];
  // The size of each request for a summary, in characters: what a fold hands the summary model (its source, and the summary it rewrites).
  const summarySizes = [];
  const engine = new ChatEngine({
    dbPath: join(dir, "chats.sqlite"),
    routes: [{ id: "r", provider: "test", model: "m", contextWindow: window }],
    retriever: null,
    toolRegistry: tools,
    transport: {
      async run(request) {
        if (
          String(request.messages.at(-1)?.content).startsWith("Summarize the historical source")
        ) {
          requests++;
          summarySizes.push(JSON.stringify(request.messages).length);
          return summaryText("a fold");
        }
        verbatim.push(request.messages.filter((m) => m.role === "user").length);
        const toolChars = JSON.stringify(request.tools?.definitions ?? []).length;
        const pad = Math.max(0, overhead * 4 - toolChars);
        const wire = request.messages.map(({ role, content }) => ({ role, content }));
        const wireChars = () => JSON.stringify(wire).length + toolChars + pad;
        let round = 0;
        const session = {
          size: wireChars(),
          contextWindow: request.route.contextWindow,
          async send({ final, onText, onRequest }) {
            const chars = wireChars();
            onRequest?.(chars);
            const calls =
              final || round++ > 0 || !request.tools
                ? []
                : [
                    {
                      id: `c${requests}-${wire.length}`,
                      name: "read_file",
                      arguments: { path: "notes.txt" },
                    },
                  ];
            onText(calls.length ? "Reading." : `Done. ${filler(replyChars, "engine reply ")}`);
            if (calls.length) wire.push({ role: "assistant", content: "Reading.", calls });
            return {
              calls,
              chars: replyChars + 8,
              usage: { inputTokens: Math.ceil(chars / 4), outputTokens: 40 },
            };
          },
          results(list) {
            for (const r of list) wire.push({ role: "tool", id: r.call.id, content: r.content });
          },
        };
        return runRounds(session, { ...request, retry: { attempts: 0 } });
      },
    },
    ...extra,
  });
  try {
    const chat = engine.createChat();
    for (let i = 0; i < turnsCount; i++) {
      await engine.send(chat.id, `Question ${i}. ${filler(userChars, `eq${i} `)}`, "r");
      await engine.whenIdle();
    }
    const replies = engine
      .getChat(chat.id)
      .messages.filter((m) => m.role === "assistant" && m.metrics);
    return {
      line: replies.map((m) => (m.metrics.compactorCalls > 0 ? "x" : ".")).join(""),
      requests,
      checkpoints: replies.filter((m) => m.metrics.checkpoint).length,
      withBlock: replies.filter((m) => m.metrics.keptCount > 0).length,
      replies: replies.length,
      verbatim,
      summarySizes,
      metrics: replies.map((m) => m.metrics),
    };
  } finally {
    engine.interruptRuns();
    await engine.whenIdle();
    await engine.shutdown();
    engine.close();
    await tools.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
}
SCENARIOS[
  "the engine over 40 turns under tool definitions, at 16,000 and 32,000 tokens, tracker off"
] = async () => {
  const out = {};
  for (const [window, overhead, userChars, replyChars] of [
    [16_000, 5_600, 500, 1_200],
    [32_000, 11_200, 400, 5_000],
  ]) {
    const { line, requests, checkpoints } = await engineCadence({
      window,
      overhead,
      userChars,
      replyChars,
    });
    out[window] = { line, requests, checkpoints };
  }
  return out;
};

// --- The engine with several kinds of chat ------------------------------------------------------------------------------------------

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const ISO = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g;
/** What the engine makes up (ids, times) replaced by placeholders, so two runs of the same script read the same. */
export const normalize = (value) =>
  JSON.parse(JSON.stringify(value).replace(UUID, "<id>").replace(ISO, "<time>"));
const isAgent = (messages) =>
  messages.some((m) => m.role === "system" && m.content.startsWith("You are an agent:"));
const lastText = (messages) => messages.findLast((m) => m.role === "user")?.content ?? "";

/**
 * A real engine with the agent tools and a scripted model, and a transcript for each agent when it is first woken (`seed()` gives
 * [sender, text] rows), so that its first turn folds. Returns what each kind of chat was sent, by kind.
 */
export function agentWorld({ seed, script, engineOptions = {}, window = 32_000 }) {
  const dir = mkdtempSync(join(tmpdir(), "jai-kept-world-"));
  const tools = createMacTools({ workspaceRoot: dir });
  const sent = { chat: [], agent: [], compactions: 0 };
  const engine = new ChatEngine({
    dbPath: join(dir, "chats.sqlite"),
    routes: [{ id: "one", provider: "test", model: "m", contextWindow: window }],
    toolRegistry: tools,
    retriever: null,
    ...engineOptions,
    transport: {
      async run(request) {
        const { messages, tools: given } = request;
        if (String(messages.at(-1)?.content).startsWith("Summarize the historical source")) {
          sent.compactions++;
          return summaryText("a fold");
        }
        const kind = isAgent(messages) ? "agent" : "chat";
        sent[kind].push({ messages, systemChannel: request.systemChannel });
        return (await script({ messages, tools: given, kind })) ?? "ok";
      },
    },
  });
  const wake = engine.wakeSoon.bind(engine);
  const seeded = new Set();
  engine.wakeSoon = (id, options) => {
    const role = engine.db.prepare("SELECT role FROM chats WHERE id=?").get(id)?.role;
    if (!seeded.has(id) && role === "agent") {
      seeded.add(id);
      const insert = engine.db.prepare(
        "INSERT INTO messages(id,chat_id,role,content,status,sender,created_at) VALUES(?,?,?,?,'complete',?,?)",
      );
      seed().forEach(([who, text], i) =>
        insert.run(
          `seed-${id}-${i}`,
          id,
          who === "assistant" ? "assistant" : "user",
          text,
          who === "assistant" ? null : who,
          new Date(Date.UTC(2026, 10, 1, 8, i)).toISOString(),
        ),
      );
    }
    return wake(id, options);
  };
  return {
    engine,
    sent,
    dir,
    async close() {
      engine.interruptRuns();
      await engine.whenIdle();
      if (!engine.closed) engine.close();
      await tools.shutdown();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const oldRows = (who, replyChars = 9000) =>
  Array.from({ length: 8 }, (_, i) => [
    [who, `Earlier line ${i}: ${filler(300, `old${i} `)}`],
    ["assistant", `Reply ${i}: ${filler(replyChars, `reply${i} `)}`],
  ]).flat();

SCENARIOS["a chat and its agent, each folded"] = async () => {
  const world = agentWorld({
    seed: () => [["parent", "Brief from the starter."], ...oldRows("")],
    script: async ({ messages, tools, kind }) => {
      if (kind === "agent") return "Read.\nEvidence: ok\nOutcome: completed";
      if (lastText(messages) === "plain")
        await tools.call({
          name: "agent_start",
          id: "a1",
          arguments: { acceptance: "It is done.", brief: "read the notes" },
        });
      return lastText(messages).startsWith("Filler") ? filler(9000, "long reply ") : "ok";
    },
  });
  try {
    const { engine } = world;
    const plain = engine.createChat();
    await engine.send(plain.id, "plain", "one");
    await engine.whenIdle();
    for (let i = 0; i < 9; i++) {
      await engine.send(plain.id, `Filler message ${i}`, "one");
      await engine.whenIdle();
    }
    await engine.send(plain.id, "Please add a chart.", "one");
    await engine.whenIdle();
    return normalize({ ...world.sent });
  } finally {
    await world.close();
  }
};

SCENARIOS["a chat with two steers in a held tool call"] = async () => {
  const dir = mkdtempSync(join(tmpdir(), "jai-kept-steer-"));
  const registry = new ToolRegistry(toolContracts).register("web_search", {
    id: "fake-search",
    version: "1",
    execute: async ({ query }) => ({ content: `found: ${query}`, isError: false }),
  });
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  const seen = [];
  const engine = new ChatEngine({
    dbPath: join(dir, "chats.sqlite"),
    routes: [{ id: "one", provider: "test", model: "m", contextWindow: 32_000 }],
    toolRegistry: registry,
    retriever: null,
    transport: {
      run(request) {
        const wire = request.messages.map((m) => ({ role: m.role, content: m.content }));
        let round = 0;
        const session = {
          size: JSON.stringify(wire).length,
          contextWindow: request.route.contextWindow,
          async send({ onText }) {
            seen.push({ round, messages: wire.map((m) => ({ ...m })) });
            const calls =
              seen.length === 1 && round === 0
                ? [{ id: "c1", name: "web_search", arguments: { query: "tests" } }]
                : [];
            onText(calls.length ? "Starting." : `Done ${seen.length}. ${filler(3000, "reply ")}`);
            round++;
            if (calls.length) wire.push({ role: "assistant", content: "Starting.", calls });
            return { calls, chars: 100 };
          },
          results(list) {
            for (const r of list) wire.push({ role: "tool", id: r.call.id, content: r.content });
          },
          steer(messages) {
            const items = messages
              .filter((m) => typeof m === "string")
              .map((content) => ({ role: "user", content }));
            wire.push(...items);
            return JSON.stringify(items).length;
          },
        };
        const wrapped = request.tools
          ? {
              ...request.tools,
              async call(call) {
                entered.resolve();
                await release.promise;
                return request.tools.call(call);
              },
            }
          : undefined;
        return runRounds(session, { ...request, tools: wrapped, retry: { attempts: 0 } });
      },
    },
  });
  try {
    const chat = engine.createChat();
    const first = engine.send(chat.id, "Initial task");
    await entered.promise;
    // Sent now, so the running turn takes them, as every message sent during a run was before the message queue.
    await engine.send(chat.id, "First steer", undefined, { now: true });
    await engine.send(chat.id, "Second steer", undefined, { now: true });
    release.resolve();
    await first;
    await engine.whenIdle();
    for (let i = 0; i < 10; i++) {
      await engine.send(chat.id, `Next turn ${i}. ${filler(3000, `next${i} `)}`);
      await engine.whenIdle();
    }
    return normalize(seen);
  } finally {
    await engine.shutdown();
    await registry.shutdown();
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
};

SCENARIOS["the metrics of 18 replies that compact, tracker off"] = async () => {
  let metrics;
  await engineRequests({
    inspect: (engine, id) => {
      metrics = engine
        .getChat(id)
        .messages.filter((m) => m.metrics)
        .map((m) => {
          // The times are the clock's; the turns carried word for word is a count the engine did not make before the option, for any chat;
          // the Instructions choice and its scope are labels the engine did not record before the slot (instructions.test.mjs proves `none@1` sends the same);
          // so is the skill system's name (skill-golden.test.mjs proves `workspace@1` sends the same), and the context choice's
          // (context-systems.test.mjs proves `jai@1` sends the same);
          // the rest is what the engine counted and chose.
          const {
            firstTextMs: _first,
            totalMs: _total,
            prepareMs: _prepare,
            verbatimTurns: _verbatim,
            instructions: _instructions,
            instructionsScope: _scope,
            skills: _skills,
            context: _context,
            ...kept
          } = m.metrics;
          return kept.sources ? { ...kept, sources: sourcesView(kept.sources) } : kept;
        });
    },
  });
  return normalize(metrics);
};

// --- The fixture ---------------------------------------------------------------------------------------------------------------------

const sha = (value) =>
  createHash("sha256")
    .update(typeof value === "string" ? value : JSON.stringify(value))
    .digest("hex");
/**
 * What the fixture keeps of a scenario: for each result, the digest of its messages, a short digest of each message (so a failure can
 * say which one differs) and the digest of the rest of it (summary, sizes, what was dropped, the keys). A scenario that returns something
 * else than turns is one result.
 */
export function fingerprint(result) {
  const results = Array.isArray(result) ? result : [result];
  return results.map((one) => {
    if (one && typeof one === "object" && Array.isArray(one.messages)) {
      const { messages, ...rest } = one;
      return {
        messages: sha(messages).slice(0, 16),
        lines: messages.map((m) => sha(m).slice(0, 6)).join(""),
        rest: sha(rest).slice(0, 16),
      };
    }
    return { value: sha(one).slice(0, 16) };
  });
}
/** Says where a result differs from what was recorded, or null when it does not. */
export function difference(actual, recorded) {
  const now = fingerprint(actual);
  for (let i = 0; i < Math.max(now.length, recorded.length); i++) {
    const a = now[i],
      r = recorded[i];
    if (!a || !r) return `there are ${now.length} results where ${recorded.length} were recorded`;
    if (a.value !== r.value && (a.value || r.value))
      return `result ${i} differs (${a.value ? "a value" : "turn"})`;
    if (a.messages !== r.messages) {
      const results = Array.isArray(actual) ? actual : [actual];
      const messages = results[i].messages;
      const lines = a.lines.match(/.{6}/g) ?? [];
      const recordedLines = r.lines.match(/.{6}/g) ?? [];
      let at = 0;
      while (at < lines.length && at < recordedLines.length && lines[at] === recordedLines[at])
        at++;
      const m = messages[at];
      return `result ${i}, message ${at} of ${lines.length} (recorded ${recordedLines.length}) differs${m ? `: ${m.role} ${JSON.stringify(String(m.content).slice(0, 70))}` : " (it is missing now)"}`;
    }
    if (a.rest !== r.rest)
      return `result ${i}: the summary, the sizes, what was dropped or the keys differ`;
  }
  return null;
}

/** What the commit before the option produced, for the fixture. `only` names the scenarios to record; the others are kept from `kept`. */
export async function recordOff({ commit, only, kept = {}, full = {} }) {
  const out = {};
  for (const [name, run] of Object.entries(SCENARIOS)) {
    if (only && !only.includes(name) && kept[name]) {
      out[name] = kept[name];
      continue;
    }
    const result = JSON.parse(JSON.stringify(await run()));
    full[name] = result;
    out[name] = { base: commit, results: fingerprint(result) };
  }
  return out;
}
