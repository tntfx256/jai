/**
 * Codex's compaction texts, copied byte for byte from openai/codex at a7bb0088b71ee078364f8c5a94bfb3596878019d:
 * codex-rs/prompts/templates/compact/prompt.md and codex-rs/prompts/templates/compact/summary_prefix.md.
 * Copyright 2025 OpenAI, licensed under the Apache License, Version 2.0 (third_party/codex/LICENSE and NOTICE). Unchanged.
 * The context-systems test checks they equal the files in third_party/codex/.
 */
export const CODEX_COMPACT_PROMPT =
  "You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.\n\nInclude:\n- Current progress and key decisions made\n- Important context, constraints, or user preferences\n- What remains to be done (clear next steps)\n- Any critical data, examples, or references needed to continue\n\nBe concise, structured, and focused on helping the next LLM seamlessly continue the work.\n";
export const CODEX_SUMMARY_PREFIX =
  "Another language model started to solve this problem and produced a summary of its thinking process. You also have access to the state of the tools that were used by that language model. Use this to build on the work that has already been done and avoid duplicating work. Here is the summary produced by the other language model, use the information in this summary to assist with your own analysis:";
