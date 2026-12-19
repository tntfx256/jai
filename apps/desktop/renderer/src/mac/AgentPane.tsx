import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useId,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import {
  Archive,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  MessageSquare,
  Square,
} from "lucide-react";
import { Button } from "@jai/ui/components/ui/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@jai/ui/components/ui/context-menu";
import {
  AgentStateIcon,
  agentRank,
  duration,
  type AgentCardData,
  agentModel,
  agentUsage,
  tokenCount,
} from "./AgentCard";
import { ChatMarkdown } from "./ChatTranscript";
import { escapeBack } from "./escapeBack";
import { InspectorCard } from "./InspectorCard";
import { plainSummary } from "./inspectorRules";
import { JobRow, type JobData } from "./Jobs";
import { useStopFocus } from "./useStopFocus";
import { splitWork, type ArchiveTarget } from "./workList";

/**
 * The agents of a chat, in the pane beside it: a list, and one agent's work opened from it. The user reads, stops and archives them
 * (docs/design/agent-remove.md), and writes to one in its pane (docs/design/agent-chat.md).
 */

/** Where focus goes when a step the user just took opens the list or an agent's work: set by that step and taken once. */
export type AgentFocus = { current: string | "back" | null };
/** Where focus goes once an archived agent has left the list: the row that was next to it, or the list's heading. Taken once. */
export type ArchiveFocus = { current: ArchiveTarget | null };
/** Kept while the list is replaced by a detail; never persisted to disk. */
export type WorkListView = { expanded: boolean; scrollTop: number };

/** The order the list shows its agents in: what needs a look first, then the working, then the rest. */
export const listOrder = (agents: readonly AgentCardData[]) =>
  [...agents].sort((a, b) => agentRank(a.state) - agentRank(b.state));

function StopAgent({
  agent,
  onStop,
  buttonRef,
}: {
  agent: AgentCardData;
  onStop: (id: string) => void;
  buttonRef: Ref<HTMLButtonElement>;
}) {
  return (
    <Button
      ref={buttonRef}
      type="button"
      variant="ghost"
      size="icon-sm"
      aria-label={`Stop ${agent.title}`}
      title="Stop"
      onClick={() => onStop(agent.id)}
    >
      <Square size={10} fill="currentColor" aria-hidden="true" />
    </Button>
  );
}

/** Archive, once the agent has ended: it leaves the list. */
function ArchiveAgent({
  agent,
  onArchive,
  preview,
  compact,
}: {
  agent: AgentCardData;
  onArchive: (id: string) => void;
  /** Design preview only. */ preview?: "hover" | "focus";
  compact?: boolean;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      aria-label={`Archive ${agent.title}`}
      title="Archive"
      data-preview={preview}
      className={compact ? "ws-work-action" : undefined}
      onClick={() => onArchive(agent.id)}
    >
      <Archive
        size={compact ? 12 : 14}
        className={compact ? "size-3" : undefined}
        aria-hidden="true"
      />
    </Button>
  );
}

/** Why an agent could not be stopped or archived. */
const StopError = ({ error, compact }: { error?: string; compact?: boolean }) =>
  error ? (
    <p className="ws-agent-failure" role="alert">
      <CircleAlert size={compact ? 12 : 14} aria-hidden="true" />
      {error}
    </p>
  ) : null;

/**
 * One agent in the list: its state, the title that opens its work, and in the corner its one action, Stop while it works, Archive after.
 * Nothing else is on the card, so it stays short: how long it ran, its tool calls and what it found or why it failed are in its work.
 */
