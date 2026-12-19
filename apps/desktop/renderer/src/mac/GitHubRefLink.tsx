import { memo, useEffect, useState, type ReactNode } from "react";
import {
  PreviewCard,
  PreviewCardContent,
  PreviewCardTrigger,
} from "@jai/ui/components/ui/preview-card";
import {
  CircleCheck,
  CircleDot,
  CircleSlash,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  type LucideIcon,
} from "lucide-react";
import { parseGitHubUrl, refKey, type RefStatus } from "./githubRefs";
import { useRefStatus } from "./githubStatus";
import { LinkMenu } from "./LinkMenu";
import { CardLoading, HoverCard, cardData } from "./GitHubCard";
import { knownCard, loadCard, cardKey } from "./githubCardData";

type Look = { Icon: LucideIcon; tone: "green" | "purple" | "red" | "muted"; label: string };

/** One icon, colour and spoken label per state. The shapes differ, so colour is never the only signal. */
export function refLook(status: RefStatus): Look {
  if (status.kind === "pull") {
    if (status.state === "merged")
      return { Icon: GitMerge, tone: "purple", label: "Merged pull request" };
    if (status.state === "draft")
      return { Icon: GitPullRequestDraft, tone: "muted", label: "Draft pull request" };
    if (status.state === "closed")
      return { Icon: GitPullRequestClosed, tone: "red", label: "Closed pull request" };
    return { Icon: GitPullRequest, tone: "green", label: "Open pull request" };
  }
  if (status.state === "not_planned")
    return { Icon: CircleSlash, tone: "muted", label: "Issue closed as not planned" };
  if (status.state === "closed")
    return { Icon: CircleCheck, tone: "purple", label: "Closed issue" };
  return { Icon: CircleDot, tone: "green", label: "Open issue" };
}

type Props = {
  href: string;
  open: (href: string) => void;
  children: ReactNode;
  bare: boolean;
  active: boolean;
};

/**
 * What a link's hover card holds while it is open: grey bars while GitHub is asked, then the card. When GitHub has nothing (no `gh`,
 * signed out, no access, offline) it says so by closing: no card opens, and the link stays as it is.
 */
function CardContent({
  refId,
  onNothing,
}: {
  refId: { owner: string; name: string; number: number };
  onNothing: () => void;
}) {
  const key = cardKey(refId);
  const [card, setCard] = useState(() => knownCard(key));
  useEffect(() => {
    if (card !== undefined) {
      if (card === null) onNothing();
      return;
    }
    let live = true;
    void loadCard(refId).then((found) => {
      if (!live) return;
      setCard(found);
      if (!found) onNothing();
    });
    return () => {
      live = false;
    };
  }, [key, card]);
  if (card === undefined) return <CardLoading />;
  return card ? <HoverCard d={cardData(card)} /> : null;
}

/** A link to an issue or pull request, with its state in front once GitHub has said, and a card of what it is on hover or keyboard focus. Without a state it is a plain link. */
export const GitHubRefLink = memo(function GitHubRefLink({
  href,
  open,
  children,
  bare,
  active,
}: Props) {
  const ref = parseGitHubUrl(href);
  const key = ref ? refKey(ref) : null;
  const status = useRefStatus(key, active);
  const [shown, setShown] = useState(false);
  // A bare #N is only a reference once GitHub confirms it; until then it is just text.
  if (bare && !status) return <>{children}</>;
  const look = status ? refLook(status) : null;
  const text = ref && typeof children === "string" && children === href ? key! : children;
  const link = (
    <a
      href={href}
      className={look ? "ws-ref-link" : undefined}
      // The card says what the title would; the title stays for the link without one.
      title={status?.title && !ref ? `${look!.label}: ${status.title}` : undefined}
      data-gh-state={status?.state}
      onClick={(event) => {
        event.preventDefault();
        open(href);
      }}
    >
      {look && (
        <>
          <span className="ws-ref-icon" data-tone={look.tone} aria-hidden="true">
            <look.Icon size={14} />
          </span>
          <span className="sr-only">{look.label}: </span>
        </>
      )}
      {text}
    </a>
  );
  return (
    <LinkMenu target={{ kind: "link", href }} onOpen={() => open(href)}>
      {ref && status && active ? (
        <PreviewCard open={shown} onOpenChange={setShown}>
          <PreviewCardTrigger render={link} delay={400} closeDelay={150} />
          <PreviewCardContent className="ghc-popup">
            <CardContent refId={ref} onNothing={() => setShown(false)} />
          </PreviewCardContent>
        </PreviewCard>
      ) : (
        link
      )}
    </LinkMenu>
  );
});
