import type { ReactNode, Ref } from "react";
import {
  ArrowLeft,
  ArrowUp,
  CalendarDays,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Folder,
  Image as ImageIcon,
  Laptop,
  MessagesSquare,
  Plus,
  Search,
  Settings,
  Square,
  SquarePen,
  TriangleAlert,
} from "lucide-react";
import { Bubble, BubbleContent } from "@jai/ui/components/ui/bubble";
import { Button } from "@jai/ui/components/ui/button";
import { Card } from "@jai/ui/components/ui/card";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  InputGroupTextarea,
} from "@jai/ui/components/ui/input-group";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from "@jai/ui/components/ui/item";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@jai/ui/components/ui/empty";
import { cn } from "@jai/ui/lib/utils";
export type Platform = "ios" | "android";

/**
 * The phone app's parts, drawn from `@jai/ui` on the app's tokens: the screens (apps/mobile) and the design boards
 * (apps/desktop/renderer/src/phone) are made of the same ones, so a screen and its board cannot drift. They take their data as props
 * and hold no content of their own. Platform differences are the system's own: where the title sits, the back control, the bar at the
 * bottom. The raw elements are the system's own chrome (title bar, tab bar, status chip), for which no component exists.
 */

export type Tab = "chats" | "planner" | "settings";

/* ---------- Mac link status: the one persistent sign of the connection ---------- */

export type Link = "linked" | "reconnecting" | "off" | "none";
const linkText = (link: Link, name: string): string =>
  link === "linked"
    ? name
    : link === "off"
      ? `${name} is off`
      : link === "reconnecting"
        ? "Reconnecting…"
        : "No Mac linked";
const SHORT: Record<Link, string> = {
  linked: "",
  reconnecting: "Reconnecting",
  off: "Mac off",
  none: "No Mac",
};

/**
 * Linked and compact is the Mac's icon and a dot; any other state says its words, so it is never mistaken for linked. A status,
 * not a control, so it is smaller than a touch target. Its name is for a screen reader in every state.
 */
export function MacStatus({
  link,
  compact,
  name = "Mac",
}: {
  link: Link;
  compact?: boolean;
  /** The linked Mac's name. */
  name?: string;
}) {
  return (
    <span
      className="inline-flex h-8 items-center gap-1.5 rounded-full bg-muted px-3 text-xs text-muted-foreground"
      role="status"
      aria-label={linkText(link, name)}
    >
      <Laptop className="size-3.5" aria-hidden />
      <span
        aria-hidden
        className={cn(
          "size-1.5 rounded-full",
          link === "linked" && "bg-emerald-500",
          link === "reconnecting" && "bg-amber-500",
          (link === "off" || link === "none") && "bg-muted-foreground/50",
        )}
      />
      {compact ? SHORT[link] : linkText(link, name)}
    </span>
  );
}

/* ---------- Screen chrome (the system's) ---------- */

/** The back affordance, in a 48 point target. */
function Back({
  platform,
  label,
  onClick,
}: {
  platform: Platform;
  label: string;
  onClick?: () => void;
}) {
  return platform === "ios" ? (
    <Button
      variant="ghost"
      className="-ml-2 h-12 rounded-full px-2 text-base text-primary"
      aria-label={`Back to ${label}`}
      onClick={onClick}
    >
      <ChevronLeft className="size-7" aria-hidden />
      {label}
    </Button>
  ) : (
    <Button
      variant="ghost"
      size="icon"
      className="-ml-2 size-12 rounded-full"
      aria-label={`Back to ${label}`}
      onClick={onClick}
    >
      <ArrowLeft className="size-6" aria-hidden />
    </Button>
  );
}

