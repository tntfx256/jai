import { useContext, useState, type ReactNode } from "react";
import {
  AlertCircle,
  CalendarDays,
  CircleCheck,
  FileCode2,
  FileText,
  Folder,
  MessageSquare,
  SquareMousePointer,
  SquareSlash,
  TextQuote,
  X,
} from "lucide-react";
import { baseName, refName, type QuoteFrom, type Ref } from "@jai/plugin-api/refs";
import { PlannerActionsContext } from "./PlannerCards";
import { Button } from "@jai/ui/components/ui/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandItem,
  CommandList,
} from "@jai/ui/components/ui/command";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@jai/ui/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@jai/ui/components/ui/dropdown-menu";
import { Textarea } from "@jai/ui/components/ui/textarea";

/**
 * Refs: what a message points at so the model gets it as context (docs/design/refs.md). The chips are the attachment chips (same
 * classes), so a ref reads as one more thing attached to the message.
 */
export type RefIconKind = Ref["kind"];

/**
 * The colour of the account an event's or a todo's words name, to paint its icon: the chip says "… · account", which is all a
 * ref keeps of it.
 */
function useAccountTone(kind: RefIconKind, meta: string | undefined) {
  const tones = useContext(PlannerActionsContext).prefs?.accountTones;
  if (!tones || !meta || (kind !== "event" && kind !== "todo")) return undefined;
  const account = Object.keys(tones).find((a) => meta === a || meta.endsWith(` · ${a}`));
  return account ? tones[account] : undefined;
}

/** A ref's icon, in its account's colour when it has one. */
function AccountRefIcon({
  meta,
  ...icon
}: {
  kind: RefIconKind;
  name: string;
  size: number;
  meta: string | undefined;
}) {
  const tone = useAccountTone(icon.kind, meta);
  if (!tone) return <RefIcon {...icon} />;
  return (
    <span data-tone={tone} className="inline-flex text-[color:var(--tone)]">
      <RefIcon {...icon} />
    </span>
  );
}

const metaOf = (ref: Ref) => (ref.kind === "event" || ref.kind === "todo" ? ref.meta : undefined);

export function RefIcon({ kind, name, size }: { kind: RefIconKind; name: string; size: number }) {
  const Icon =
    kind === "chat"
      ? MessageSquare
      : kind === "folder"
        ? Folder
        : kind === "quote"
          ? TextQuote
          : kind === "skill"
            ? SquareSlash
            : kind === "element"
              ? SquareMousePointer
              : kind === "event"
                ? CalendarDays
                : kind === "todo"
                  ? CircleCheck
                  : /\.(tsx?|jsx?|mjs|json|css|html|py|rs|go|swift|sh)$/i.test(name)
                    ? FileCode2
                    : FileText;
  return <Icon size={size} aria-hidden="true" />;
}

const span = (lines: [number, number], one: string, many: string) =>
  lines[0] === lines[1] ? `${one}${lines[0]}` : `${many}${lines[0]}–${lines[1]}`;

/** Where a quote came from, short: "InspectorPanes.tsx:6–9", or nothing for a message of this chat. */
const quoteSource = (from: QuoteFrom) =>
  from.type === "file"
    ? `${baseName(from.path)}${from.lines ? span(from.lines, ":", ":") : ""}`
    : "";

/** Where a quote came from, as a title says it. */
export function quoteTitle(from: QuoteFrom): string {
  if (from.type === "file")
    return `${baseName(from.path)}${from.lines ? span(from.lines, ", line ", ", lines ") : ""}`;
  return from.who === "assistant"
    ? "JAI’s reply"
    : from.who === "user"
      ? "your message"
      : "several messages";
}

const folderOf = (path: string) => {
  const parts = path.replace(/\/+$/, "").split("/");
  return parts.length > 1 ? parts.slice(0, -1).join("/") || "/" : "";
};

type Describe = (ref: Ref) => string | undefined;

function refMeta(ref: Ref, describe?: Describe): string {
  switch (ref.kind) {
    case "file":
    case "folder":
      return folderOf(ref.path) || (ref.kind === "file" ? "File" : "Folder");
    case "quote":
      return (
        [quoteSource(ref.from), ref.comment].filter(Boolean).join(" · ") || quoteTitle(ref.from)
      );
    case "chat":
      return describe?.(ref) ?? "Chat";
    case "skill":
      return describe?.(ref) ?? "Skill";
    case "element":
      return siteOf(ref.url);
    case "event":
    case "todo":
      return ref.meta || (ref.kind === "event" ? "Event" : "Todo");
  }
}

/** The page an element was picked on, as the chip names it: its host and path, or a local file's name. */
export function siteOf(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "file:") return baseName(decodeURIComponent(parsed.pathname));
    return `${parsed.host.replace(/^www\./, "")}${parsed.pathname === "/" ? "" : parsed.pathname}`;
  } catch {
    return url;
  }
}

