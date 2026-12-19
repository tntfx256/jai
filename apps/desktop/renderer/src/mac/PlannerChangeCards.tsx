import { useState } from "react";
import { CalendarDays, CircleCheck, Mail } from "lucide-react";
import { Button } from "@jai/ui/components/ui/button";
import { Card } from "@jai/ui/components/ui/card";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@jai/ui/components/ui/collapsible";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemFooter,
  ItemGroup,
  ItemMedia,
  ItemSeparator,
  ItemTitle,
} from "@jai/ui/components/ui/item";
import { AccountDot, type Tone } from "./Planner";

/**
 * The changes of one reply, in one card with a row each (docs/design/account-colors.md, "Change cards"): the item's icon in the
 * account's colour, what was done to it and Undo; under them when, where, a calendar or list that isn't the account's main one, and
 * the account with its dot. A card that asks cuts nothing.
 */
export type PlannerChange = {
  action: "create" | "change" | "delete" | "complete" | "answer";
  kind: "event" | "todo" | "email";
  title: string;
  /** The account's colour. */
  tone: Tone;
  account: string;
  /** No account was named and more than one could have taken it. */
  byDefault?: boolean;
  /** When, where and what else there is to say, one fact each. */
  facts?: string[];
  /** What changed: each field as it was and as it is now. */
  was?: { label: string; was: string; now: string }[];
  /** A draft's first words, on one line. */
  preview?: string;
  /** On a card that asks: long values, whole, behind a line that opens them. */
  texts?: { label: string; text: string }[];
  answer?: "accept" | "tentative" | "decline";
  state:
    | "asking"
    | "sending"
    | "done"
    | "refused"
    | "failed"
    | "declined"
    | "undone"
    | "undo-failed";
  /** Why it was refused, why Undo didn't work, or what is worth knowing of it. */
  reason?: string;
  /** Not made because the account is signed out. */
  signIn?: boolean;
  /** False when there is no way back (an answer, a note too long to keep). */
  undoable?: boolean;
  /** What Undo does where that isn't plain: said by the button. */
  undoNote?: string;
};

const VERB: Record<PlannerChange["action"], string> = {
  create: "Added",
  change: "Changed",
  delete: "Deleted",
  complete: "Done",
  answer: "Answered",
};
const ASK: Record<PlannerChange["action"], string> = {
  create: "Add",
  change: "Change",
  delete: "Delete",
  complete: "Tick",
  answer: "Answer",
};
// Mail has its own words for a new one and a removed one: nothing is deleted for good, and a draft isn't sent.
const MAIL_VERB = { create: "Drafted", delete: "Trashed" } as const;
const MAIL_ASK = { create: "Draft", delete: "Trash" } as const;
const ANSWERED = { accept: "Accepted", tentative: "Maybe", decline: "Declined" };
const ANSWER = { accept: "Accept", tentative: "Answer maybe to", decline: "Decline" };

function verbOf({ action, kind, state, answer }: PlannerChange): string {
  if (state === "refused" || state === "failed" || state === "declined")
    return action === "create" ? "Not added" : "Not changed";
  const mail = kind === "email" && (action === "create" || action === "delete") ? action : null;
  if (state === "asking" || state === "sending")
    return answer ? ANSWER[answer] : mail ? MAIL_ASK[mail] : ASK[action];
  return answer ? ANSWERED[answer] : mail ? MAIL_VERB[mail] : VERB[action];
}

const KindIcon = { event: CalendarDays, todo: CircleCheck, email: Mail };

export type PlannerChangeItem = {
  key: string;
  change: PlannerChange;
  busy?: boolean;
  /** Why the last click on this row didn't go through. */
  error?: string;
  onUndo?: () => void;
  onApply?: () => void;
  onDecline?: () => void;
  onOpen?: () => void;
  onSignIn?: () => void;
};

function Meta({ change }: { change: PlannerChange }) {
  const bits = [
    ...(change.was ?? []).map(({ label, was, now }) => (
      <>
        {label} <s>{was}</s> <span aria-label="becomes">→</span>{" "}
        <span className="text-foreground">{now}</span>
      </>
    )),
    ...(change.facts ?? []),
  ];
  return (
    // A fact moves to the next line whole; only one longer than the line wraps inside itself.
    <ItemDescription className="line-clamp-none flex flex-wrap items-center gap-x-1 text-xs">
      {bits.map((bit, i) => (
        <span key={i} className="min-w-0 wrap-anywhere">
          {bit} ·
        </span>
      ))}
      <span className="inline-flex min-w-0 items-center gap-1">
        <AccountDot tone={change.tone} />
        <span className="truncate">{change.account}</span>
      </span>
      {change.byDefault && <span className="whitespace-nowrap">· default</span>}
    </ItemDescription>
  );
}