/** The title area. iPhone: a large title under the bar; Android: a top app bar with the title in it. */
export function TopBar({
  platform,
  title,
  back,
  trailing,
  large,
  onBack,
}: {
  platform: Platform;
  title: string;
  back?: string;
  trailing?: ReactNode;
  large?: boolean;
  /** What the back control does; the boards give none. */
  onBack?: () => void;
}) {
  if (platform === "ios")
    return (
      <header className="shrink-0 px-4 pb-1">
        <div className="flex h-12 items-center gap-2">
          <span className="flex min-w-fit flex-1 basis-0 justify-start">
            {back ? <Back platform={platform} label={back} onClick={onBack} /> : null}
          </span>
          {!large && (
            <h1 className="m-0 min-w-0 truncate text-center text-base font-semibold">{title}</h1>
          )}
          <span className="flex min-w-fit flex-1 basis-0 items-center justify-end gap-2">
            {trailing}
          </span>
        </div>
        {large && <h1 className="m-0 pt-1 pb-2 text-4xl leading-10 font-bold">{title}</h1>}
      </header>
    );
  return (
    <header className="flex h-16 shrink-0 items-center gap-1 px-4">
      {back && <Back platform={platform} label={back} onClick={onBack} />}
      <h1 className="m-0 min-w-0 flex-1 truncate text-xl font-normal">{title}</h1>
      <span className="flex items-center gap-2">{trailing}</span>
    </header>
  );
}

const tabs: [Tab, string, typeof MessagesSquare][] = [
  ["chats", "Chats", MessagesSquare],
  ["planner", "Planner", CalendarDays],
  ["settings", "Settings", Settings],
];

/** Three sections, always shown (HIG tab bar; Material navigation bar): the system's own bar, made of @jai/ui buttons. */
export function TabBar({
  platform,
  active,
  onSelect,
}: {
  platform: Platform;
  active: Tab;
  onSelect?: (tab: Tab) => void;
}) {
  if (platform === "ios")
    return (
      <nav
        aria-label="Sections"
        className="mx-4 mb-1 flex h-16 shrink-0 items-center rounded-full bg-card/90 p-1 shadow-sm ring-1 ring-foreground/5"
      >
        {tabs.map(([id, label, Icon]) => (
          <Button
            key={id}
            variant="ghost"
            aria-current={id === active ? "page" : undefined}
            onClick={() => onSelect?.(id)}
            className={cn(
              "h-full flex-1 flex-col gap-0.5 rounded-full text-xs font-normal",
              id === active ? "bg-muted text-primary" : "text-muted-foreground",
            )}
          >
            <Icon className="size-6" aria-hidden />
            {label}
          </Button>
        ))}
      </nav>
    );
  return (
    <nav aria-label="Sections" className="flex h-16 shrink-0 items-center bg-card px-2">
      {tabs.map(([id, label, Icon]) => (
        <Button
          key={id}
          variant="ghost"
          aria-current={id === active ? "page" : undefined}
          onClick={() => onSelect?.(id)}
          className="h-full flex-1 flex-col gap-1 rounded-none text-xs font-normal text-muted-foreground"
        >
          <span
            className={cn(
              "flex h-8 w-16 items-center justify-center rounded-full",
              id === active && "bg-primary/15 text-foreground",
            )}
          >
            <Icon className="size-6" aria-hidden />
          </span>
          <span className={id === active ? "font-semibold text-foreground" : undefined}>
            {label}
          </span>
        </Button>
      ))}
    </nav>
  );
}

/* ---------- Lists ---------- */

/** An inset group: rows in one rounded card on the ground, the way both systems draw settings and lists. */
export function Group({
  title,
  children,
  footer,
}: {
  title?: string;
  children: ReactNode;
  footer?: string;
}) {
  return (
    <section className="px-4">
      {title && (
        <h2 className="m-0 px-3 pt-4 pb-1.5 text-xs font-medium tracking-wide text-muted-foreground uppercase">
          {title}
        </h2>
      )}
      <Card size="sm" className="gap-0 rounded-xl py-0">
        <ItemGroup className="gap-0 divide-y divide-border">{children}</ItemGroup>
      </Card>
      {footer && <p className="m-0 px-3 pt-1.5 text-xs text-muted-foreground">{footer}</p>}
    </section>
  );
}

const ROW = "min-h-12 rounded-none border-0 py-2";

/**
 * A list row: an Item, and, when it does something, an Item that is a button inside its list item. (`render={<button>}` is the Item's
 * own way to be another element; @jai/ui's Button would add its own look to a row.)
 */
