/**
 * The order a request is put together in, and the labels on text that may not be trusted. They are the core's, so every context
 * manager and every provider adapter uses the same ones (docs/harness-architecture.md, "Prompt assembly and trust labels").
 *
 * The order sets what a provider's prompt cache can reuse: what stays the same from turn to turn leads, what changes with the turn
 * comes last. Text that is trusted (`instructions`) may sit only in a section that says so; `assembleRequest` refuses it anywhere else.
 */

import type { ChatMessage } from "./contracts.ts";
import { exchangeText, TOOL_DATA_SENTENCE } from "./exchange.ts";

/** Trusted closing instruction emitted after a non-empty volatile tail so recency weight returns to the user's turn. */
export const TAIL_CLOSING_LINE =
  "The blocks above are context for the user's message before them; answer that message.";

/**
 * The sections of a request, in the order they are sent. `trusted` says the section may carry `instructions`. `written` marks the two
 * the core writes itself, from a flag of the request: the sentence about tool results (only where a chat keeps them) and the closing line
 * (only after a tail). The conversation holds user and assistant messages and the system notes the context manager puts among them.
 */
export const REQUEST_ORDER = [
  { name: "own", trusted: true },
  { name: "operating", trusted: true },
  { name: "roleInstructions", trusted: true },
  { name: "systemGuides", trusted: true },
  { name: "roleBlocks", trusted: false },
  { name: "folder", trusted: false },
  { name: "skills", trusted: false },
  { name: "memoryCatalogue", trusted: false },
  { name: "userGuides", trusted: true },
  { name: "toolData", trusted: true, written: true },
  { name: "rules", trusted: true },
  { name: "summary", trusted: false },
  { name: "kept", trusted: false },
  { name: "artifacts", trusted: false },
  { name: "carried", trusted: false },
  { name: "conversation", trusted: false },
  { name: "tail", trusted: false },
  { name: "closing", trusted: true, written: true },
] as const;

export type RequestSection = (typeof REQUEST_ORDER)[number]["name"];

/** What a context manager gives: the messages of each section it fills, and whether the chat keeps tool results between turns. */
export type RequestParts = {
  [name in Exclude<RequestSection, "toolData" | "closing">]?: readonly ChatMessage[];
} & { keepsResults?: boolean };

const trustedLine = (content: string): ChatMessage => ({
  role: "system",
  content,
  instructions: true,
});

/** The request as one list: the sections in order, the sentence about tool results where results are kept, the closing line after a tail. */
export function assembleRequest(parts: RequestParts): ChatMessage[] {
  const request: ChatMessage[] = [];
  for (const section of REQUEST_ORDER) {
    if (section.name === "toolData") {
      if (parts.keepsResults) request.push(trustedLine(TOOL_DATA_SENTENCE));
    } else if (section.name === "closing") {
      if (parts.tail?.length) request.push(trustedLine(TAIL_CLOSING_LINE));
    } else {
      const messages = parts[section.name] ?? [];
      if (!section.trusted && messages.some((message) => message.instructions))
        throw new Error(`The "${section.name}" part of a request may not carry instructions.`);
      request.push(...messages);
    }
  }
  return request;
}

/** The label an adapter puts on text that is not the user's and not trusted. */
export const UNTRUSTED_CONTEXT_LABEL = "Untrusted conversation context:";

export const labelled = (text: string) => `${UNTRUSTED_CONTEXT_LABEL}\n${text}`;

/** What an earlier reply's tool calls returned, for a request that cannot carry calls as such. */
export const untrustedExchange = (message: Pick<ChatMessage, "exchange">) =>
  labelled(exchangeText(message));

/**
 * How a provider treats one message:
 * - `userFile`: trusted, and sent as a message in the user's role, unlabelled (an Instructions choice's files, as Codex sends them);
 * - `instruction`: trusted, sent through the provider's instruction channel;
 * - `untrusted`: a system message that is not trusted, sent labelled;
 * - `conversation`: a user or assistant message.
 * `test` is how the provider reads `instructions`: "strict" only for `true`, "truthy" for any value that is not empty. The two
 * differ for a value that is truthy and not `true`, and no provider's choice has changed.
 */
export function trustOf(
  message: Pick<ChatMessage, "role" | "instructions" | "userInstructions">,
  systemChannel: boolean | undefined,
  test: "strict" | "truthy",
): "userFile" | "instruction" | "untrusted" | "conversation" {
  if (message.role !== "system") return "conversation";
  const trusted = Boolean(
    systemChannel && (test === "strict" ? message.instructions === true : message.instructions),
  );
  if (!trusted) return "untrusted";
  return message.userInstructions ? "userFile" : "instruction";
}