export function AgentListRow({
  agent,
  onOpen,
  onStop,
  onArchive,
  stopError,
  preview,
  actionPreview,
  compact = false,
}: {
  agent: AgentCardData;
  onOpen: (id: string) => void;
  onStop: (id: string) => void;
  onArchive?: (id: string) => void;
  /** Why it could not be stopped or archived. */
  stopError?: string;
  compact?: boolean;
  /** Design preview only. */ preview?: "hover" | "focus";
  /** Design preview only: draws its action hovered or focused. */ actionPreview?:
    | "hover"
    | "focus";
}) {
  const open = useRef<HTMLButtonElement>(null);
  const stop = useStopFocus(agent.canStop, () => open.current);
  const archive = !agent.canStop && onArchive ? onArchive : undefined;
  return (
    <ContextMenu>
      <ContextMenuTrigger
        render={
          <div
            className={compact ? "ws-work-item ws-work-agent" : "ws-agent"}
            data-state={agent.state}
            role="group"
            aria-label={agent.title}
          />
        }
      >
        <div className={compact ? "ws-work-row" : "ws-agent-top"}>
          {!compact && <AgentStateIcon state={agent.state} />}
          <button
            ref={open}
            type="button"
            className="ws-agent-open"
            data-agent={agent.id}
            data-preview={preview}
            aria-label={`Open the work of ${agent.title}`}
            aria-keyshortcuts={archive ? "Delete" : undefined}
            onClick={() => onOpen(agent.id)}
            onKeyDown={(event) => {
              // ⌫ archives an ended agent from its row, as Delete does a chat in the sidebar.
              // A held key does not go on to the row that takes focus next.
              if (
                archive &&
                !event.repeat &&
                (event.key === "Backspace" || event.key === "Delete")
              ) {
                event.preventDefault();
                archive(agent.id);
              }
            }}
          >
            {compact && <AgentStateIcon state={agent.state} size={12} />}
            <span className="ws-agent-name" title={agent.title}>
              {agent.title}
            </span>
            {compact && <span className="ws-work-stat">{duration(agent.seconds)}</span>}
            <ChevronRight
              size={compact ? 10 : 14}
              aria-hidden="true"
              className="ws-agent-chevron"
            />
          </button>
          {agent.canStop ? (
            <StopAgent agent={agent} onStop={onStop} buttonRef={stop} />
          ) : archive ? (
            <ArchiveAgent
              agent={agent}
              onArchive={archive}
              preview={actionPreview}
              compact={compact}
            />
          ) : null}
        </div>
        {!compact && agentUsage(agent) && (
          <p className="ws-agent-facts ws-agent-usage" title={agentUsage(agent)}>
            {agentUsage(agent)}
          </p>
        )}
        <StopError error={stopError} compact={compact} />
      </ContextMenuTrigger>
      <ContextMenuContent className="w-max" aria-label={`More for ${agent.title}`}>
        <ContextMenuItem onClick={() => onOpen(agent.id)}>Open</ContextMenuItem>
        {agent.canStop ? (
          <ContextMenuItem onClick={() => onStop(agent.id)}>Stop</ContextMenuItem>
        ) : archive ? (
          <ContextMenuItem onClick={() => archive(agent.id)}>Archive</ContextMenuItem>
        ) : null}
      </ContextMenuContent>
    </ContextMenu>
  );
}

