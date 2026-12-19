import * as React from "react";
import { useLoadedChat, type Message, type Metrics } from "./chatStore";
import { instructionsChoices } from "./Instructions";
import { effortLabel } from "./EffortSelect";
import { providerLabel } from "./ModelSelect";

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
function contextSize(metrics: Metrics) {
  const reported = metrics.inputTokens != null;
  const size = (reported ? metrics.inputTokens : metrics.estimatedTokens) ?? 0;
  const share = metrics.contextWindow
    ? ` (${Math.round((size / metrics.contextWindow) * 100)}% of ${metrics.contextWindow.toLocaleString()})`
    : "";
  return `${size.toLocaleString()} tokens ${reported ? "reported" : "estimated"}${share}`;
}
function contextSources(metrics: Metrics) {
  const parts = ["recent turns"];
  if (metrics.sources?.summary) parts.push("summary");
  if (metrics.sources?.retrieved)
    parts.push(
      `retrieved turns${metrics.retrievalBackend ? ` (${metrics.retrievalBackend})` : ""}`,
    );
  if (metrics.sources?.role) parts.push("its agents");
  return parts.join(", ");
}

/** A choice by its menu name and tag ("Claude Code (claude-code@1)"), or the tag alone for one the menu doesn't list. */
function choiceName(tag: string) {
  const listed = instructionsChoices.find((choice) => choice.tag === tag);
  return listed ? `${listed.label} (${tag})` : tag;
}

/**
 * The reply's Instructions: the choice and scope it was sent under, the files sent and those skipped, or why nothing of its own was
 * sent. Replies from before the Instructions slot record none of it and show nothing here.
 */
/** Why a reply's choice sent nothing of its own, as the engine records it, in words. */
const fallbacks: Record<string, string> = {
  "local scope": "your ~/.agents/AGENTS.md isn't read under Local",
  "no shared guide, or a blank one": "no ~/.agents/AGENTS.md, or it's blank",
  "managed session": "a managed session is sent only its new messages",
};

