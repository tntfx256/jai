/**
 * The three context choices as the core sees them (`@jai/plugin-api/context`). `jai@1` is JAI's own; `claude-code@1` and `codex@1` copy
 * Claude Code and Codex (context-systems.ts). Chosen by `<id>@<version>` in Settings > Plugins (the `context` setting, read when a turn
 * starts) or for one launch by `--jai-context`, like the logger, the router and the memory.
 */
import type { ContextSlot } from "@jai/plugin-api/context";
import { ContextManager } from "./context.ts";
import { arrival, CLAUDE_RESULT_CHARS, replyBudget, resultChars } from "./context-systems.ts";
import type { ContextKind } from "./context-systems.ts";

export type ContextSystem = ContextSlot<ContextManager>;

/** JAI's record of a reply takes at most this share of the window it ran in: the newest calls that fit. */
const RECORD_SHARE = 0.15;

function slot(
  kind: ContextKind,
  info: Pick<ContextSystem, "id" | "version" | "label" | "hint">,
): ContextSystem {
  const own = kind === "jai";
  const chars = resultChars(kind);
  const shapeResult: ContextSystem["shapeResult"] = (text, spillPath) => {
    if (own) return text;
    // Claude Code alone names the file, and only for a result over its limit: in the tool loop, asking for the path is what writes it.
    const needsFile = kind === "claude-code" && text.length > CLAUDE_RESULT_CHARS;
    return arrival(kind, text, needsFile ? spillPath() : undefined);
  };
  return Object.freeze({
    ...info,
    resultChars: chars,
    budget: (route) => {
      const limits = replyBudget(kind, route);
      return limits ? { ...limits, maskInTurn: false, resultChars: chars, shapeResult } : null;
    },
    shapeResult,
    records: { share: own ? RECORD_SHARE : Infinity, keepLabels: !own },
    retriesRefused: !own,
    createManager: () => new ContextManager({ kind }),
  });
}

export const contextSystems: Readonly<
  Record<"jai@1" | "claude-code@1" | "codex@1", ContextSystem>
> = Object.freeze({
  "jai@1": slot("jai", {
    id: "jai",
    version: 1,
    label: "JAI",
    hint: "Compacts at 65% of the model’s window into a five-part summary, keeps recent turns whole and recalls related earlier ones.",
  }),
  "claude-code@1": slot("claude-code", {
    id: "claude-code",
    version: 1,
    label: "Claude Code",
    hint: "As Claude Code does: compacts about 33,000 tokens before the window’s end, and at 367,000 at most (167,000 of 200,000), into a nine-part summary, and keeps every tool result until then.",
  }),
  "codex@1": slot("codex", {
    id: "codex",
    version: 1,
    label: "Codex",
    hint: "As Codex does with providers other than OpenAI: compacts at 90% of the window into a handoff summary and keeps your recent messages word for word (up to 20,000 tokens, a tenth of the window at most). With a ChatGPT sign-in, Codex compacts on OpenAI’s server instead.",
  }),
});
export type ContextTag = keyof typeof contextSystems;
/** The engine's default, and the app's. */
export const APP_CONTEXT: ContextTag = "jai@1";
export const contextTag = (s: ContextSystem) => `${s.id}@${s.version}`;
export const isContextTag = (value: unknown): value is ContextTag =>
  typeof value === "string" && Object.hasOwn(contextSystems, value);