/** A chat's jobs and agents, with successful work kept together under one disclosure. */
export function AgentsPane({
  agents,
  onOpen,
  onStop,
  onArchive,
  stopErrors,
  focus,
  archiveFocus,
  preview,
  jobs = [],
  jobFocus,
  jobErrors,
  onOpenJob,
  onStopJob,
  onArchiveJob,
  view,
  defaultExpanded = false,
}: {
  agents: AgentCardData[];
  onOpen: (id: string) => void;
  onStop: (id: string) => void;
  onArchive?: (id: string) => void;
  stopErrors?: Record<string, string>;
  focus?: AgentFocus;
  archiveFocus?: ArchiveFocus;
  preview?: "hover" | "focus";
  jobs?: readonly JobData[];
  jobFocus?: AgentFocus;
  jobErrors?: Record<string, string>;
  onOpenJob?: (id: string) => void;
  onStopJob?: (id: string) => void;
  onArchiveJob?: (id: string) => void;
  view?: WorkListView;
  /** Design preview only. A new list in the app starts collapsed. */
  defaultExpanded?: boolean;
}) {
  const root = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const empty = useRef<HTMLParagraphElement>(null);
  const listStart = () => heading.current ?? empty.current;
  const disclosure = useRef<HTMLButtonElement>(null);
  const completedId = useId();
  const agentGroups = splitWork("agent", listOrder(agents));
  const jobGroups = splitWork("job", jobs);
  const count = agentGroups.completed.length + jobGroups.completed.length;
  const [expanded, setExpanded] = useState(view?.expanded ?? defaultExpanded);
  const visible = count > 0 && expanded;
  const changeExpanded = (next: boolean) => {
    if (view) view.expanded = next;
    setExpanded(next);
  };
  const start = (open: ((id: string) => void) | undefined, id: string) => {
    if (view) view.scrollTop = root.current?.closest(".ws-inspector-body")?.scrollTop ?? 0;
    open?.(id);
  };
  const moved = document.activeElement?.closest<HTMLElement>("[data-work-id]");
  const hadDisclosure =
    document.activeElement === disclosure.current && disclosure.current !== null;
  const findRow = (kind: string, id: string) =>
    root.current?.querySelector<HTMLButtonElement>(
      `[data-work-kind="${kind}"][data-work-id="${CSS.escape(id)}"] .ws-agent-open`,
    );
  const first = useRef(true);
  useLayoutEffect(() => {
    const scroller = root.current?.closest(".ws-inspector-body");
    const show = (element?: HTMLElement | null) => {
      element?.focus({ preventScroll: true });
      element?.scrollIntoView({ block: "nearest" });
    };
    const archive = archiveFocus?.current;
    if (first.current && archive && view && scroller) scroller.scrollTop = view.scrollTop;
    first.current = false;
    const back = jobFocus?.current && jobFocus.current !== "back" ? jobFocus : focus;
    if (back?.current && back.current !== "back") {
      const kind = back === jobFocus ? "job" : "agent";
      const group = kind === "job" ? jobGroups : agentGroups;
      const hidden = !visible && group.completed.some((item) => item.id === back.current);
      if (view && scroller) scroller.scrollTop = view.scrollTop;
      show((hidden ? disclosure.current : findRow(kind, back.current)) ?? listStart());
      back.current = null;
    }
    if (archive && archiveFocus) {
      const items = archive.kind === "job" ? jobs : agents;
      if (!items.some((item) => item.id === archive.id && !item.archived)) {
        archiveFocus.current = null;
        // Don't pull the keyboard away if the user moved elsewhere while archive was pending.
        if (document.activeElement === document.body || (moved && !moved.isConnected)) {
          const row = archive.next ? findRow(archive.kind, archive.next) : null;
          show(row ?? (archive.completed ? disclosure.current : null) ?? listStart());
        }
      }
    }
    // A focused running row can move to Completed or be removed elsewhere. Don't expand history on its own.
    if (document.activeElement === document.body && moved && !moved.isConnected) {
      const { workKind, workId } = moved.dataset;
      if (workKind && workId) show(findRow(workKind, workId) ?? disclosure.current ?? listStart());
    } else if (document.activeElement === document.body && hadDisclosure && !count) {
      show(listStart());
    }
  });
  const jobRows = (items: JobData[], label: string) => (
    <ul className="ws-work-list" aria-label={label}>
      {items.map((job) => (
        <li key={job.id} data-work-kind="job" data-work-id={job.id}>
          <JobRow
            job={job}
            error={jobErrors?.[job.id]}
            onOpen={(id) => start(onOpenJob, id)}
            onStop={onStopJob}
            onArchive={onArchiveJob}
          />
        </li>
      ))}
    </ul>
  );
  const agentRows = (items: AgentCardData[], compact = false) => (
    <ul
      className={compact ? "ws-work-list" : "ws-agent-cards"}
      aria-label={compact ? "Completed agents" : "Agents"}
    >
      {items.map((agent, i) => (
        <li
          key={agent.id}
          className={compact ? undefined : "ws-agent-card"}
          data-work-kind="agent"
          data-work-id={agent.id}
        >
          <AgentListRow
            agent={agent}
            onOpen={(id) => start(onOpen, id)}
            onStop={onStop}
            onArchive={onArchive}
            stopError={stopErrors?.[agent.id]}
            preview={!compact && i === 0 ? preview : undefined}
            compact={compact}
          />
        </li>
      ))}
    </ul>
  );
  return (
    <div className="ws-inspector ws-work-inspector" ref={root}>
      {jobGroups.current.length > 0 && (
        <>
          <div className="ws-inspector-head">
            <h2>Jobs</h2>
          </div>
          {jobRows(jobGroups.current, "Jobs")}
        </>
      )}
      {agentGroups.current.length > 0 ? (
        <>
          <div className="ws-inspector-head">
            <h2 ref={heading} tabIndex={-1}>
              Agents
            </h2>
          </div>
          {agentRows(agentGroups.current)}
        </>
      ) : (
        <p className="ws-agent-none" ref={empty} tabIndex={-1}>
          {jobGroups.current.length > 0
            ? "No current agents."
            : count > 0
              ? "Nothing running or needing attention."
              : "No jobs or agents yet. They appear here when this chat starts one."}
        </p>
      )}
      {count > 0 && (
        <section className="ws-completed" aria-label="Completed work">
          <h2>
            <button
              ref={disclosure}
              type="button"
              className="ws-completed-toggle"
              aria-expanded={visible}
              aria-controls={completedId}
              onClick={() => {
                if (visible) disclosure.current?.focus({ preventScroll: true });
                changeExpanded(!visible);
              }}
            >
              <ChevronRight size={12} aria-hidden="true" />
              <span>Completed</span>
              <span className="ws-completed-count">{count}</span>
            </button>
          </h2>
          <div id={completedId} hidden={!visible}>
            {visible && (
              <div className="ws-completed-groups">
                {jobGroups.completed.length > 0 && (
                  <div>
                    <h3>Jobs</h3>
                    {jobRows(jobGroups.completed, "Completed jobs")}
                  </div>
                )}
                {agentGroups.completed.length > 0 && (
                  <div>
                    <h3>Agents</h3>
                    {agentRows(agentGroups.completed, true)}
                  </div>
                )}
              </div>
            )}
          </div>
        </section>
      )}
    </div>
  );
}