export function Tappable({
  onClick,
  size,
  className,
  children,
}: {
  onClick?: () => void;
  size: "sm" | "xs";
  className: string;
  children: ReactNode;
}) {
  // Wrapped as the tappable one is, so the group's divider (a border on its children) is not overridden by the row's own `border-0`.
  if (!onClick)
    return (
      <div role="listitem">
        <Item size={size} className={className}>
          {children}
        </Item>
      </div>
    );
  return (
    <div role="listitem">
      <Item
        size={size}
        className={cn(className, "text-left")}
        render={<button type="button" onClick={onClick} />}
      >
        {children}
      </Item>
    </div>
  );
}

export function Row({
  icon,
  title,
  detail,
  chevron = true,
  destructive,
  wired = false,
  onClick,
}: {
  icon?: ReactNode;
  title: string;
  detail?: string;
  chevron?: boolean;
  destructive?: boolean;
  /** The screen is live (not a board): a row with nothing behind it then shows no chevron. */
  wired?: boolean;
  onClick?: () => void;
}) {
  return (
    <Tappable size="sm" className={ROW} onClick={onClick}>
      {icon && <ItemMedia variant="icon">{icon}</ItemMedia>}
      <ItemContent className="gap-0">
        <ItemTitle className={cn("text-base", destructive && "text-destructive")}>
          {title}
        </ItemTitle>
        {detail && <ItemDescription>{detail}</ItemDescription>}
      </ItemContent>
      {chevron && !destructive && (onClick || !wired) && (
        <ItemActions>
          <ChevronRight className="size-4 text-muted-foreground" aria-hidden />
        </ItemActions>
      )}
    </Tappable>
  );
}

export function SearchField({
  value = "",
  onChange,
}: {
  value?: string;
  onChange?: (value: string) => void;
}) {
  return (
    <InputGroup className="mx-4 mb-2 h-12 w-auto shrink-0 rounded-full bg-muted">
      <InputGroupAddon>
        <Search aria-hidden />
      </InputGroupAddon>
      <InputGroupInput
        aria-label="Search chats"
        placeholder="Search chats"
        type="search"
        value={value}
        readOnly={!onChange}
        onChange={(event) => onChange?.(event.target.value)}
      />
    </InputGroup>
  );
}

export function ChatRow({
  title,
  preview,
  when,
  state,
  onOpen,
}: {
  title: string;
  preview: string;
  when: string;
  state?: "working" | "unread";
  onOpen?: () => void;
}) {
  return (
    <Tappable
      size="sm"
      className="min-h-16 flex-nowrap rounded-none border-0 py-2"
      onClick={onOpen}
    >
      <ItemMedia className="w-2">
        <span
          aria-hidden
          className={cn(
            "size-2 rounded-full",
            state === "working" && "animate-pulse bg-primary",
            state === "unread" && "bg-primary",
          )}
        />
        {state && <span className="sr-only">{state === "working" ? "Working" : "Unread"}</span>}
      </ItemMedia>
      <ItemContent className="min-w-0 flex-1 gap-0">
        <ItemTitle className="text-base font-semibold">{title}</ItemTitle>
        <ItemDescription className="line-clamp-1">{preview}</ItemDescription>
      </ItemContent>
      <ItemActions className="self-start text-xs text-muted-foreground">{when}</ItemActions>
    </Tappable>
  );
}

export function FolderHeader({ name, count }: { name: string; count: number }) {
  return (
    <Item
      role="listitem"
      size="xs"
      className="h-12 rounded-none border-0 text-sm text-muted-foreground"
    >
      <ItemMedia>
        <ChevronRight className="size-4 rotate-90" aria-hidden />
        <Folder className="size-4" aria-hidden />
      </ItemMedia>
      <ItemContent>
        <ItemTitle className="font-medium text-foreground">{name}</ItemTitle>
      </ItemContent>
      <ItemActions>
        {count}
        <span className="sr-only"> {count === 1 ? "chat" : "chats"}</span>
      </ItemActions>
    </Item>
  );
}

/* ---------- Chat ---------- */

