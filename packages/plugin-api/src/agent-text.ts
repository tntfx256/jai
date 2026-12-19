/**
 * The words the engine writes for agents and about them: the role text of an agent, the label of a message that arrived as an
 * event, how an agent states its outcome and how that outcome reads in a starter's list.
 */
export const duration = (ms) => {
  const [n, unit] =
    ms >= 60_000
      ? [Math.round(ms / 60_000), "minute"]
      : [Math.max(1, Math.round(ms / 1000)), "second"];
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
};
/** What an agent reports for its turn. Only the last non-empty line counts, so a log line inside the evidence cannot decide it. */
export function parseOutcome(reply) {
  const lines = String(reply ?? "").split(/\r?\n|\r/);
  while (lines.length && !lines.at(-1)!.trim()) lines.pop();
  // Markdown decoration (bullets, headings, bold, backticks) and a trailing mark such as an emoji do not change what the line says.
  const match =
    /^[\s>*_#`\-\u2022]*Outcome\s*:[\s*_`]*(completed|blocked|failed)[^\p{L}\p{N}]*$/iu.exec(
      lines.at(-1) ?? "",
    );
  if (!match) return { outcome: null, evidence: "" };
  lines.pop();
  // Evidence starts at the first Evidence line, so a later line of that name belongs to the evidence.
  const at = lines.findIndex((line) => /^[\s>*_#`\-\u2022]*Evidence\s*:/i.test(line));
  const evidence =
    at < 0
      ? ""
      : [lines[at].replace(/^[\s>*_#`\-\u2022]*Evidence\s*:[\s*_`]*/i, ""), ...lines.slice(at + 1)]
          .join("\n")
          .trim();
  return { outcome: match[1].toLowerCase(), evidence };
}
export const OUTCOME_ROSTER = {
  completed: "completed",
  blocked: "blocked",
  failed: "failed",
  unreported: "unverified",
  stopped: "stopped",
  timed_out: "timed out",
  interrupted: "interrupted",
};
/** The state words a starter reads in its list of agents: running, or what the agent last reported. */
export const agentState = ({ workState, outcome }) =>
  workState === "working"
    ? "running"
    : workState === "failed"
      ? (OUTCOME_ROSTER[outcome] ?? "failed")
      : outcome && OUTCOME_ROSTER[outcome]
        ? `idle, ${OUTCOME_ROSTER[outcome]}`
        : "idle";

/** How an agent ends its final reply, so the one that started it learns the outcome and the evidence, not only that the turn ended. */
export const OUTCOME_RULE =
  'End the final reply of every turn with a line "Evidence:" followed by the evidence that meets the acceptance check (a diff, a commit, test output), then, as the very last line, exactly one of: Outcome: completed, Outcome: blocked, Outcome: failed. ' +
  "Use completed only when your evidence meets the check; if you could not verify the change, use blocked and say what is missing. A reply without that last line is reported as unverified.";

/** Role text for a chat that is an agent, the brief and context included. */
export const agentBlocks = (chat, route) => {
  const blocks: string[] = [];
  // What the agent is and where the text below comes from, and no word on how to behave (docs/minimal-prompt-plan.md).
  blocks.push(
    "You are an agent: a separate model working on one goal for the chat or agent that started you. You see only the brief and context below, not the conversation that started you. " +
      // A fact of the request, so that no call is made up.
      (route?.supportsTools === false ? "You have no tools on this model. " : "") +
      'Your final reply of each turn is delivered to the one that started you. A message labelled "from your parent" is further instructions from the one that started you.',
  );
  blocks.push(`Brief:\n${chat.brief ?? ""}`);
  if (chat.acceptance) blocks.push(`Acceptance check:\n${chat.acceptance}`);
  if (chat.briefContext) blocks.push(`Context supplied with the brief:\n${chat.briefContext}`);
  blocks.push(OUTCOME_RULE);
  return blocks;
};

export const eventLabel = (sender, payload) => {
  const title = String(payload?.title || "Untitled").slice(0, 80);
  const agentId = payload?.agentId;
  const named = `"${title}"${agentId ? ` (id ${agentId})` : ""}`;
  if (sender === "agent") {
    if (payload?.eventKind === "agent_message")
      return `Message from agent ${named} (not from the user):`;
    const asked = Array.isArray(payload?.userSaid) && payload.userSaid.length;
    const wrote = asked
      ? `The user wrote to this agent directly:\n${payload.userSaid.map((said) => `> ${String(said).replaceAll("\n", "\n> ")}`).join("\n")}\n`
      : "";
    if (asked && payload?.answered)
      return `${wrote}Agent ${named} answered them (this report is not from the user). Its reply:`;
    const evidence = payload?.evidence
      ? `\nEvidence it gave:\n${String(payload.evidence).slice(0, 1500)}\nIts full reply:`
      : "";
    const stated = () => {
      switch (payload?.status) {
        case "completed":
          return `Agent ${named} reports it completed its brief (not from the user).${evidence || " Its reply:"}`;
        case "blocked":
          return `Agent ${named} reports it is blocked and did not finish (not from the user).${evidence || " Its reply:"}`;
        case "unreported":
          return `Agent ${named} ended its turn without stating an outcome (not from the user). Treat its work as unverified. Its reply:`;
        case "failed":
          return payload?.reported
            ? `Agent ${named} reports it failed (not from the user).${evidence || " Its reply:"}`
            : `Agent ${named} failed (not from the user). Reason:`;
        case "timed_out":
          return `Agent ${named} timed out after ${payload.limit || "30 minutes"} (not from the user).`;
        case "stopped":
          return `Agent ${named} was stopped by the user (not a message from the user). Do not restart it or redo its work unless the user asks.`;
        case "interrupted":
          return `Agent ${named} was interrupted by a restart before it finished (not from the user).`;
        default:
          return `Reply from agent ${named} (not from the user):`;
      }
    };
    return wrote + stated();
  }
  if (sender === "parent")
    return `Message from your parent${payload?.title ? ` "${title}"` : ""} (not from the user):`;
  if (sender === "engine" && payload?.eventKind === "job_ended")
    return "Background job ended (not from the user):";
  if (sender === "engine" && payload?.eventKind === "continue")
    return payload?.resume
      ? payload?.kind === "failure"
        ? "Trying again after an error (not from the user):"
        : "Resuming after the usage limit (not from the user):"
      : "Continuing unfinished work (not from the user):";
  return sender === "engine"
    ? "Note from JAI (not from the user):"
    : `Message from ${sender} (not from the user):`;
};