/**
 * What an agent was told, at the top of its work and scrolling with it (docs/design/agent-work.md): why it failed, if it did, and its
 * Brief. Its result is the last message of its work, so it is not drawn again: only an agent whose work does not end in words (it did
 * no work, or ended with an empty reply) shows its report here.
 */
export function AgentDetails({
  agent,
  replied,
  received,
  receivedRef,
}: {
  agent: AgentCardData;
  /** The received text, so that a selection in it can be quoted. */
  receivedRef?: Ref<HTMLDivElement>;
  /** What it sent this chat, when the pane was opened from that card (docs/design/agent-messages.md). */
  received?: { id?: string; at?: number; kind: "message" | "report"; text: string };
  /** Its work ends in a message with words: that message is its report, so it is not drawn again here. */
  replied: boolean;
}) {
  const ended = agent.state === "failed" || agent.state === "timed_out" ? agent.failure : undefined;
  // An agent that failed by its own word has only its report: that is read as the result, and not as an error.
  const failure = ended !== agent.summary ? ended : undefined;
  const report = !replied && agent.state !== "working" ? agent.summary : null;
  // An agent with nothing to say about itself leaves no empty block above its work.
  const usage = agentUsage(agent);
  if (!failure && !agent.brief && !report && !usage && !received) return null;
  return (
    <div className="ws-agent-details">
      {received?.text && (
        <InspectorCard
          key={`${received.id}:${received.at}`}
          title={received.kind === "report" ? "Report to this chat" : "Message to this chat"}
          Icon={MessageSquare}
          stat={plainSummary(received.text)}
          defaultOpen
        >
          <div className="ws-brief-body" ref={receivedRef} data-quote-role="assistant">
            <ChatMarkdown content={received.text} />
          </div>
        </InspectorCard>
      )}
      {usage && (
        <dl className="ws-agent-run">
          {[
            ["Model", agentModel(agent)],
            [
              "Tokens",
              agent.tokensIn === undefined
                ? agent.state === "working"
                  ? "Counted when its reply ends"
                  : ""
                : `${tokenCount(agent.tokensIn)} in${agent.cached ? ` (${tokenCount(agent.cached)} cached)` : ""} · ${tokenCount(agent.tokensOut ?? 0)} out`,
            ],
          ].map(
            ([name, value]) =>
              value && (
                <div key={name} className="contents">
                  <dt>{name}</dt>
                  <dd>{value}</dd>
                </div>
              ),
          )}
        </dl>
      )}
      {failure && (
        <p className="ws-agent-failure" role="alert">
          <CircleAlert size={14} aria-hidden="true" />
          {failure}
        </p>
      )}
      {agent.brief && (
        <div className="ws-user ws-agent-brief" role="group" aria-label="Brief">
          <ChatMarkdown content={agent.brief} />
          {agent.acceptance && (
            <>
              <strong>Done when</strong>
              <ChatMarkdown content={agent.acceptance} />
            </>
          )}
        </div>
      )}
      {report && (
        <div className="ws-brief-body">
          <ChatMarkdown content={report} />
        </div>
      )}
    </div>
  );
}

