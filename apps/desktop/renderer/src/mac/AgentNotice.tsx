import { useState } from "react";
import { ChevronDown, ChevronRight, MessageSquare } from "lucide-react";
import { AgentStateIcon, type AgentState } from "./AgentCard";
import { ChatMarkdown } from "./ChatTranscript";
import { plainSummary } from "./inspectorRules";

/**
 * What an agent sent its chat, as one card instead of its whole text (docs/design/agent-messages.md): who it is from and its first
 * line. It opens that agent in the Agents pane, where the text is read. The model still gets all of it.
 */
export type AgentNoticeData = {
  agentId: string;
  /** The agent's title. */
  title: string;
  /** A message it sent while working, or the report its turn ended with. */
  kind: "message" | "report";
  /** How a report ended. */
  state?: AgentState;
  text: string;
};

export function AgentNotice({
  notice,
  gone,
  defaultOpen = false,
  look,
  onOpen,
}: {
  notice: AgentNoticeData;
  /** The agent is no longer in the list, so there is nowhere to open: the card opens in place. */
  gone?: boolean;
  /** Design preview only. */ defaultOpen?: boolean;
  /** Design preview only. */ look?: "hover" | "focus";
  onOpen?: (notice: AgentNoticeData) => void;
}) {
  const [open, setOpen] = useState(defaultOpen);
  // One line is shown, so only the start of a long report is worked on and put in the page.
  const line = plainSummary(notice.text.slice(0, 300));
  const Chevron = gone && open ? ChevronDown : ChevronRight;
  // Nowhere to open and nothing to show: a stopped or timed-out report of an archived agent.
  const still = gone && !notice.text;
  const body = (
    <>
      {notice.kind === "report" ? (
        <AgentStateIcon state={notice.state ?? "done"} />
      ) : (
        <MessageSquare size={14} aria-hidden="true" className="ws-notice-icon" />
      )}
      <span className="ws-agent-ref-words">
        <span className="ws-agent-ref-name ws-notice-name">
          {notice.kind === "report" ? "Report" : "Message"} from {notice.title}
        </span>
        {line && <span className="ws-agent-ref-usage">{line}</span>}
      </span>
      {!still && <Chevron size={14} aria-hidden="true" className="ws-agent-ref-chevron" />}
    </>
  );
  return (
    <div className="ws-agent-refs">
      {still ? (
        <div className="ws-agent-ref" data-gone="">
          {body}
        </div>
      ) : (
        <button
          type="button"
          className="ws-agent-ref"
          data-preview={look}
          aria-expanded={gone ? open : undefined}
          onClick={() => (gone ? setOpen(!open) : onOpen?.(notice))}
        >
          {body}
        </button>
      )}
      {gone && open && (
        <div className="ws-notice-body">
          <ChatMarkdown content={notice.text} />
        </div>
      )}
    </div>
  );
}