function InstructionsSent({ metrics }: { metrics: Metrics }) {
  const sent = metrics.instructionsSources ?? [];
  const skipped = metrics.instructionsSkipped ?? [];
  // Shown when the choice sent or skipped a file, or says why it sent nothing of its own. An agent's reply (its guides don't depend on
  // the choice), a reply with no instruction files, and one from before the slot record none of that and show nothing.
  if (!metrics.instructions || (!sent.length && !skipped.length && !metrics.instructionsFallback))
    return null;
  const scope = metrics.instructionsScope === "local" ? "Local" : "Global";
  return (
    <div>
      <p className="break-words">
        Instructions: {choiceName(metrics.instructions)} · {scope}
        {metrics.instructionsFallback &&
          ` · ${fallbacks[metrics.instructionsFallback] ?? metrics.instructionsFallback}`}
      </p>
      {(sent.length > 0 || skipped.length > 0) && (
        <ul className="max-h-40 overflow-auto break-all">
          {sent.map((source) => (
            <li key={source}>sent · {source}</li>
          ))}
          {skipped.map(({ source, reason }) => (
            <li key={`skipped ${source}`}>
              skipped · {source} · {reason}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * What the route dialog says about one reply: the model and provider, why, and the numbers. The dialog holds only which reply it is
 * for; the reply is read here from the chat's copy, so the shell does not hold, or draw again for, a transcript.
 */
export function RouteDetails({ chatId, messageId }: { chatId: string; messageId: string }) {
  const loaded = useLoadedChat(chatId)?.messages.find((item) => item.id === messageId);
  // An agent is not one of the window's chats: its reply is read for the dialog.
  const [read, setRead] = React.useState<Message>();
  React.useEffect(() => {
    if (loaded) return;
    let live = true;
    window.jai
      .getChat(chatId)
      .then((chat) => live && setRead(chat.messages.find((item) => item.id === messageId)))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [chatId, messageId, Boolean(loaded)]);
  const message = loaded ?? (read?.id === messageId ? read : undefined);
  if (!message) return null;
  return <RouteDetailsView message={message} />;
}

/** The dialog's text for one reply, drawn by the dialog and by the design boards. */
export function RouteDetailsView({ message }: { message: Message }) {
  const limitedRound = message.outputLimit?.stopRound ?? message.outputLimit?.retryRound;
  const outputLimitStatus =
    message.outputLimit?.retryRound === undefined
      ? "Reply stopped"
      : message.status === "streaming"
        ? "Retrying"
        : message.status === "complete"
          ? "Completed after retry"
          : "Stopped after retry";
  return (
    <div>
      <p>Model: {message.route?.model}</p>
      <p>Provider: {providerLabel(message.route?.provider)}</p>
      {message.route?.wireModel && message.route.wireModel !== message.route.model && (
        <p>Variant: {message.route.wireModel}</p>
      )}
      <p>
        Reason:{" "}
        {message.routeReason?.replace(
          / Used [\s\S]*?, the account with the most quota left of \d+\.$/,
          "",
        )}
      </p>
      {message.route?.effort && <p>Effort: {effortLabel(message.route.effort)}</p>}
      {limitedRound !== undefined && (
        <p>
          Output limit reached · {outputLimitStatus} (request {limitedRound + 1})
        </p>
      )}
      {message.metrics && (
        <>
          {message.metrics.firstTextMs != null && (
            <p>First text: {seconds(message.metrics.firstTextMs)}</p>
          )}
          {message.metrics.totalMs != null && <p>Total: {seconds(message.metrics.totalMs)}</p>}
          {/* Context, sources and compaction are final only once the reply has finished; a failed or running one shows none. */}
          {message.metrics.totalMs != null && (
            <>
              <p>Context: {contextSize(message.metrics)}</p>
              <p>Sent with: {contextSources(message.metrics)}</p>
            </>
          )}
          {message.metrics.memory && <p>Memory: {message.metrics.memory}</p>}
          {message.metrics.skills && <p>Skills: {message.metrics.skills}</p>}
          <InstructionsSent metrics={message.metrics} />
          {((message.metrics.knowledge?.length ?? 0) > 0 ||
            Object.keys(message.metrics.knowledgeOmitted ?? {}).length > 0) && (
            <div>
              <p>
                Workspace knowledge
                {message.metrics.knowledgeMs != null && ` · ${message.metrics.knowledgeMs} ms`}
              </p>
              <ul className="max-h-40 overflow-auto break-all">
                {(message.metrics.knowledge ?? []).map((item, index) => (
                  <li key={index}>
                    {item.kind}
                    {item.scope && ` · ${item.scope}`}
                    {item.status && ` · ${item.status}`} · {item.source}
                    {item.hash && <span title={item.hash}> · {item.hash.slice(0, 12)}</span>}
                    {item.reason && ` · ${item.reason}`}
                  </li>
                ))}
                {Object.entries(message.metrics.knowledgeOmitted ?? {}).map(([reason, count]) => (
                  <li key={reason}>
                    {reason} · {count}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {(message.metrics.lessons?.length ?? 0) > 0 && (
            <div>
              <p>Lessons</p>
              <ul className="max-h-40 overflow-auto break-all">
                {message.metrics.lessons!.map((lesson) => (
                  <li key={lesson.id}>
                    {lesson.name} · rev {lesson.rev} · helpful {lesson.helpful}, harmful{" "}
                    {lesson.harmful}
                    {lesson.explore && " · new, being tried"}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {message.metrics.totalMs != null && (
            <p>
              Compaction:{" "}
              {message.metrics.compactorCalls
                ? `ran before this reply (${message.metrics.compactorCalls} ${message.metrics.compactorCalls === 1 ? "call" : "calls"})`
                : "not needed"}
            </p>
          )}
        </>
      )}
    </div>
  );
}
