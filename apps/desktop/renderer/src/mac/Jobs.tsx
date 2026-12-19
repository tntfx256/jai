import { Archive, ChevronLeft, ChevronRight, CircleAlert, Square } from "lucide-react";
import { Button } from "@jai/ui/components/ui/button";
import { useEffect, useLayoutEffect, useRef, useState, type Ref } from "react";
import { AgentStateIcon, duration } from "./AgentCard";
import { useStopFocus } from "./useStopFocus";
import { escapeBack } from "./escapeBack";

/**
 * A background job: a shell command a chat's model started, which runs after the call returns (docs/design/jobs.md). Shown above the
 * agents in the Agents pane, as a card in the message that started it, and in a view of its own with its output.
 */
export type JobData = {
  id: string;
  command: string;
  state: "running" | "done" | "failed" | "stopped";
  seconds: number;
  exitCode?: number;
  /** The title of the agent that started it; none when the chat's own reply did. */
  by?: string;
  output?: string;
  /** Output older than what is kept was dropped. */
  truncated?: boolean;
  /** Stop was pressed and the process has not ended yet. */
  stopping?: boolean;
  /** The user took it out of the list: its card in the message stays, and is not a button. */
  archived?: boolean;
};

/** A job is told apart by the same shapes as an agent: an icon with a name, and no status word. */
const JobStateIcon = ({ state, size }: { state: JobData["state"]; size?: number }) => (
  <AgentStateIcon state={state === "running" ? "working" : state} size={size} />
);

/** The last line it printed. A run of progress dots would fill the line and cut off the number after it. */
const lastLine = (output = "") =>
  output
    .trimEnd()
    .split("\n")
    .at(-1)
    ?.replace(/\.{4,}/g, "…")
    .trim() ?? "";

/** How long it has run, its exit code when that is not zero, and the last line it printed. */
const facts = (job: JobData) =>
  [
    duration(job.seconds),
    job.state === "failed" && job.exitCode !== undefined ? `exit ${job.exitCode}` : "",
    lastLine(job.output) || (job.state === "running" ? "no output yet" : "no output"),
  ]
    .filter(Boolean)
    .join(" · ");

/**
 * A card has one line for the command, so the `cd` many start with is left off there; the job's view shows the whole command. Only a
 * plain folder is left off: one that runs, redirects or escapes anything stays, so a card never hides what a command does.
 */