/** One picture in a sent message: the stored picture scaled to a fixed box, or (a board, a picture not read yet) a plain block. */
export function SentPicture({ src, name }: { src?: string; name: string }) {
  return src ? (
    <img src={src} alt={name} className="size-28 rounded-2xl object-cover" />
  ) : (
    <span
      role="img"
      aria-label={name}
      className="flex size-28 items-center justify-center rounded-2xl bg-muted text-muted-foreground"
    >
      <ImageIcon className="size-8" aria-hidden />
    </span>
  );
}

/** A message the person sent: its pictures first (a picture alone is a message), then its words. */
export function UserBubble({ children, pictures }: { children?: ReactNode; pictures?: ReactNode }) {
  return (
    <div className="flex justify-end px-4">
      <Bubble variant="secondary" align="end" className="max-w-4/5">
        <BubbleContent
          className={cn("rounded-3xl text-base leading-snug", children ? "px-4 py-2.5" : "p-1.5")}
        >
          {pictures && (
            <span
              className={cn("flex flex-wrap justify-end gap-1.5", children && "-mx-2 -mt-1 mb-2")}
            >
              {pictures}
            </span>
          )}
          {children}
        </BubbleContent>
      </Bubble>
    </div>
  );
}

export function Reply({ children }: { children: ReactNode }) {
  return <div className="px-4 text-base leading-relaxed">{children}</div>;
}

/** A tool call in the transcript. `where` says which device ran it. */
export function ToolRow({ text, where }: { text: string; where: "phone" | "mac" }) {
  return (
    <Item variant="outline" size="xs" className="mx-4 w-auto text-sm text-muted-foreground">
      {where === "mac" && (
        <ItemMedia>
          <Laptop className="size-4" aria-hidden />
        </ItemMedia>
      )}
      <ItemContent>
        <ItemTitle className="truncate font-normal">{text}</ItemTitle>
      </ItemContent>
      <ItemActions className="text-xs">
        {where === "mac" ? "on the Mac" : "on this phone"}
      </ItemActions>
    </Item>
  );
}

/** The composer, as the Mac draws it (an InputGroup): the draft, then the model beside the mic and send. */
export function Composer({
  placeholder = "Message",
  draft,
  attached,
  model = "Automatic",
  noModel,
  running,
  stopping,
  stopOff,
  addOff,
  onAdd,
  hasPictures,
  pictureBusy,
  onChange,
  onSend,
  onStop,
  onModel,
}: {
  placeholder?: string;
  draft?: string;
  /** Pictures waiting to be sent, above the draft. */
  attached?: ReactNode;
  /** The model chip's text. */
  model?: string;
  /** No model is set up: the draft and the buttons are off, and the chip says so. */
  noModel?: boolean;
  /** A reply is running: Send is Stop until it ends, and the draft stays open for the next message. */
  running?: boolean;
  /** Stop was pressed and the reply has not ended: Stop is off until it does. */
  stopping?: boolean;
  /** A turn runs but its reply has not begun: there is nothing to stop yet. */
  stopOff?: boolean;
  /** Add is off, and why: said in a line under the box. */
  addOff?: string;
  /** Add opens the picture menu; without it (and live) the button is off. */
  onAdd?: () => void;
  /** Pictures are ready to go: Send is on without words. */
  hasPictures?: boolean;
  /** A picture is still being added: Send waits for it. */
  pictureBusy?: boolean;
  /** The model chip opens the model menu; without it the chip is not live. */
  onModel?: () => void;
  /** Typing: without it the box only shows `draft` (the boards). */
  onChange?: (draft: string) => void;
  onSend?: () => void;
  onStop?: () => void;
}) {
  // Live (typing is wired) but the attach and model menus are not yet (P4b): their buttons are off, not dead.
  const live = onChange !== undefined;
  return (
    <>
      <InputGroup
        className="mx-3 mb-2 h-auto w-auto shrink-0 rounded-3xl bg-card"
        data-disabled={noModel ? "true" : undefined}
      >
        {attached && <InputGroupAddon align="block-start">{attached}</InputGroupAddon>}
        <InputGroupTextarea
          aria-label={placeholder}
          placeholder={placeholder}
          value={draft ?? ""}
          readOnly={!onChange}
          onChange={(event) => onChange?.(event.target.value)}
          disabled={noModel}
          rows={2}
          className="text-base"
        />
        <InputGroupAddon align="block-end">
          <InputGroupButton
            size="icon-sm"
            variant="ghost"
            aria-label="Add"
            className="size-12"
            aria-describedby={addOff ? "add-off" : undefined}
            disabled={noModel || Boolean(addOff) || (live && !onAdd)}
            onClick={onAdd}
          >
            <Plus />
          </InputGroupButton>
          <InputGroupButton
            variant="ghost"
            aria-label="Model"
            className="h-12 rounded-full px-3"
            disabled={noModel || (live && !onModel)}
            onClick={onModel}
          >
            {noModel ? "No model" : model}
            <ChevronDown />
          </InputGroupButton>
          <span className="flex-1" />
          {running ? (
            <InputGroupButton
              size="icon-sm"
              variant="default"
              aria-label={stopping ? "Stopping" : "Stop"}
              className="size-12 rounded-full"
              disabled={stopping || stopOff}
              onClick={onStop}
            >
              <Square className="fill-current" />
            </InputGroupButton>
          ) : (
            <InputGroupButton
              size="icon-sm"
              variant="default"
              aria-label="Send message"
              className="size-12 rounded-full"
              disabled={
                (!draft && !hasPictures) ||
                pictureBusy ||
                noModel ||
                (onChange !== undefined && !onSend)
              }
              onClick={onSend}
            >
              <ArrowUp />
            </InputGroupButton>
          )}
        </InputGroupAddon>
      </InputGroup>
      {addOff && (
        <p id="add-off" className="mx-6 mt-0 mb-2 text-xs text-muted-foreground">
          {addOff}
        </p>
      )}
    </>
  );
}