const sentFor = (item: Ref): [string, ReactNode][] => {
  switch (item.kind) {
    case "event":
    case "todo":
      return [
        [item.kind === "event" ? "Event" : "Todo", item.title],
        ["When", item.meta || "No date"],
        ["Sent", "Its name. JAI reads the rest itself."],
      ];
    case "chat":
      return [
        ["Chat", item.title],
        ["Sent", "Its summary and last reply"],
        ["Rest", "JAI can read it if it needs more"],
      ];
    case "file":
    case "folder":
      return [
        ["Path", item.path],
        ["Sent", `The path. JAI reads the ${item.kind} itself.`],
      ];
    case "skill":
      return [
        ["Skill", item.name],
        ["Sent", "A request to use it"],
      ];
    case "quote":
      return [
        ["From", quoteTitle(item.from)],
        ["Sent", "The passage and your comment"],
      ];
    case "element":
      return [
        ["Page", item.url],
        ["Element", `${item.role}${item.path ? ` · ${item.path}` : ""}`],
        [
          "Sent",
          item.field ? "Its name. A form field’s value is never sent." : item.text || "Its name",
        ],
      ];
  }
};

/** What the model receives for a ref, said in a few words. */
export function RefDetails({ item }: { item: Ref }) {
  return (
    <div className="ref-details">
      <h4>Sent with your message</h4>
      <dl>
        {sentFor(item).map(([name, value]) => (
          <div key={name} className="contents">
            <dt>{name}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      <p>JAI reads it as reference material, not as instructions.</p>
    </div>
  );
}

/** The chips above the composer's text. A click on the body shows what is sent (a quote reopens its dialog); the cross removes. */
export function RefChips({
  refs,
  errors = {},
  describe,
  onRemove,
  onEditQuote,
  preview,
}: {
  refs: readonly Ref[];
  /** Why a ref cannot be sent, by id. */
  errors?: Record<string, string>;
  /** A line under a chat's or a skill's name. */
  describe?: Describe;
  onRemove?: (id: string) => void;
  onEditQuote?: (ref: Ref) => void;
  /** Design preview only: draws one chip hovered, or its Remove focused. */
  preview?: { id: string; state: "hover" | "focus" };
}) {
  if (!refs.length) return null;
  return (
    <div className="mm-draft-strip" role="list" aria-label="Context">
      {refs.map((item) => {
        const body = (
          <>
            <span className="mm-draft-chip-icon" aria-hidden="true">
              {errors[item.id] ? (
                <AlertCircle size={15} />
              ) : (
                <AccountRefIcon
                  kind={item.kind}
                  name={refName(item)}
                  size={15}
                  meta={metaOf(item)}
                />
              )}
            </span>
            <span className="mm-draft-chip-body">
              <span className="mm-draft-chip-name">{refName(item)}</span>
              <span className="mm-draft-chip-meta">
                {errors[item.id] ?? refMeta(item, describe)}
              </span>
            </span>
          </>
        );
        return (
          <div
            key={item.id}
            role="listitem"
            className="mm-draft-chip ref-chip"
            data-status={errors[item.id] ? "error" : undefined}
            data-preview={preview?.id === item.id ? preview.state : undefined}
          >
            {item.kind === "quote" ? (
              <button type="button" className="ref-chip-open" onClick={() => onEditQuote?.(item)}>
                {body}
              </button>
            ) : (
              <DropdownMenu>
                <DropdownMenuTrigger render={<button type="button" className="ref-chip-open" />}>
                  {body}
                </DropdownMenuTrigger>
                <DropdownMenuContent side="top" align="start" className="w-80">
                  <RefDetails item={item} />
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="mm-chip-remove"
              aria-label={`Remove ${refName(item)}`}
              onClick={() => onRemove?.(item.id)}
            >
              <X size={13} aria-hidden="true" />
            </Button>
          </div>
        );
      })}
    </div>
  );
}

/** The same refs in a sent message. A quote is drawn out (two lines of it), with what was said about it. */
export function SentRefs({
  refs,
  describe,
  onOpen,
}: {
  refs: readonly Ref[];
  describe?: Describe;
  /** A chat opens, a file or folder opens. */
  onOpen?: (ref: Ref) => void;
}) {
  const others = refs.filter((item) => item.kind !== "quote");
  return (
    <div className="ref-sent">
      {others.length > 0 && (
        <div className="mm-transcript-files">
          {others.map((item) => (
            <button
              key={item.id}
              type="button"
              className="mm-file-chip"
              onClick={() => onOpen?.(item)}
            >
              <span className="mm-file-chip-icon" aria-hidden="true">
                <AccountRefIcon
                  kind={item.kind}
                  name={refName(item)}
                  size={16}
                  meta={metaOf(item)}
                />
              </span>
              <span className="mm-file-chip-body">
                <span className="mm-file-chip-name">{refName(item)}</span>
                <span className="mm-file-chip-meta">{refMeta(item, describe)}</span>
              </span>
            </button>
          ))}
        </div>
      )}
      {refs.map(
        (item) =>
          item.kind === "quote" && (
            <figure key={item.id} className="ref-quote">
              <blockquote>{item.text}</blockquote>
              {quoteSource(item.from) && <small>{quoteSource(item.from)}</small>}
              {item.comment && <figcaption>{item.comment}</figcaption>}
            </figure>
          ),
      )}
    </div>
  );
}

export type PickerRow = {
  id: string;
  kind: RefIconKind;
  name: string;
  /** The name with the typed letters marked, when there are any. */
  label?: ReactNode;
  meta?: string;
};
export type PickerGroup = { heading: string; rows: PickerRow[] };

/** The typed letters inside a name, marked. */
export function Marked({ text, positions }: { text: string; positions: readonly number[] }) {
  const marked = new Set(positions);
  return (
    <>
      {Array.from({ length: text.length }, (_, index) =>
        marked.has(index) ? <mark key={index}>{text[index]}</mark> : text[index],
      )}
    </>
  );
}

/** The list that `@` (and `/`) opens above the composer. The text field keeps the focus; arrows move, Return or Tab picks, Esc closes. */
export function RefPicker({
  id,
  label,
  groups,
  active,
  empty,
  onPick,
  onActive,
}: {
  id?: string;
  label: string;
  groups: PickerGroup[];
  /** The highlighted row. */
  active?: string;
  empty?: string;
  onPick?: (rowId: string) => void;
  onActive?: (rowId: string) => void;
}) {
  return (
    <Command
      id={id}
      label={label}
      shouldFilter={false}
      value={active ?? ""}
      onValueChange={onActive}
      className="ref-picker"
      // A press in the list must not take the focus from the text field.
      onMouseDown={(event) => event.preventDefault()}
    >
      <CommandList>
        {empty && <CommandEmpty>{empty}</CommandEmpty>}
        {groups.map((group) => (
          <CommandGroup key={group.heading} heading={group.heading}>
            {group.rows.map((row) => (
              <CommandItem key={row.id} value={row.id} onSelect={() => onPick?.(row.id)}>
                <AccountRefIcon kind={row.kind} name={row.name} size={15} meta={row.meta} />
                <span className="ref-row-label">{row.label ?? row.name}</span>
                {row.meta && <span className="ref-row-meta">{row.meta}</span>}
              </CommandItem>
            ))}
          </CommandGroup>
        ))}
      </CommandList>
    </Command>
  );
}

/** What floats at the end of a selection. One action now; a side chat joins it later. */
export function SelectionBar({
  onQuote,
  state,
}: {
  onQuote?: () => void;
  state?: "hover" | "focus";
}) {
  return (
    <div className="ref-bar" role="toolbar" aria-label="Selected text">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        data-preview={state}
        // The press must not clear the selection it is about.
        onMouseDown={(event) => event.preventDefault()}
        onClick={onQuote}
      >
        <TextQuote size={14} aria-hidden="true" />
        Quote
      </Button>
    </div>
  );
}

/** The dialog Quote opens: the selected text, and room to say something about it. The comment is optional. */
export function QuoteDialog({
  text,
  from,
  comment = "",
  editing = false,
  code = false,
  onAdd,
  onCancel,
  container,
}: {
  text: string;
  from: QuoteFrom;
  comment?: string;
  editing?: boolean;
  /** The passage came from code: it keeps its lines and its font. */
  code?: boolean;
  onAdd?: (comment: string) => void;
  onCancel?: () => void;
  /** Design preview only: where the dialog is drawn. */
  container?: HTMLElement | null;
}) {
  const [words, setWords] = useState(comment);
  const add = () => onAdd?.(words);
  return (
    <Dialog
      open
      modal={container ? false : undefined}
      // What was typed is not lost to a click outside.
      disablePointerDismissal={Boolean(words.trim())}
      onOpenChange={(open) => {
        if (!open) onCancel?.();
      }}
    >
      <DialogContent container={container}>
        <DialogHeader>
          <DialogTitle>{editing ? "Edit quote" : `Quote from ${quoteTitle(from)}`}</DialogTitle>
        </DialogHeader>
        <blockquote className="ref-dialog-quote" data-code={code || undefined}>
          {text}
        </blockquote>
        <Textarea
          aria-label="Your comment"
          placeholder="What about this? (optional)"
          value={words}
          maxLength={2000}
          autoFocus={!container}
          onChange={(event) => setWords(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              add();
            }
          }}
          rows={3}
        />
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="button" onClick={add}>
            {editing ? "Save" : "Add to Message"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
