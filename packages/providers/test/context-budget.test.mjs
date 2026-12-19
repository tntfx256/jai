import test from "node:test";
import assert from "node:assert/strict";
import { createTransport } from "../src/index.ts";

// A context choice's reply budget (@jai/plugin-api/context) reaches the provider's run, where runRounds holds the reply to it.
test("the transport passes a context choice's reply budget to the provider, and none under JAI's own", async () => {
  const seen = [];
  const route = { id: "fixture:m", provider: "fixture", model: "m", contextWindow: 200_000 };
  const transport = createTransport({
    providers: [
      {
        ids: ["fixture"],
        routes: async () => [route],
        run: async (request) => {
          seen.push(request.contextBudget);
          return "ok";
        },
      },
    ],
  });
  const messages = [{ role: "user", content: "hi" }];
  const budget = { soft: 180_000, hard: 190_000, maskInTurn: false, shapeResult: (text) => text };
  await transport.run({ route, messages, contextBudget: budget });
  await transport.run({ route, messages });
  assert.deepEqual(seen, [budget, undefined]);
});