/** A list or screen with nothing in it yet: what it is for, and the one thing to do. @jai/ui's Empty, drawn as the boards draw it. */
export function EmptyState({
  icon,
  title,
  children,
  action,
}: {
  icon: ReactNode;
  title: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <Empty className="border-0 p-8 pb-10">
      <EmptyHeader className="max-w-none">
        <EmptyMedia
          variant="icon"
          className="size-14 rounded-full text-muted-foreground [&_svg:not([class*='size-'])]:size-6"
        >
          {icon}
        </EmptyMedia>
        <EmptyTitle className="text-xl font-semibold">{title}</EmptyTitle>
        <EmptyDescription className="text-base">{children}</EmptyDescription>
      </EmptyHeader>
      {action && <EmptyContent className="max-w-none">{action}</EmptyContent>}
    </Empty>
  );
}

/** A chat whose transcript could not be read: the sentence and the one way on. The rest of the chats are untouched. */
export function ChatCouldntOpen({ onRetry }: { onRetry?: () => void }) {
  return (
    <EmptyState
      icon={<TriangleAlert aria-hidden />}
      title="This chat couldn’t be opened"
      action={
        <Button className="mt-2 h-12 w-full rounded-2xl" onClick={onRetry}>
          Try again
        </Button>
      }
    >
      Your other chats are fine. Try again, or go back to the list.
    </EmptyState>
  );
}

export function NewChatButton({ onClick }: { onClick?: () => void }) {
  return (
    <Button variant="ghost" size="icon" className="size-12" aria-label="New chat" onClick={onClick}>
      <SquarePen />
    </Button>
  );
}

/** What the screen is: the ground the screen's parts sit on. */
export function Screen({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn("flex min-h-0 flex-1 flex-col bg-background", className)}>{children}</div>
  );
}

/** The scrolling middle of a screen (no scrollbar: a phone draws its own while it moves). */
export function Body({
  children,
  className,
  bodyRef,
  onScroll,
}: {
  children: ReactNode;
  className?: string;
  /** The scrolling element, for a screen that follows its end (a transcript). */
  bodyRef?: Ref<HTMLDivElement>;
  onScroll?: () => void;
}) {
  return (
    <div
      ref={bodyRef}
      onScroll={onScroll}
      className={cn(
        "flex min-h-0 flex-1 [scrollbar-width:none] flex-col gap-3 overflow-y-auto",
        className,
      )}
    >
      {children}
    </div>
  );
}
