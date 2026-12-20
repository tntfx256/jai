// Deterministic compaction cadence fixture. No model, network or database.
// Run: node packages/engine/test/compaction-cadence.sim.mjs
// With --kept the same turns run with the kept-messages option on (the user's own words listed after each fold), and each line also
// says how large that block and the sentence in front of it were. Without it the numbers are what they were before the option.
// Each turn is one user message and one assistant reply of fixed sizes.
// The fake compactor returns a full 2,000-character summary and counts its calls.
import { modelHistory } from "../src/index.ts";
import { ContextManager } from "../../plugins/context/src/context.ts";

const kept = process.argv.includes("--kept");

const scenarios = [
  {
    name: "long replies, 32,000 fallback",
    window: 32000,
    turns: 120,
    userChars: 400,
    replyChars: 6000,
  },
  {
    name: "long replies, 200,000 window",
    window: 200000,
    turns: 120,
    userChars: 400,
    replyChars: 6000,
  },
  {
    name: "short replies, 32,000 fallback",
    window: 32000,
    turns: 1200,
    userChars: 100,
    replyChars: 300,
  },
];

for (const { name, window, turns, userChars, replyChars } of scenarios) {
  const manager = new ContextManager();
  const messages = [];
  let summary,
    compactedThrough,
    calls = 0,
    first = null,
    compactingTurns = 0,
    keptTokens = [],
    keptListed = [];
  const compactor = {
    compact: async () => {
      calls++;
      return "s".repeat(2000);
    },
  };
  for (let turn = 0; turn < turns; turn++) {
    messages.push({
      id: `u${turn}`,
      role: "user",
      content: "q".repeat(userChars),
      status: "complete",
      sender: "user",
      createdAt: new Date(Date.UTC(2026, 10, 1, 8, 0) + turn * 120_000).toISOString(),
    });
    const before = calls;
    const result = await manager.prepare({
      // Rows as the engine reads them: a user message is the user's only once modelHistory has said so.
      messages: kept
        ? modelHistory(messages, undefined, undefined, { userMessages: true })
        : messages,
      ...(kept ? { keptMessages: true } : {}),
      summary,
      route: { contextWindow: window },
      compactor,
      compactedThrough,
      chatId: "fixture",
    });
    if (calls > before) {
      compactingTurns++;
      first ??= turn;
    }
    if (result.compactedThrough) {
      summary = result.summary;
      compactedThrough = result.compactedThrough;
      if (kept) {
        const block = result.messages.find((m) =>
          m.content.startsWith("Earlier messages of the user"),
        );
        keptTokens.push(Math.ceil((block?.content.length ?? 0) / 4));
        keptListed.push(result.keptMessages.length);
      }
    }
    messages.push({
      id: `a${turn}`,
      role: "assistant",
      content: "a".repeat(replyChars),
      status: "complete",
    });
  }
  const later = first === null ? 0 : turns - first - 1;
  const block = keptTokens.length
    ? `; block after a fold: ${Math.min(...keptTokens)} to ${Math.max(...keptTokens)} tokens, ${Math.min(...keptListed)} to ${Math.max(...keptListed)} messages`
    : "";
  console.log(
    `${name}: first compaction at turn ${first}; ${first === null ? 0 : compactingTurns - 1} of ${later} later turns compacted; ${calls} compactor calls${block}`,
  );
}