/** An agent's work when it has no messages to scroll: its details and a line, in one scroller. */
export function AgentNoWork({ details, children }: { details: ReactNode; children?: ReactNode }) {
  return (
    <div className="ws-agent-scroll">
      {details}
      {children}
    </div>
  );
}

/**
 * One agent's work, in place of the list: its head, one scroll (its details and its work, which the host puts in `work`) and its
 * composer, which has Stop while it works. Archive, once it has ended, is at the end of the head. Back, or Escape, returns to the list.
 */
export function AgentPane({
  agent,
  work,
  onStop: _onStop,
  onArchive,
  stopError,
  onBack,
  focus,
  backRef,
  preview,
  composer,
}: {
  /** The agent's own composer (docs/design/agent-chat.md). */
  composer: ReactNode;
  agent: AgentCardData;
  /** Its details and what it did, in one scroller (`AgentDetails` first, then the app's transcript, or `AgentNoWork`). */
  work: ReactNode;
  onStop: (id: string) => void;
  /** Archive, once it has ended. */
  onArchive?: (id: string) => void;
  /** Why it could not be stopped or archived. */
  stopError?: string;
  onBack: () => void;
  /** The way back, for the focus of a Stop that goes. */
  backRef?: RefObject<HTMLButtonElement | null>;
  /** Set when its row was just opened: the way back takes focus, once. */
  focus?: AgentFocus;
  /** Design preview only. */ preview?: "hover" | "focus";
}) {
  const own = useRef<HTMLButtonElement>(null);
  const back = backRef ?? own;
  // The row that opened it is gone, so the way back takes focus; not when the pane is only drawn again.
  useEffect(() => {
    if (focus?.current !== "back") return;
    focus.current = null;
    back.current?.focus({ preventScroll: true });
  }, [agent.id]);
  return (
    <div className="ws-agent-pane" onKeyDown={escapeBack(onBack)}>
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
            data-preview={preview}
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
            <li aria-current="page" title={agent.title}>
              {agent.title}
            </li>
          </ol>
        </nav>
        {!agent.canStop && onArchive && <ArchiveAgent agent={agent} onArchive={onArchive} />}
      </header>
      <div className="ws-agent-live">{work}</div>
      <StopError error={stopError} />
      <div className="ws-agent-composer">{composer}</div>
    </div>
  );
}
