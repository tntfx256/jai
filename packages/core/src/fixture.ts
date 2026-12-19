import { createTransport } from "@jai/providers";
import { openRuntime } from "./runtime.ts";
import type { ProtectedKeyStore } from "./keychain.ts";

export function fixtureRuntime(profile: string) {
  const keys = new Map<string, string>();
  const keyStore: ProtectedKeyStore = {
    get: async (id) => keys.get(id) ?? null,
    set: async (id, value) => {
      keys.set(id, value);
    },
    delete: async (id) => {
      keys.delete(id);
    },
  };
  const transport = createTransport({
    providers: [
      {
        ids: ["fake"],
        label: "Scripted fixture",
        routes: async () => [
          {
            id: "fake:model",
            provider: "fake",
            model: "model",
            identity: "fake",
            contextWindow: 16_000_000,
          },
        ],
        run: async (request) => {
          const prompt = request.messages.findLast((message) => message.role === "user")?.content;
          const words = typeof prompt === "string" ? prompt : "";
          if (words.includes("Ask me a question") && request.tools) {
            await request.tools.call({
              id: "fixture-question",
              name: "ask_user",
              arguments: {
                question: "Continue the fixture?",
                options: ["Continue", "Stop"],
                recommended: 1,
              },
            });
            return "Waiting for your choice.";
          }
          if (words.includes("Hold fixture reply")) {
            request.onDelta?.("Waiting.");
            await new Promise<void>((resolve) => {
              if (request.signal?.aborted) resolve();
              else request.signal?.addEventListener("abort", () => resolve(), { once: true });
            });
            return "Waiting.";
          }
          const pieces = words.startsWith("Fixture seed")
            ? ["Seed recorded."]
            : words.includes("Slow reply")
              ? Array.from({ length: 100 }, () => "Working… ")
              : ["Hello ", "from ", "JAI Core."];
          for (const piece of pieces) {
            if (request.signal?.aborted) throw request.signal.reason;
            request.onDelta?.(piece);
            if (!words.startsWith("Fixture seed"))
              await new Promise((resolve) => setTimeout(resolve, 50));
          }
          return pieces.join("");
        },
      },
    ],
  });
  return openRuntime({ profile, keyStore }, transport);
}
