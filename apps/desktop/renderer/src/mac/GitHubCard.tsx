import type { ReactNode } from "react";
import {
  CircleAlert,
  CircleCheck,
  CircleX,
  FileDiff,
  GitBranch,
  MessageSquare,
  Timer,
  type LucideIcon,
} from "lucide-react";
import { refLook } from "./GitHubRefLink";
import type { RefCard, RefStatus } from "./githubRefs";

/**
 * The hover card of a link to a GitHub issue or pull request (docs/design/message-cards.md): its state, title, author and when, then the
 * stats that apply. `CardData` is what is drawn, with `when` already in words; `cardData` makes it from what the main process fetched.
 */
type Checks = "passing" | "failing" | "pending";
type Review = "approved" | "changes" | "required";
export type CardData = {
  repo: string;
  number: number;
  status: RefStatus;
  title: string;
  author: string | null;
  when: string;
  /** Pull requests. */
  branches?: string;
  diff?: { add: number; del: number; files: number };
  checks?: Checks;
  review?: Review;
  comments: number;
  labels?: { name: string; color: string }[];
  assignee?: string;
};

const checkLook: Record<Checks, { Icon: LucideIcon; tone: string; word: string }> = {
  passing: { Icon: CircleCheck, tone: "green", word: "Checks passing" },
  failing: { Icon: CircleX, tone: "red", word: "Checks failing" },
  pending: { Icon: Timer, tone: "muted", word: "Checks running" },
};
const reviewLook: Record<Review, { Icon: LucideIcon; tone: string; word: string }> = {
  approved: { Icon: CircleCheck, tone: "green", word: "Approved" },
  changes: { Icon: CircleAlert, tone: "red", word: "Changes requested" },
  required: { Icon: CircleAlert, tone: "muted", word: "Review required" },
};

function Stat({
  Icon,
  tone = "muted",
  children,
}: {
  Icon: LucideIcon;
  tone?: string;
  children: ReactNode;
}) {
  return (
    <span className="ghc-stat">
      <span className="ws-ref-icon-inline" data-tone={tone} aria-hidden="true">
        <Icon size={14} />
      </span>
      {children}
    </span>
  );
}

const stateWord: Record<RefStatus["state"], string> = {
  open: "Open",
  closed: "Closed",
  not_planned: "Not planned",
  draft: "Draft",
  merged: "Merged",
};

export function HoverCard({ d }: { d: CardData }) {
  const look = refLook(d.status);
  return (
    <div className="ghc" role="group" aria-label={`${look.label}: ${d.title}`}>
      <div className="ghc-head">
        <span className="ws-ref-icon-inline" data-tone={look.tone} aria-hidden="true">
          <look.Icon size={16} />
        </span>
        <span className="ghc-repo">
          {d.repo} #{d.number}
        </span>
      </div>
      <p className="ghc-title">{d.title}</p>
      <p className="ghc-sub">
        {[stateWord[d.status.state], d.author, d.when].filter(Boolean).join(" · ")}
      </p>
      <div className="ghc-stats">
        {d.branches && <Stat Icon={GitBranch}>{d.branches}</Stat>}
        {d.diff && (
          <Stat Icon={FileDiff}>
            <span className="ghc-add">+{d.diff.add}</span>{" "}
            <span className="ghc-del">−{d.diff.del}</span>
            {" · "}
            {d.diff.files} {d.diff.files === 1 ? "file" : "files"}
          </Stat>
        )}
        {d.checks && (
          <Stat Icon={checkLook[d.checks].Icon} tone={checkLook[d.checks].tone}>
            {checkLook[d.checks].word}
          </Stat>
        )}
        {d.review && (
          <Stat Icon={reviewLook[d.review].Icon} tone={reviewLook[d.review].tone}>
            {reviewLook[d.review].word}
          </Stat>
        )}
        <Stat Icon={MessageSquare}>
          {d.comments} {d.comments === 1 ? "comment" : "comments"}
        </Stat>
      </div>
      {(d.labels?.length || d.assignee) && (
        <div className="ghc-labels">
          {d.labels?.map((label) => (
            <span key={label.name} className="ghc-label">
              <span
                className="ghc-dot"
                style={{ background: `#${label.color}` }}
                aria-hidden="true"
              />
              {label.name}
            </span>
          ))}
          {d.assignee && <span className="ghc-assignee">Assigned to {d.assignee}</span>}
        </div>
      )}
    </div>
  );
}

export function CardLoading() {
  return (
    <div className="ghc" aria-busy="true" aria-label="Loading">
      <div className="ghc-head">
        <span className="ghc-bar" style={{ width: 16 }} />
        <span className="ghc-bar" style={{ width: 120 }} />
      </div>
      <span className="ghc-bar" style={{ width: "90%", height: 14 }} />
      <span className="ghc-bar" style={{ width: "55%" }} />
      <span className="ghc-bar" style={{ width: "70%" }} />
    </div>
  );
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
/** "3 days ago", as the card says it: the time is relative, so a card read tomorrow says so. */
export function ago(iso: string, now = Date.now()): string {
  const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${plural(minutes, "minute", "minutes")} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${plural(hours, "hour", "hours")} ago`;
  const days = Math.floor(hours / 24);
  if (days === 1) return "yesterday";
  if (days < 7) return `${days} days ago`;
  if (days < 14) return "last week";
  if (days < 60) return `${days} days ago`;
  if (days < 365) return `${plural(Math.floor(days / 30), "month", "months")} ago`;
  return `${plural(Math.floor(days / 365), "year", "years")} ago`;
}

export const cardData = (card: RefCard, now = Date.now()): CardData => ({
  repo: card.repo,
  number: card.number,
  status: card.status,
  title: card.title,
  author: card.author,
  when: `${card.when.kind} ${ago(card.when.at, now)}`,
  branches: card.branches,
  diff: card.diff,
  checks: card.checks,
  review: card.review,
  comments: card.comments,
  labels: card.labels,
  assignee: card.assignee ?? undefined,
});
