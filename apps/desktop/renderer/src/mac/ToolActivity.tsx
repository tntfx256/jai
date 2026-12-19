import { useEffect, useState } from "react";
import type { ToolActivityEntry, ToolDetail } from "@jai/plugin-api/contracts";
import { LoaderCircle, Wrench } from "lucide-react";
import { toolInfo, type ToolInfo } from "@jai/working-sign/tool-info";
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@jai/ui/components/ui/trace";

const labels: Record<ToolActivityEntry["status"], string> = {
  running: "Running",
  complete: "Completed",
  error: "Failed",
  interrupted: "Interrupted",
};

export { toolInfo, type ToolInfo };
const tool = (entry: ToolActivityEntry) => toolInfo(entry.name);

function duration(entry: ToolActivityEntry) {
  if (entry.status === "running" || !entry.finishedAt) return null;
  const ms = Date.parse(entry.finishedAt) - Date.parse(entry.startedAt);
  if (!Number.isFinite(ms) || ms < 0) return null;
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

function status(entry: ToolActivityEntry) {
  if (entry.status === "complete" && entry.name === "agent_start") return "Started";
  if (entry.status === "complete" && entry.name === "agent_message") return "Sent";
  return labels[entry.status];
}

/** A call's input as the person would read it: the command for a shell call, otherwise the arguments laid out. */
export function readableInput(encoded: string): string {
  try {
    const value = JSON.parse(encoded);
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const keys = Object.keys(value);
      if (keys.length === 1 && typeof value[keys[0]] === "string") return value[keys[0]];
      if (
        typeof value.command === "string" &&
        keys.every((key) => key === "command" || value[key] == null)
      )
        return value.command;
    }
    return JSON.stringify(value, null, 2);
  } catch {
    return encoded;
  }
}

const block =
  "max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted/50 p-2 font-mono text-xs text-foreground";

/** Loads a call's input and result when it is opened, and again when its status changes. */
function CallDetail({ chatId, entry }: { chatId?: string; entry: ToolActivityEntry }) {
  const [detail, setDetail] = useState<ToolDetail | null | undefined>();
  useEffect(() => {
    if (!chatId) return;
    let live = true;
    window.jai.toolDetail(chatId, entry.id).then(
      (next) => {
        if (live) setDetail(next);
      },
      () => {
        if (live) setDetail(null);
      },
    );
    return () => {
      live = false;
    };
  }, [chatId, entry.id, entry.status]);
  if (detail === undefined) return <p className="text-xs">Loading…</p>;
  if (detail === null) return <p className="text-xs">No details were kept for this call.</p>;
  return (
    <div className="space-y-2">
      <div>
        <p className="mb-1 text-xs font-medium">Input</p>
        <pre className={block}>{readableInput(detail.input)}</pre>
      </div>
      <div>
        <p className="mb-1 text-xs font-medium">{tool(entry).resultTitle ?? "Result"}</p>
        {detail.result === null ? (
          <p className="text-xs">
            {entry.status === "running" ? "Still running…" : "No result was recorded."}
          </p>
        ) : (
          <pre className={block}>{detail.result || "(empty)"}</pre>
        )}
      </div>
      {detail.truncated && <p className="text-xs">Shortened for display.</p>}
    </div>
  );
}

/** One call. A failed one keeps the line's grey and says Failed, in the warning colour, where the others say their time; red is
 * kept for a reply that failed (docs/design/working-sign.md). */
function CallRow({ chatId, entry }: { chatId?: string; entry: ToolActivityEntry }) {
  const { Icon, label, timed } = tool(entry);
  const [open, setOpen] = useState(false);
  const elapsed = timed ? duration(entry) : null;
  return (
    <TraceCollapsible open={open} onOpenChange={setOpen}>
      <TraceCollapsibleTrigger className="w-full" aria-label={`${label}, ${status(entry)}`}>
        <TraceLine
          className="w-full max-w-none"
          status={entry.status === "running" ? "running" : undefined}
        >
          <TraceIcon>
            <Icon />
          </TraceIcon>
          <TraceTitle className="flex-1">{label}</TraceTitle>
          {entry.status === "running" && (
            <TraceIcon>
              <LoaderCircle className="animate-spin" />
            </TraceIcon>
          )}
          {entry.status === "error" ? (
            <span className="ws-tool-failed">Failed</span>
          ) : (
            elapsed && <TraceDescription>{elapsed}</TraceDescription>
          )}
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent>
        {open && <CallDetail chatId={chatId} entry={entry} />}
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

export function ToolActivity({
  entries,
  chatId,
  preview,
}: {
  entries: ToolActivityEntry[];
  chatId?: string;
  /** Design preview only: draws the group opened. */ preview?: "open";
}) {
  if (!entries.length) return null;
  const counts = new Map<string, { label: string; actions: boolean; count: number }>();
  for (const entry of entries) {
    const { category, actions } = tool(entry);
    const key = category === null ? `unknown:${entry.name}` : `known:${category}`;
    const previous = counts.get(key);
    if (previous) previous.count++;
    else
      counts.set(key, {
        label: category ?? entry.name,
        actions: actions === true,
        count: 1,
      });
  }
  const first = tool(entries[0]);
  const single = entries.length === 1;
  const HeaderIcon = single ? first.Icon : Wrench;
  const title = single
    ? first.label
    : [...counts.values()]
        .map(
          ({ label, actions, count }) =>
            `${count} ${label}${actions ? ` ${count === 1 ? "action" : "actions"}` : ""}`,
        )
        .join(", ");
  const failed = entries.filter((entry) => entry.status === "error").length;
  const running = entries.filter((entry) => entry.status === "running").length;
  const interrupted = entries.filter((entry) => entry.status === "interrupted").length;
  const summary = single
    ? status(entries[0])
    : [
        failed && `${failed} failed`,
        running && `${running} running`,
        interrupted && `${interrupted} interrupted`,
      ]
        .filter(Boolean)
        .join(", ") || "Completed";

  if (single)
    return (
      <Trace aria-label="Tool activity">
        <CallRow chatId={chatId} entry={entries[0]} />
      </Trace>
    );

  return (
    <Trace aria-label="Tool activity">
      <TraceCollapsible defaultOpen={preview === "open"}>
        <TraceCollapsibleTrigger aria-label={`${title}, ${summary}`}>
          <TraceLine status={running ? "running" : undefined}>
            <TraceIcon>
              <HeaderIcon />
            </TraceIcon>
            <TraceTitle className="overflow-visible break-words text-clip whitespace-normal">
              {title}
            </TraceTitle>
            {failed > 0 && <span className="ws-tool-failed">{failed} failed</span>}
            {running > 0 && (
              <TraceIcon>
                <LoaderCircle className="animate-spin" />
              </TraceIcon>
            )}
          </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent className="space-y-2">
          {entries.map((entry) => (
            <CallRow key={entry.id} chatId={chatId} entry={entry} />
          ))}
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  );
}
