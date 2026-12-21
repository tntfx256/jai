import { definePlugin, type RuntimeValue } from "../../../packages/plugin-api/src/runtime.ts";
import { contextSystems } from "../../../packages/plugins/context/src/slots.ts";
import { ModelCompactor } from "../../../packages/plugins/context/src/context.ts";
import {
  contextChoice,
  contextBudgetRequest,
  contextBudgetResponse,
  contextDescription,
  contextShapeRequest,
  contextPrepareRequest,
  contextPrepareResult,
  contextDrop,
  compactionResponse,
  record,
  texts,
  toWire,
  type ContextWireTag,
  type WireRecord,
} from "../../../packages/plugin-api/src/context-wire.ts";
import type { ChatMessage } from "../../../packages/plugin-api/src/contracts.ts";
import type { CompactionToolCall } from "../../../packages/plugin-api/src/context.ts";
import type { ContextManager } from "../../../packages/plugins/context/src/context.ts";
const managers = new Map<ContextWireTag, ContextManager>();
function manager(tag: ContextWireTag) {
  let current = managers.get(tag);
  if (!current) {
    current = contextSystems[tag].createManager();
    managers.set(tag, current);
  }
  return current;
}
const choice = (input: RuntimeValue) => contextSystems[(input as WireRecord).tag as ContextWireTag];
const batches = (values: string[]) =>
  Array.from({ length: Math.ceil(values.length / 128) }, (_, i) =>
    values.slice(i * 128, (i + 1) * 128),
  );
export const activate = definePlugin({
  version: 1,
  hostMethods: [
    "context.modelCall",
    "context.retrieve",
    "context.loadToolCalls",
    "context.loadAttachmentText",
  ],
  methods: {
    "context.describe": {
      args: contextChoice,
      result: contextDescription,
      run(input) {
        const slot = choice(input);
        return toWire({
          id: slot.id,
          version: slot.version,
          label: slot.label,
          hint: slot.hint,
          resultChars: slot.resultChars,
          records: {
            share: slot.records.share === Infinity ? null : slot.records.share,
            keepLabels: slot.records.keepLabels,
          },
          retriesRefused: slot.retriesRefused,
        });
      },
    },
    "context.budget": {
      args: contextBudgetRequest,
      result: contextBudgetResponse,
      async run(input) {
        const result = await choice(input).budget((input as WireRecord).route as {});
        if (!result) return null;
        return toWire({
          soft: result.soft,
          hard: result.hard === Infinity ? null : result.hard,
          maskInTurn: result.maskInTurn,
          resultChars: result.resultChars,
        });
      },
    },
    "context.shape": {
      args: contextShapeRequest,
      result: texts,
      run(input) {
        const slot = choice(input);
        return ((input as WireRecord).items as WireRecord[]).map((item) =>
          slot.shapeResult(String(item.text), () =>
            typeof item.spillPath === "string" ? item.spillPath : undefined,
          ),
        );
      },
    },
    "context.prepare": {
      args: contextPrepareRequest,
      result: contextPrepareResult,
      async run(input, { host, signal }) {
        const { tag, services, request } = input as {
          tag: ContextWireTag;
          services: Record<string, boolean>;
          request: WireRecord;
        };
        // Context's synchronous sizing algorithm can reuse the same pre-parsed facts throughout a fold.
        // Fetch bounded metadata batches only for JAI's folded-artifact digest when tool history is enabled.
        const toolCalls: CompactionToolCall[] = [];
        if (tag === "jai@1" && services.loadToolCalls) {
          const messageIds = [
            ...new Set(
              (request.messages as WireRecord[])
                .filter(
                  (m) =>
                    m.status === "complete" &&
                    (m.role === "user" || m.role === "assistant") &&
                    typeof m.id === "string",
                )
                .map((m) => String(m.id)),
            ),
          ];
          for (const batch of batches(messageIds)) {
            signal.throwIfAborted();
            const loaded = await host.call("context.loadToolCalls", batch);
            if (!Array.isArray(loaded)) throw new Error("Invalid tool metadata");
            toolCalls.push(...(loaded as unknown as CompactionToolCall[]));
          }
        }
        const compactor = services.modelCall
          ? new ModelCompactor({
              run: async ({ messages }) => {
                const prompt = messages.map(({ role, content, instructions }: ChatMessage) => ({
                  role,
                  content,
                  ...(instructions === undefined ? {} : { instructions }),
                }));
                const value = await host.call(
                  "context.modelCall",
                  toWire({ messages: prompt, purpose: "compaction" }),
                );
                if (!compactionResponse(value) || !record(value))
                  throw new Error("Invalid compaction response");
                if (value.status === "failed") {
                  if (value.code === "CANCELLED")
                    throw new DOMException("Context preparation cancelled", "AbortError");
                  throw Object.assign(new Error("Host compaction unavailable"), {
                    code: value.code,
                  });
                }
                return String(value.text);
              },
            })
          : undefined;
        const retriever = services.retrieve
          ? {
              retrieve: async (input: unknown) => {
                const result = await host.call("context.retrieve", toWire(input));
                if (!record(result)) throw new Error("Invalid retrieval result");
                return result;
              },
            }
          : undefined;
        const loadAttachmentText = async (requested: readonly string[]) => {
          const loaded = new Map<string, string>();
          for (const batch of batches([...new Set(requested)])) {
            const result = await host.call("context.loadAttachmentText", batch);
            if (!record(result)) throw new Error("Invalid attachment response");
            for (const [key, value] of Object.entries(result))
              if (typeof value === "string") loaded.set(key, value);
          }
          return loaded;
        };
        const params = {
          ...request,
          signal,
          compactor,
          retriever,
          toolCalls,
          loadAttachmentText,
        } as unknown as Parameters<ContextManager["prepare"]>[0];
        return toWire(await manager(tag).prepare(params));
      },
    },
    "context.dropChat": {
      args: contextDrop,
      result: (v) => v === null,
      run(input) {
        const { tag, chatId } = input as { tag: ContextWireTag; chatId: string };
        managers.get(tag)?.forgetChat(chatId);
        return null;
      },
    },
  },
});