/** A long value of a card that asks, whole, behind a line that opens it. */
function LongText({ label, text }: { label: string; text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger
        render={
          <Button
            type="button"
            variant="link"
            size="xs"
            className="h-5 rounded-sm p-0 text-[color:var(--t-accent)]"
          />
        }
      >
        {open ? "Hide" : "Show"} {label}
      </CollapsibleTrigger>
      {/* Kept in the page while closed, so what Apply will write can be searched and read out. */}
      <CollapsibleContent
        keepMounted
        className="pl-change-text max-h-60 overflow-auto text-xs wrap-anywhere whitespace-pre-wrap"
      >
        {text}
      </CollapsibleContent>
    </Collapsible>
  );
}

function ChangeRow({
  change,
  busy,
  error,
  onUndo,
  onApply,
  onDecline,
  onOpen,
  onSignIn,
}: Omit<PlannerChangeItem, "key">) {
  const { state, reason, preview, texts, undoable = true } = change;
  const Icon = KindIcon[change.kind];
  const asking = state === "asking";
  const made = state === "done" || state === "undo-failed";
  const note = made && !undoable ? (reason ?? "Can’t be undone") : reason;
  // A third line only for a reason: why not, why Undo didn't work, how far it got.
  const said = state === "declined" ? "Nothing was changed." : state === "undone" ? "" : note;
  const quiet = state === "declined" || (state === "done" && !undoable);
  const title = (
    <span className={`${asking ? "" : "truncate"} ${state === "undone" ? "line-through" : ""}`}>
      {change.title}
      {asking ? "?" : ""}
    </span>
  );
  return (
    <Item
      size="xs"
      role="listitem"
      className="pl-change items-start px-3 py-1.5"
      data-state={state}
    >
      <ItemMedia data-tone={change.tone} className="h-5 text-[color:var(--tone)]">
        <Icon size={15} aria-hidden="true" />
      </ItemMedia>
      <ItemContent className="min-w-0 gap-0">
        {/* The title's own line clamp would cut the whole button away; the text inside it is cut instead. */}
        <ItemTitle className="flex! w-full min-w-0 items-baseline gap-1 overflow-visible">
          <span className="shrink-0 text-[13px] font-normal text-muted-foreground">
            {verbOf(change)}
          </span>
          {onOpen ? (
            <Button
              type="button"
              variant="link"
              size="xs"
              className={`min-w-0 shrink justify-start rounded-sm p-0 text-[13px] text-foreground ${
                asking ? "h-auto text-left wrap-anywhere whitespace-normal" : "h-5"
              }`}
              title={change.title}
              onClick={onOpen}
            >
              {title}
            </Button>
          ) : (
            <span
              className={`flex min-w-0 text-[13px] ${asking ? "wrap-anywhere" : ""}`}
              title={change.title}
            >
              {title}
            </span>
          )}
        </ItemTitle>
        <Meta change={change} />
        {preview && <p className="truncate text-xs text-muted-foreground">{preview}</p>}
        {texts?.map(({ label, text }) => (
          <LongText key={label} label={label.toLowerCase()} text={text} />
        ))}
        {said && (
          <p className={`text-xs ${quiet ? "text-muted-foreground" : "text-[color:var(--t-red)]"}`}>
            {said}
          </p>
        )}
        {error && (
          <p role="alert" className="text-xs text-[color:var(--t-red)]">
            {error}
          </p>
        )}
      </ItemContent>
      {!asking && (
        <ItemActions className="gap-1 self-center">
          {state === "sending" && (
            <span className="text-xs text-muted-foreground" role="status">
              Saving…
            </span>
          )}
          {state === "undone" && <span className="text-xs text-muted-foreground">Undone</span>}
          {change.signIn && onSignIn && (
            <Button type="button" variant="outline" size="xs" onClick={onSignIn}>
              Sign in…
            </Button>
          )}
          {made && undoable && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={busy}
              title={change.undoNote}
              aria-label={`Undo: ${verbOf(change)} ${change.title}`}
              onClick={onUndo}
            >
              Undo
            </Button>
          )}
        </ItemActions>
      )}
      {asking && (
        <ItemFooter className="justify-end">
          <Button type="button" size="xs" disabled={busy} onClick={onApply}>
            Apply
          </Button>
          <Button type="button" variant="outline" size="xs" disabled={busy} onClick={onDecline}>
            Don’t Apply
          </Button>
        </ItemFooter>
      )}
    </Item>
  );
}

/** One card for the changes of one reply. */
export function PlannerChangeCard({ items }: { items: readonly PlannerChangeItem[] }) {
  return (
    <Card size="sm" className="pl-change-list mt-2.5 w-full max-w-[460px] gap-0 py-1">
      <ItemGroup className="gap-0 has-data-[size=xs]:gap-0">
        {items.map(({ key, ...item }, i) => (
          <div key={key} className="contents">
            {i > 0 && <ItemSeparator className="mx-3 my-0 data-horizontal:w-auto" />}
            <ChangeRow {...item} />
          </div>
        ))}
      </ItemGroup>
    </Card>
  );
}
