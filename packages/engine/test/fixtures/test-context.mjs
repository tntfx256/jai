// A small Context slot used by Core tests that do not need production compaction, retrieval or memory policy.
// It passes the request's visible text through in memory, with no plugin dependencies or side effects.
export const TestContextSlot = Object.freeze({
  id: "test-context",
  version: 1,
  label: "Test Context",
  hint: "Pass through the transcript for a deterministic test.",
  records: { share: Infinity, keepLabels: true },
  retriesRefused: false,
  budget: async () => null,
  shapeResult: (text) => text,
  createManager() {
    throw new Error("TestContextSlot uses its async prepare method");
  },
  async prepare(_chatId, request) {
    const placed = (request.placed ?? []).map((item) => ({
      role: "system",
      content: item.text,
      instructions: true,
    }));
    const messages = request.messages.map(({ role, content }) => ({ role, content }));
    return {
      messages: [...placed, ...messages],
      summary: null,
      compactedThrough: null,
      estimatedTokens: 20,
      contextWindow: request.route?.contextWindow ?? 128_000,
    };
  },
});