export const shortCommand = (command: string) =>
  command.replace(
    /^\s*cd\s+(?:"(?:[^"`\\$]|\$(?!\())*"|'[^']*'|[^\s;&|<>()`\\'"]+)\s*(?:&&|;|\n)\s*/,
    "",
  ) || command;

type Look = "hover" | "focus";

function JobAction({
  job,
  onStop,
  onArchive,
  look,
  buttonRef,
  compact,
}: {
  job: JobData;
  onStop?: (id: string) => void;
  onArchive?: (id: string) => void;
  look?: Look;
  buttonRef?: Ref<HTMLButtonElement>;
  compact?: boolean;
}) {
  const running = job.state === "running";
  const name = running ? "Stop job" : "Archive job";
  return (
    <Button
      // Stop and Archive are two buttons: a second press of Stop must not archive what just ended.
      key={running ? "stop" : "archive"}
      ref={running ? buttonRef : undefined}
      type="button"
      variant="ghost"
      size={compact ? "icon-xs" : "icon-sm"}
      aria-label={`${name} ${job.command}`}
      title={job.stopping ? "Stopping…" : name}
      // Not `disabled`: that would throw the focus away while the job is still ending.
      aria-disabled={job.stopping || undefined}
      data-preview={look}
      className={compact ? "ws-work-action" : undefined}
      onClick={() => {
        if (!job.stopping) (running ? onStop : onArchive)?.(job.id);
      }}
    >
      {running ? (
        <Square size={compact ? 12 : undefined} aria-hidden="true" />
      ) : (
        <Archive size={compact ? 12 : undefined} aria-hidden="true" />
      )}
    </Button>
  );
}

export function JobRow({
  job,
  error,
  look,
  onOpen,
  onStop,
  onArchive,
}: {
  job: JobData;
  /** Why it could not be stopped or archived. */ error?: string;
  /** Design preview only. */ look?: Look;
  onOpen?: (id: string) => void;
  onStop?: (id: string) => void;
  onArchive?: (id: string) => void;
}) {
  const open = useRef<HTMLButtonElement>(null);
  const stop = useStopFocus(job.state === "running", () => open.current);
  return (
    <div className="ws-work-item ws-work-job" role="group" aria-label={job.command}>
      <div className="ws-work-row">
        <button
          ref={open}
          type="button"
          className="ws-agent-open"
          data-preview={look}
          aria-label={`Open the output of ${job.command} · ${job.stopping ? "stopping" : job.state} · ${facts(job)}`}
          onClick={() => onOpen?.(job.id)}
        >
          <JobStateIcon state={job.state} size={12} />
          <span className="ws-work-job-text">
            <span className="ws-agent-name ws-job-name" title={job.command}>
              {shortCommand(job.command)}
            </span>
            {job.state !== "done" && (
              <span className="ws-work-tail" title={lastLine(job.output) || undefined}>
                {lastLine(job.output) || (job.state === "running" ? "no output yet" : "no output")}
              </span>
            )}
          </span>
          <span className="ws-work-stat">
            {job.state === "failed" && job.exitCode !== undefined && (
              <>
                <span className="ws-work-exit">exit {job.exitCode}</span>
                {" · "}
              </>
            )}
            {duration(job.seconds)}
          </span>
          <ChevronRight size={10} aria-hidden="true" className="ws-agent-chevron" />
        </button>
        <JobAction job={job} onStop={onStop} onArchive={onArchive} buttonRef={stop} compact />
      </div>
      {error && (
        <p className="ws-agent-failure" role="alert">
          <CircleAlert size={12} aria-hidden="true" />
          {error}
        </p>
      )}
    </div>
  );
}

/** The card in the message whose call started the job. A job that was archived, or is no longer kept (JAI was quit), is not a button. */
export function JobRef({
  job,
  gone,
  look,
  onOpen,
}: {
  job: JobData;
  gone?: boolean;
  /** Design preview only. */ look?: Look;
  onOpen?: (id: string) => void;
}) {
  const quiet = gone || job.archived;
  const body = (
    <>
      <JobStateIcon state={gone ? "stopped" : job.state} />
      <span className="ws-agent-ref-words">
        <span className="ws-agent-ref-name ws-job-name" title={job.command}>
          {shortCommand(job.command)}
        </span>
        <span className="ws-agent-ref-usage">{gone ? "Output not kept" : facts(job)}</span>
      </span>
      {!quiet && <ChevronRight size={14} aria-hidden="true" className="ws-agent-ref-chevron" />}
    </>
  );
  return quiet ? (
    <div className="ws-agent-ref" data-gone="">
      {body}
    </div>
  ) : (
    <button
      type="button"
      className="ws-agent-ref"
      data-preview={look}
      onClick={() => onOpen?.(job.id)}
    >
      {body}
    </button>
  );
}

/** One job in place of the list: the whole command, its output, and Stop or Archive. */
export function JobPane({
  job,
  loading,
  error,
  focus,
  onBack,
  onStop,
  onArchive,
}: {
  job: JobData;
  /** Its output has not been read yet. */
  loading?: boolean;
  error?: string;
  /** Set when the job was just opened: the way back takes focus, once. */
  focus?: { current: string | null };
  onBack?: () => void;
  onStop?: (id: string) => void;
  onArchive?: (id: string) => void;
}) {
  const back = useRef<HTMLButtonElement>(null);
  const stop = useStopFocus(job.state === "running", () => back.current);
  useEffect(() => {
    if (focus?.current !== "back") return;
    focus.current = null;
    back.current?.focus({ preventScroll: true });
  }, [job.id]);
  // The output follows its end, until the person scrolls up to read: then it holds still, since only the end of a long log is sent and
  // new lines would push what they read away.
  const output = useRef<HTMLPreElement>(null);
  const [following, setFollowing] = useState(true);
  const held = useRef({ output: job.output, truncated: job.truncated });
  // Nothing is not worth holding: a reader of a long command before the first line would be told it printed nothing.
  if (following || !held.current.output)
    held.current = { output: job.output, truncated: job.truncated };
  const shown = held.current;
  useLayoutEffect(() => {
    const box = output.current;
    if (box && following) box.scrollTop = box.scrollHeight;
  }, [shown.output, following]);
  return (
    <div className="ws-agent-pane" onKeyDown={onBack && escapeBack(onBack)}>
      <header className="ws-agent-head">
        <nav className="ws-crumb" aria-label="Breadcrumb">
          <Button
            ref={back}
            type="button"
            variant="ghost"
            size="icon-sm"
            className="ws-crumb-back"
            aria-label="Back to agents"
            title="Back to agents"
            onClick={onBack}
          >
            <ChevronLeft size={16} aria-hidden="true" />
          </Button>
          <ol>
            <li>
              <button type="button" className="ws-crumb-link" onClick={onBack}>
                Agents
              </button>
            </li>
            <li aria-current="page">Job</li>
          </ol>
        </nav>
      </header>
      <div className="ws-agent-status">
        <JobStateIcon state={job.state} />
        <span className="ws-agent-facts">
          {duration(job.seconds)}
          {job.state === "failed" && job.exitCode !== undefined ? ` · exit ${job.exitCode}` : ""}
          {job.by ? ` · started by ${job.by}` : ""}
        </span>
      </div>
      <pre
        ref={output}
        className="ws-job-output"
        aria-label="Command and output"
        tabIndex={0}
        onScroll={({ currentTarget: box }) => {
          setFollowing(box.scrollHeight - box.scrollTop - box.clientHeight < 24);
        }}
      >
        {/* As in a terminal: what was typed, then what it printed, in one scroll. */}
        <span className="ws-job-typed">
          <span aria-hidden="true">$ </span>
          {job.command}
        </span>
        {"\n"}
        {shown.truncated && <span className="ws-job-note">Earlier output was not kept.{"\n"}</span>}
        {(!loading && shown.output) || (
          <span className="ws-job-note">
            {loading
              ? "Reading…"
              : job.state === "running"
                ? "No output yet."
                : "It printed nothing."}
          </span>
        )}
      </pre>
      {error && (
        <p className="ws-agent-failure" role="alert">
          <CircleAlert size={14} aria-hidden="true" />
          {error}
        </p>
      )}
      <footer className="ws-agent-foot">
        <span>
          {job.stopping
            ? "Stopping…"
            : job.state === "running"
              ? "Stops the job only, not the reply."
              : "Kept until you quit JAI."}
        </span>
        <JobAction job={job} onStop={onStop} onArchive={onArchive} buttonRef={stop} />
      </footer>
    </div>
  );
}
