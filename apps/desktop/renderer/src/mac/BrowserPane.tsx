import {
  Fragment,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
} from "react";
import {
  Ban,
  ChevronLeft,
  ChevronRight,
  Ellipsis,
  Globe,
  Plus,
  RotateCw,
  Search,
  ShieldAlert,
  SquareMousePointer,
  TriangleAlert,
  UserRound,
  WifiOff,
  X,
  type LucideIcon,
} from "lucide-react";
import { Button } from "@jai/ui/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@jai/ui/components/ui/dropdown-menu";
import { DeviceBar, type DeviceBarProps } from "./BrowserDevice";
import type { DeviceChoice } from "../../../src/browser-devices.ts";
import type { LinkBrowser } from "./filePaths";

/**
 * The Browser pane of the right inspector, built like its siblings: one contained box with no title (the titlebar icon names the pane): the
 * ws-box card of the Agents pane, with the same radius, hairline and insets. The box's header holds the tabs and the pane's controls; its body holds the address strip,
 * the agent strip, the page, and strips for what is being picked or was refused.
 *
 * One rule shapes it: a native web view paints above every DOM element, so nothing is drawn inside the page rectangle. The pane's own
 * controls are strips above and below it, menus are native, and any app overlay (a dialog, a menu, the narrow sheet) swaps the view for a still.
 * Where there is no page to show (new tab, offline, failed, blocked) the view is detached and the page area is ordinary DOM.
 * On design boards, which run in a plain browser, the page area is a placeholder.
 */

export type PageSecurity = "secure" | "insecure" | "certificate";
export type BrowserTab = {
  id: string;
  title: string;
  /**
   * An agent is working in this tab now, said in the mark's tooltip and in the tab's spoken name. A tab has no owner: anyone may use it, and
   * this mark is the only sign of an agent.
   */
  working?: Worker;
  /** The site's icon: 32 by 32 pixels, RGBA. The globe is drawn without one. */
  icon?: Uint8Array;
  /** The tab has a close button. Left out, it has one: the app says which tabs do not (a tab that cannot be closed for its owner). */
  closable?: boolean;
};

/**
 * Who works in a tab: the chat's own agent (`own`), or an agent the chat started, named by its title (`name`). Neither: "An agent".
 */
export type Worker = { own?: boolean; name?: string };

/** What the working mark says, in its tooltip and in the tab's spoken name. */
export const workingLabel = (who: Worker) =>
  who.own ? "Working here" : who.name ? `${who.name} · working here` : "An agent is working here";
/** What a tab's mark says, or nothing when no agent works in it: also the tab's spoken name and the second line of its tooltip. */
const saying = (tab: BrowserTab) => (tab.working ? workingLabel(tab.working) : undefined);

const split = (url: string) => {
  try {
    const u = new URL(url);
    return {
      host: u.host.replace(/^www\./, ""),
      rest: (u.pathname === "/" ? "" : u.pathname) + u.search,
    };
  } catch {
    return { host: url, rest: "" };
  }
};

const closable = (tab: BrowserTab) => tab.closable ?? true;

/** A tab's title as a field: its text selected when it appears; Return or a click away keeps the name (empty: `null`), Escape leaves it (`undefined`). */
function RenameField({
  value,
  onDone,
}: {
  value: string;
  onDone: (name: string | null | undefined) => void;
}) {
  const field = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => {
    field.current?.focus();
    field.current?.select();
  }, []);
  // Once: Return ends the field, and the blur that follows must not end it again.
  const finish = (name: string | null | undefined) => {
    if (done.current) return;
    done.current = true;
    onDone(name);
  };
  return (
    <input
      ref={field}
      className="br-tab-rename"
      aria-label="Name"
      defaultValue={value}
      maxLength={40}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          finish(event.currentTarget.value.trim() || null);
        } else if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          finish(undefined);
        }
      }}
      onBlur={(event) => finish(event.currentTarget.value.trim() || null)}
    />
  );
}

/** The "+" after the tabs: it opens an empty tab. `off`: the set is full, and why is its tooltip; it can still be reached, so that can be read. */
export type NewTabProps = { onNew?: () => void; off?: string };

/** Said when the set holds its ten tabs, and when a link had to open in the tab on show for that. */
export const TABS_FULL = "10 tabs is the most. Close one to open another.";
export const LINK_HERE = "10 tabs are open. The link opened in this tab.";

const ICON_SIZE = 32;
/** The site's icon in the place of the globe: pixels the main process took from the tab's own page, drawn and never parsed here. */
function TabIcon({ pixels }: { pixels: Uint8Array }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const context = canvas.current?.getContext("2d");
    if (!context) return;
    const data = new ImageData(ICON_SIZE, ICON_SIZE);
    data.data.set(pixels);
    context.putImageData(data, 0, 0);
  }, [pixels]);
  return (
    <span className="br-tab-mark" aria-hidden="true">
      <canvas ref={canvas} className="br-tab-icon" width={ICON_SIZE} height={ICON_SIZE} />
    </span>
  );
}
const isIcon = (pixels: Uint8Array | undefined): pixels is Uint8Array =>
  pixels?.length === ICON_SIZE * ICON_SIZE * 4;

/** How far the tab on show keeps from an edge with more tabs beyond it: past the 22 px the strip fades over. */
const EDGE = 24;
/** The strip's padding at its ends (`.br-tabs`). */
const PADDING = 8;

/**
 * Tabs, in the order they were opened, one kind: the globe, the title, a pulsing mark while an agent works in the tab (`working`: its tooltip
 * and the tab's spoken name say which agent) and ×. They are the card's header, so with one tab it reads as the card's title. A tab that is
 * `closable` has a close button, and closes with Delete or Backspace while it has the keyboard; the button names the tab it closes, and
 * does not also choose it.
 */
export function TabStrip({
  tabs,
  active,
  preview,
  onClose,
  onSelect,
  newTab,
  Icon = Globe,
  label = "Browser tabs",
  newLabel = "New Tab",
  renaming,
  onRename,
  onStartRename,
  wrapTab,
}: {
  tabs: BrowserTab[];
  active: string;
  preview?: { hover?: string; focus?: string };
  /** The app: the close button closes the tab. */ onClose?: (id: string) => void;
  /** The app: a click, Return or Space on a tab shows it; the arrow keys, Home and End move between tabs and take the keyboard along. */ onSelect?: (
    id: string,
  ) => void;
  /** The "+" after the last tab, outside the strip's scroll. With no tab at all it stands alone. */
  newTab?: NewTabProps;
  /** The icon of a tab that has none of its own (the Terminal's tabs use it): the globe. */
  Icon?: LucideIcon;
  /** The strip's spoken name, and the "+" button's name and tooltip. */
  label?: string;
  newLabel?: string;
  /** The tab whose title is a field now (the Terminal's Rename): Return keeps the name, an empty one gives the tab's own title back, Escape leaves it as it was. */
  renaming?: string;
  /** Return or a click away keeps the name (empty: `null`, the tab's own title again); Escape leaves it as it was (`undefined`). */
  onRename?: (id: string, name: string | null | undefined) => void;
  /** F2 on a tab that has the keyboard. */
  onStartRename?: (id: string) => void;
  /** Draws around each tab (the Terminal's right-click menu). */
  wrapTab?: (tab: BrowserTab, node: ReactElement) => ReactNode;
}) {
  // The arrow keys move between tabs and take the keyboard with them (one tab is in the tab order at a time, the selected one), so the
  // next key lands on the tab just chosen.
  const move = (
    event: KeyboardEvent<HTMLElement>,
    from: number,
    to: "next" | "previous" | "first" | "last",
  ) => {
    const index =
      to === "first"
        ? 0
        : to === "last"
          ? tabs.length - 1
          : (from + (to === "next" ? 1 : -1) + tabs.length) % tabs.length;
    const next = tabs[index];
    if (!next || index === from) return;
    onSelect?.(next.id);
    event.currentTarget.parentElement
      ?.querySelectorAll<HTMLElement>('[role="tab"]')
      [index]?.focus();
  };
  // One tab is in the tab order: the one on show, or the first when none of these is (the empty page shows, with another tab listed).
  const inOrder = tabs.some((tab) => tab.id === active) ? active : tabs[0]?.id;
  // The tab on show is always in view: when it changes (a click, an agent's tab shown for the person, the neighbour of a tab that closed),
  // when tabs open or close around it, and when the strip's width changes, the strip scrolls by its own scroll, and not by scrollIntoView, which would move the pane around it.
  const list = useRef<HTMLDivElement>(null);
  const show = () => {
    const row = list.current;
    const tab = row?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    if (!row || !tab) return;
    const [at, within] = [tab.getBoundingClientRect(), row.getBoundingClientRect()];
    // Clear of the fade at an edge that has more tabs beyond it (the first and the last tab have none beyond them).
    const before = tab.previousElementSibling ? EDGE : 0;
    const after = tab.nextElementSibling ? EDGE : 0;
    if (at.left < within.left + before) row.scrollLeft -= within.left + before - at.left;
    else if (at.right > within.right - after) row.scrollLeft += at.right - (within.right - after);
  };
  useEffect(show, [active, tabs.length]);
  // Which edge has tabs beyond it: the strip fades out there. Set on the element, so a scroll draws nothing again.
  useEffect(() => {
    const row = list.current;
    if (!row) return;
    const mark = () => {
      // The strip's own padding is no tab: a scroll of only that cuts nothing.
      const start = row.scrollLeft > PADDING;
      const end = row.scrollLeft + row.clientWidth < row.scrollWidth - PADDING;
      const cut = start && end ? "both" : start ? "start" : end ? "end" : "";
      if (cut) row.dataset.cut = cut;
      else delete row.dataset.cut;
    };
    mark();
    row.addEventListener("scroll", mark, { passive: true });
    const resized = () => {
      show();
      mark();
    };
    const sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(resized);
    sizes?.observe(row);
    return () => {
      row.removeEventListener("scroll", mark);
      sizes?.disconnect();
    };
  }, [tabs.length, active]);
  const strip = (
    <div ref={list} className="br-tabs" role="tablist" aria-label={label}>
      {tabs.map((tab, index) => {
        const node = (
          <div
            key={tab.id}
            role="tab"
            aria-selected={tab.id === active}
            tabIndex={tab.id === inOrder ? 0 : -1}
            className="br-tab"
            title={saying(tab) ? `${tab.title}\n${saying(tab)}` : tab.title}
            aria-label={saying(tab) ? `${tab.title}, ${saying(tab)}` : undefined}
            data-selectable={onSelect ? "" : undefined}
            data-preview={
              preview?.focus === tab.id ? "focus" : preview?.hover === tab.id ? "hover" : undefined
            }
            onClick={onSelect ? () => onSelect(tab.id) : undefined}
            onKeyDown={
              onSelect || onClose || onStartRename
                ? (event) => {
                    if (event.target !== event.currentTarget) return;
                    if (event.key === "Delete" || event.key === "Backspace") {
                      // Only a plain, first press closes: a key held down repeats, and the repeats would close the tab the keyboard moves
                      // to next, and a chord (⌘⌫, ⌥⌫, ⇧⌫) is not this.
                      if (
                        onClose &&
                        closable(tab) &&
                        !event.repeat &&
                        !event.ctrlKey &&
                        !event.metaKey &&
                        !event.altKey &&
                        !event.shiftKey
                      ) {
                        event.preventDefault();
                        onClose(tab.id);
                      }
                    } else if (event.key === "F2" && onStartRename) {
                      event.preventDefault();
                      onStartRename(tab.id);
                    } else if (!onSelect) {
                      return;
                    } else if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      onSelect(tab.id);
                    } else if (
                      event.key === "ArrowRight" ||
                      event.key === "ArrowLeft" ||
                      event.key === "Home" ||
                      event.key === "End"
                    ) {
                      event.preventDefault();
                      move(
                        event,
                        index,
                        event.key === "Home"
                          ? "first"
                          : event.key === "End"
                            ? "last"
                            : event.key === "ArrowRight"
                              ? "next"
                              : "previous",
                      );
                    }
                  }
                : undefined
            }
          >
            {isIcon(tab.icon) ? (
              <TabIcon pixels={tab.icon} />
            ) : (
              <Icon size={14} aria-hidden="true" />
            )}
            {renaming === tab.id ? (
              <RenameField value={tab.title} onDone={(name) => onRename?.(tab.id, name)} />
            ) : (
              <span className="br-tab-title">{tab.title}</span>
            )}
            {saying(tab) && (
              <span className="br-busy" role="img" aria-label={saying(tab)} title={saying(tab)} />
            )}
            {closable(tab) && (
              <button
                type="button"
                className="br-tab-close"
                aria-label={`Close ${tab.title}`}
                title="Close Tab"
                tabIndex={onClose ? 0 : -1}
                onClick={
                  onClose
                    ? (event) => {
                        event.stopPropagation();
                        onClose(tab.id);
                      }
                    : undefined
                }
              >
                <X size={12} aria-hidden="true" />
              </button>
            )}
          </div>
        );
        return wrapTab ? <Fragment key={tab.id}>{wrapTab(tab, node)}</Fragment> : node;
      })}
    </div>
  );
  // The wrapper is always there, so the strip is the same element whatever is beside it, and keeps the keyboard.
  return (
    <div className="br-tabset">
      {tabs.length > 0 && strip}
      {newTab && (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="br-btn br-newtab"
          aria-label={newLabel}
          aria-disabled={newTab.off ? true : undefined}
          title={newTab.off ?? newLabel}
          onClick={newTab.onNew}
        >
          <Plus size={16} aria-hidden="true" />
        </Button>
      )}
    </div>
  );
}

type MenuProps = {
  /** The app: a plain button that asks the main process for its native menu, which can drop over the page. */ onNative?: (
    anchor: HTMLElement,
  ) => void;
  open?: boolean;
  container?: HTMLElement | null;
  browsers?: LinkBrowser[];
  /** Device sizes to offer, with the one the tab has ("" for the pane's own). `open` holds the submenu open on a board. */
  devices?: { names: readonly string[]; chosen: string; open?: boolean };
  /** Design preview only: draws the trigger hovered or focused. */ preview?: "hover" | "focus";
};
/** The pane's ⋯ menu. In the app it is a native menu, since it can drop over the page. Every item is also in the menu bar. */
/** `browsers` are the other browsers installed, as the link menu lists them. */
export function BrowserMenu({
  onNative,
  open,
  container,
  browsers = [],
  devices,
  preview,
}: MenuProps) {
  if (onNative)
    return (
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="br-btn"
        aria-label="More"
        title="More"
        aria-haspopup="menu"
        onClick={(event) => onNative(event.currentTarget)}
      >
        <Ellipsis size={16} aria-hidden="true" />
      </Button>
    );
  return (
    <DropdownMenu open={open || undefined} modal={open ? false : undefined}>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="br-btn"
            aria-label="More"
            title="More"
            data-preview={preview}
          />
        }
      >
        <Ellipsis size={16} aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="cl-menu w-max"
        container={container}
        collisionAvoidance={open ? { side: "none" } : undefined}
        aria-label="Browser"
      >
        <DropdownMenuItem>Copy Address</DropdownMenuItem>
        {browsers.map((browser) => (
          <DropdownMenuItem key={browser.id}>Open With {browser.name}</DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        {devices && (
          <DropdownMenuSub open={devices.open || undefined}>
            <DropdownMenuSubTrigger>Device Size</DropdownMenuSubTrigger>
            <DropdownMenuSubContent
              className="cl-menu w-max"
              container={container}
              side={devices.open ? "left" : "right"}
            >
              <DropdownMenuRadioGroup value={devices.chosen || "Fit Pane"}>
                {["Fit Pane", ...devices.names, "Custom…"].map((name) => (
                  <DropdownMenuRadioItem key={name} value={name}>
                    {name}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
        <DropdownMenuItem>Import Cookies…</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export type AddressProps = {
  url: string;
  security?: PageSecurity;
  loading?: boolean;
  canBack?: boolean;
  canForward?: boolean;
  /** The field has the keyboard: the whole address, selected, ready to type over. */
  editing?: boolean;
  /** The pointer: pick an element on the page to add to the chat. "on" is pick mode. */
  point?: "off" | "on";
  /** Why the pointer cannot be used now, said in its tooltip. The button is then disabled. */
  pointOff?: string;
  /** The pointer pressed (or ⇧⌘C): pointing on, or off when it is on. */
  onPoint?: () => void;
  /** Design preview only: draws one control hovered or focused. */
  preview?: {
    hover?: "back" | "forward" | "reload" | "field" | "point" | "menu";
    focus?: "back" | "forward" | "reload" | "field" | "point" | "menu";
  };
  /**
   * The ⋯ menu ends the address row, after the pointer: it is about the page on show (its address, where it opens, its cookies), so it sits with
   * the address and not with the tabs. Left out, the strip has no menu (the Parts sheets draw strips alone).
   */
  menu?: MenuProps;
  /** Where the loading bar has got to, 0 to 100. */
  progress?: number;
  /** The app: what the controls do. The boards leave these out and draw the controls at rest. */
  onBack?: () => void;
  onForward?: () => void;
  onReload?: () => void;
  onStop?: () => void;
  /** The field was clicked: start typing. */
  onEdit?: () => void;
  /** The field is being edited: the text, and how it ends. Enter goes there, Escape and leaving the field keep the page. */
  input?: {
    value: string;
    onChange: (value: string) => void;
    onSubmit: () => void;
    onCancel: () => void;
    /** The addresses visited that match, as a list under the field (`AddressList`): the field is its combobox. Left out, it is a plain field. */
    list?: {
      /** The listbox's id, which the field names (`aria-controls`) and the rows' ids start with. */
      id: string;
      /** Whether the list is showing. */
      open: boolean;
      /** The list is closed (Escape) and has rows: ↓ brings it back. */
      canOpen: boolean;
      /** The row the keyboard is on: its index, or -1 for the text as typed. */
      active: number;
      /** ↓ and ↑. */
      onMove: (direction: 1 | -1) => void;
      /** Escape and Tab while it is showing: the list closes, the field stays. */
      onClose: () => void;
      /** Return on a row the keyboard is on: opens it. */
      onChoose: () => void;
      /** ⇧⌫ and ⇧⌦ on a row the keyboard is on: forgets its address, as in Chrome. */
      onRemove: () => void;
    };
  };
  /** The pointer is a later stage: false leaves it out of the strip. */
  showPointer?: boolean;
};

/**
 * The address being typed. It is selected whole the first time it takes the keyboard, so the next key replaces it, and not when the keyboard
 * comes back to it: a page can take the keyboard from the app (an agent's page that loads) and the app gives it back, and what was typed
 * must not be selected then. Leaving it ends the edit only when the keyboard went somewhere else in the app; when the whole page lost it
 * (to a web page, or the window was left) the edit stays, as the keyboard will be back. A new edit is a new input.
 *
 * With a `list` it is a combobox (ARIA 1.2): ↓ and ↑ move through the rows without changing the text (and are the field's own when there is
 * no list), ⇧⌫ forgets the row they are on, Return opens the row they are on or
 * else the text, Escape closes the list and the next one ends the edit, Tab closes the list. A key that belongs to an input method
 * (Persian, Turkish and Japanese text is written through one) is the method's and is left alone.
 */
function AddressInput({
  value,
  onChange,
  onSubmit,
  onCancel,
  list,
}: NonNullable<AddressProps["input"]>) {
  const selected = useRef(false);
  return (
    <input
      className="br-url br-input"
      aria-label="Address"
      {...(list
        ? {
            role: "combobox",
            "aria-autocomplete": "list" as const,
            "aria-expanded": list.open,
            "aria-controls": list.id,
            "aria-activedescendant":
              list.open && list.active >= 0 ? `${list.id}-${list.active}` : undefined,
          }
        : {})}
      value={value}
      placeholder="Enter a web address"
      autoFocus
      autoCapitalize="off"
      autoCorrect="off"
      spellCheck={false}
      onFocus={(event) => {
        if (selected.current) return;
        selected.current = true;
        event.currentTarget.select();
      }}
      onChange={(event) => onChange(event.target.value)}
      onBlur={() => {
        if (document.hasFocus()) onCancel();
      }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        // The arrows are the list's only while there is a list to move in (or to bring back, for ↓), and only plain: in the field itself ↑ and ↓
        // go to the start and the end of the text, and with ⇧ ⌥ ⌘ they select.
        const plain = !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey;
        if (
          list &&
          plain &&
          ((event.key === "ArrowDown" && (list.open || list.canOpen)) ||
            (event.key === "ArrowUp" && list.open))
        ) {
          event.preventDefault();
          list.onMove(event.key === "ArrowDown" ? 1 : -1);
        } else if (
          (event.key === "Backspace" || event.key === "Delete") &&
          event.shiftKey &&
          !event.altKey &&
          !event.ctrlKey &&
          !event.metaKey &&
          list?.open &&
          list.active >= 0
        ) {
          // Held down it repeats: the key is taken, and the row is forgotten once.
          event.preventDefault();
          if (!event.repeat) list.onRemove();
        } else if (event.key === "Enter") {
          event.preventDefault();
          if (list?.open && list.active >= 0) list.onChoose();
          else onSubmit();
        } else if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          if (list?.open) list.onClose();
          else onCancel();
        } else if (event.key === "Tab" && list?.open) list.onClose();
      }}
    />
  );
}

const secureWord: Record<Exclude<PageSecurity, "secure">, string> = {
  insecure: "Not Secure",
  certificate: "Not Secure",
};

/** Back, Forward, Reload and the address field, in one strip. The field names the site first, as Safari and Chrome do, and says plainly when it is not secure. */
export function AddressStrip({
  url,
  security = "secure",
  loading,
  canBack = true,
  canForward = false,
  editing,
  point = "off",
  pointOff,
  onPoint,
  preview,
  progress = 60,
  onBack,
  onForward,
  onReload,
  onStop,
  onEdit,
  input: asked,
  showPointer = true,
  menu,
}: AddressProps) {
  const { host, rest } = split(url);
  const input = asked;
  const pv = (name: NonNullable<AddressProps["preview"]>["hover"]) =>
    preview?.focus === name ? "focus" : preview?.hover === name ? "hover" : undefined;
  return (
    <div
      className="br-strip br-address"
      data-security={security}
      data-point={point === "on" || undefined}
    >
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="br-btn"
        aria-label="Back"
        title="Back ⌘["
        disabled={!canBack}
        onClick={onBack}
        data-preview={pv("back")}
      >
        <ChevronLeft size={16} aria-hidden="true" />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="br-btn br-forward"
        aria-label="Forward"
        title="Forward ⌘]"
        disabled={!canForward}
        onClick={onForward}
        data-preview={pv("forward")}
      >
        <ChevronRight size={16} aria-hidden="true" />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="br-btn"
        aria-label={loading ? "Stop Loading" : "Reload"}
        title={loading ? "Stop Loading ⌘." : "Reload ⌘R"}
        onClick={loading ? onStop : onReload}
        data-preview={pv("reload")}
      >
        {loading ? <X size={16} aria-hidden="true" /> : <RotateCw size={15} aria-hidden="true" />}
      </Button>
      <div
        className="br-field"
        data-editing={editing || input ? "" : undefined}
        data-preview={editing ? "focus" : pv("field")}
        data-security={security}
      >
        <span
          className="br-site"
          role="img"
          aria-label={
            security === "secure"
              ? /^file:/i.test(url)
                ? "A file on this Mac"
                : /^http:/i.test(url)
                  ? "Not encrypted, a page on this Mac"
                  : "Secure connection"
              : "Not secure"
          }
        >
          {security === "secure" ? (
            <Globe size={14} aria-hidden="true" />
          ) : security === "insecure" ? (
            <TriangleAlert size={14} aria-hidden="true" />
          ) : (
            <ShieldAlert size={14} aria-hidden="true" />
          )}
        </span>
        {security !== "secure" && !editing && !input && (
          <span className="br-sec">{secureWord[security]}</span>
        )}
        {input ? (
          <AddressInput {...input} />
        ) : editing ? (
          <span className="br-url" role="textbox" aria-label="Address">
            <mark>{url}</mark>
            <i aria-hidden="true" />
          </span>
        ) : !url ? (
          onEdit ? (
            <button type="button" className="br-url br-ph" onClick={onEdit}>
              Enter a web address
            </button>
          ) : (
            <span className="br-url br-ph">Enter a web address</span>
          )
        ) : (
          <button
            type="button"
            className="br-url"
            aria-label={`Address: ${url}`}
            title={url}
            onClick={onEdit}
          >
            <b>{host}</b>
            <span>{rest}</span>
          </button>
        )}
        {loading && (
          <span
            className="br-progress"
            role="progressbar"
            aria-label="Loading"
            aria-valuenow={progress}
            style={{ width: `${progress}%` }}
          />
        )}
      </div>
      {showPointer && (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="br-btn br-point"
          aria-label="Point at an Element"
          aria-pressed={point === "on"}
          disabled={Boolean(pointOff)}
          title={pointOff ?? (point === "on" ? "Stop Pointing ⎋" : "Point at an Element ⇧⌘C")}
          data-preview={pv("point")}
          onClick={onPoint}
        >
          <SquareMousePointer size={16} aria-hidden="true" />
        </Button>
      )}
      {menu && <BrowserMenu {...menu} preview={pv("menu")} />}
    </div>
  );
}

/**
 * A page the person visited, as a row of the list: its address as the list's rows draw it (`where`: the host without www, then the path and
 * query), its title when it had one, and the ranges of those two strings that matched what was typed (UTF-16 offsets, from the main process,
 * which does the matching). The list is one for every chat and tab.
 */
export type Suggestion = {
  url: string;
  title: string;
  where: string;
  titleRanges: [number, number][];
  whereRanges: [number, number][];
};

/** `text` with the letters that matched in bold. The ranges are offsets into `text` as it is, so it is cut where they say, never by characters. */
function Matched({ text, ranges }: { text: string; ranges: [number, number][] }) {
  const runs: { text: string; on: boolean }[] = [];
  let at = 0;
  for (const [from, to] of [...ranges].sort((a, b) => a[0] - b[0])) {
    const start = Math.max(from, at);
    const end = Math.min(to, text.length);
    if (end <= start) continue;
    if (start > at) runs.push({ text: text.slice(at, start), on: false });
    runs.push({ text: text.slice(start, end), on: true });
    at = end;
  }
  if (at < text.length) runs.push({ text: text.slice(at), on: false });
  return (
    <>
      {runs.map((run, index) =>
        run.on ? <mark key={index}>{run.text}</mark> : <span key={index}>{run.text}</span>,
      )}
    </>
  );
}

/**
 * The addresses the person has visited that match what they type, listed under the field. Letters that match are bold; ↑ ↓ move the
 * highlight, Return opens it, Escape closes the list and keeps the page. It drops over the page, so the page is swapped for its still while
 * it is open, like every other overlay here: it is laid out hidden (`data-pending`) until the still is there, and shows over a page that has
 * no view to swap at once. With nothing to show there is no list and no still: Return opens what was typed. A press in it never takes the
 * keyboard from the field, so the edit goes on.
 */
export function AddressList({
  rows,
  search,
  active,
  id,
  below,
  ready = true,
  onChoose,
  onRemove,
}: {
  rows: Suggestion[];
  /**
   * What was typed, when it is not an address: the first row searches for it (index 0; the visited rows follow). Return on it, or with no
   * row chosen, searches.
   */
  search?: { text: string; engine: string };
  /** The row the keyboard is on. */
  active?: number;
  id?: string;
  /** The list sits under the agent strip, not over it: Stop stays in view and in reach while the list is open. */
  below?: boolean;
  /** False until the page's view has been swapped for its still (or there is none to swap). */
  ready?: boolean;
  onChoose?: (index: number) => void;
  onRemove?: (index: number) => void;
}) {
  // The row the keyboard moves to is scrolled into view by the list's own scroll (the list has a height of its own: CSS). Not `scrollIntoView`,
  // which would move what the list sits in as well.
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const list = listRef.current;
    const row = list && active !== undefined && active >= 0 ? list.children[active] : undefined;
    if (!list || !(row instanceof HTMLElement)) return;
    const padding = 4;
    const bottom = row.offsetTop + row.offsetHeight + padding;
    if (row.offsetTop - padding < list.scrollTop)
      list.scrollTop = Math.max(0, row.offsetTop - padding);
    else if (bottom > list.scrollTop + list.clientHeight)
      list.scrollTop = bottom - list.clientHeight;
  }, [active]);
  if (rows.length === 0 && !search) return null;
  const at = search ? 1 : 0;
  return (
    <div
      className="br-suggest-anchor"
      data-below={below || undefined}
      data-pending={ready ? undefined : ""}
    >
      <div
        ref={listRef}
        className="br-suggest"
        role="listbox"
        aria-label="Addresses you visited"
        id={id}
        onMouseDown={(event) => event.preventDefault()}
      >
        {search && (
          <div
            key="search"
            id={id ? `${id}-0` : undefined}
            className="br-sg"
            role="option"
            data-search=""
            aria-selected={active === 0}
            data-active={active === 0 || undefined}
            onClick={() => onChoose?.(0)}
          >
            <span className="br-sg-icon" aria-hidden="true">
              <Search size={14} />
            </span>
            <span className="br-sg-text">
              <span className="br-sg-title">
                Search {search.engine} for “<bdi>{search.text}</bdi>”
              </span>
            </span>
          </div>
        )}
        {rows.map((row, place) => {
          const index = place + at;
          return (
            <div
              key={row.url}
              id={id ? `${id}-${index}` : undefined}
              className="br-sg"
              role="option"
              aria-selected={index === active}
              data-active={index === active || undefined}
              title={row.title ? `${row.title}\n${row.url}` : row.url}
              onClick={() => onChoose?.(index)}
            >
              <span className="br-sg-icon" aria-hidden="true">
                <Globe size={14} />
              </span>
              <span className="br-sg-text">
                {row.title && (
                  <span className="br-sg-title">
                    <Matched text={row.title} ranges={row.titleRanges} />
                  </span>
                )}
                <span className="br-sg-url" data-only={row.title ? undefined : ""}>
                  <Matched text={row.where} ranges={row.whereRanges} />
                </span>
              </span>
              {/* Forget this address: on the row the pointer or the keyboard is on. */}
              <button
                type="button"
                className="br-sg-remove"
                aria-label={`Remove ${row.title || row.where} from history`}
                aria-hidden="true"
                title="Remove from History"
                tabIndex={-1}
                onClick={(event) => {
                  event.stopPropagation();
                  onRemove?.(index);
                }}
              >
                <X size={12} aria-hidden="true" />
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export type DriveMode = "working" | "stopped";
/** How long the words of the strip's live region stand before they are taken out. */
const ANNOUNCED_MS = 2000;
/**
 * The strip under the address while an agent works in a tab, and after the person stopped it. It leads with the mark the tab has. Stop is
 * always here, never in a menu, because it is the person's way out: it stops what works in the tab (an agent, as the Stop on its row
 * does, or the reply of a chat that browses), and the tab stays. The person can use the page at once, while it works
 * and after it stopped: the strip only says what is going on.
 *
 * The chat's own agent has no name ("Working here · <action>", "Stopped · the tab stays open"); an agent the chat started is
 * named by its title ("<Name> · <action>", "<Name> stopped · the tab stays open"); with no name, "An agent". Never "<Name> is working
 * here". A tab on show is never closed for being idle, so a stopped agent's strip says that the tab stays open, and not when it closes.
 */
export function DriveStrip({
  id,
  mode,
  action,
  own,
  name,
  onStop,
  onDismiss,
  stopping,
  preview,
}: {
  /** Which tab the strip is for: choosing another tab, with the strip going on, says nothing. */
  id?: string;
  mode: DriveMode;
  /** What the agent is doing now, in a few words. */
  action?: string;
  /** The chat's own agent: the strip says "Working here" and "Stopped", with no name. */
  own?: boolean;
  /** Another agent's name, its chat's title. Left out (and not `own`): "An agent". */
  name?: string;
  /** The app: Stop was pressed. */
  onStop?: () => void;
  /** The app: the stopped strip was dismissed. */
  onDismiss?: () => void;
  /** The app: Stop was pressed and the agent has not stopped yet. */
  stopping?: boolean;
  /** Design preview only: draws Stop focused. */
  preview?: "stop";
}) {
  const root = useRef<HTMLDivElement>(null);
  // Stop turns into Dismiss in the same place. The keyboard stays on the strip when it was there (the button it pressed is gone).
  const was = useRef(mode);
  useEffect(() => {
    const before = was.current;
    was.current = mode;
    if (before !== "working" || mode !== "stopped") return;
    const active = document.activeElement;
    if (!active || active === document.body || root.current?.contains(active))
      root.current?.querySelector<HTMLElement>("button")?.focus();
  }, [mode]);
  const working = mode === "working";
  const who = name || "An agent";
  const head = own ? (working ? "Working here" : "Stopped") : working ? who : `${who} stopped`;
  const rest = working ? (own ? action : (action ?? "working here")) : "the tab stays open";
  const said = rest ? `${head} · ${rest}` : head;
  // What a screen reader is told: that an agent started working here (the mark's own words) and that it stopped. Not each action, and not
  // the strip being for another tab or another name. The live region is mounted empty and filled after, so the start is a change that is
  // heard, and emptied again soon after, so the words never stand stale.
  const announced = working ? workingLabel({ own, name }) : said;
  const [live, setLive] = useState("");
  const heard = useRef<{ id?: string; mode: DriveMode } | null>(null);
  const emptying = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => {
    const was = heard.current;
    heard.current = { id, mode };
    if (was && !(was.id === id && was.mode !== mode)) return;
    setLive(announced);
    clearTimeout(emptying.current);
    emptying.current = setTimeout(() => setLive(""), ANNOUNCED_MS);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, mode]);
  useEffect(() => () => clearTimeout(emptying.current), []);
  return (
    <div ref={root} className="br-strip br-drive" data-mode={mode}>
      <div className="br-drive-top">
        <span className="br-drive-mark" data-mode={mode} aria-hidden="true" />
        <span className="br-drive-text" title={said}>
          <strong>
            {own ? head : <bdi>{who}</bdi>}
            {!own && !working ? " stopped" : ""}
          </strong>
          {rest && <span className="br-drive-action"> · {rest}</span>}
        </span>
        {/* Different keys: the button that was pressed goes away with its mode, so a second press of a double click is not a press of the other. */}
        {working ? (
          <Button
            key="stop"
            type="button"
            variant="outline"
            size="xs"
            className="br-drive-button"
            title={
              own ? "Stop. The tab stays open." : `Stop ${name || "the agent"}. The tab stays open.`
            }
            disabled={stopping}
            onClick={onStop}
            data-preview={preview === "stop" ? "focus" : undefined}
          >
            {stopping ? "Stopping…" : "Stop"}
          </Button>
        ) : (
          <Button
            key="dismiss"
            type="button"
            variant="ghost"
            size="xs"
            className="br-drive-button"
            title="Dismiss this notice"
            onClick={onDismiss}
          >
            Dismiss
          </Button>
        )}
      </div>
      <span className="sr-only" role="status">
        {live}
      </span>
    </div>
  );
}

/** A short notice under the page: something was refused or happened without a page to show it. */
export function NoticeStrip({
  tone = "info",
  icon,
  children,
  action,
}: {
  tone?: "info" | "warn";
  icon?: ReactNode;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="br-strip br-notice" data-tone={tone} role="status">
      {icon}
      <span>{children}</span>
      {action}
    </div>
  );
}

/**
 * The notice under a page that was closed to save memory. It stays until the page is back (no Dismiss: a still with no explanation reads as a live page),
 * and Reload is its only action. `reloading` keeps the sentence and the button, which reads "Reloading…", so the explanation does not vanish while the page loads.
 * `failed` and `offline` say why the reload did not work and offer Try Again; the still stays, since it is the only copy of the page.
 */
export type EvictedStatus = "closed" | "reloading" | "failed" | "offline";
export function EvictedNotice({
  still,
  status = "closed",
  onReload,
  preview,
}: {
  /** There is a last view of the page on show. */
  still: boolean;
  status?: EvictedStatus;
  onReload?: () => void;
  /** Design preview only: draws the button hovered, focused or pressed. */
  preview?: "hover" | "focus" | "pressed";
}) {
  const failed = status === "failed" || status === "offline";
  const text =
    status === "failed"
      ? "Couldn’t reload that page. The server didn’t answer."
      : status === "offline"
        ? "You’re offline. That page can’t reload yet."
        : still
          ? "That page was closed to save memory. This is how it looked."
          : "That page was closed to save memory.";
  const reloading = status === "reloading";
  return (
    <NoticeStrip
      tone={failed ? "warn" : "info"}
      icon={
        failed ? (
          <TriangleAlert size={14} aria-hidden="true" />
        ) : (
          <Globe size={14} aria-hidden="true" />
        )
      }
      action={
        <Button
          type="button"
          variant="outline"
          size="xs"
          className="br-notice-action"
          aria-disabled={reloading || undefined}
          data-preview={preview}
          onClick={reloading ? undefined : onReload}
        >
          {reloading ? "Reloading…" : failed ? "Try Again" : "Reload"}
        </Button>
      }
    >
      {text}
    </NoticeStrip>
  );
}

export type PageKind =
  | "page"
  | "loading"
  | "still"
  /** Closed to save memory: no live view. The page's last still, if there is one, or its name on a quiet ground. */
  | "evicted"
  | "empty"
  | "offline"
  | "failed"
  | "certificate"
  | "blocked";
/**
 * Design preview only: a stand-in for the web view. The real page is a native view the pane only gives a rectangle to.
 * A sketch stands in for it, so the layouts can be judged. While pointing, the highlight and its tag are drawn here to show where they appear;
 * in the app the page engine draws them inside the page, and the pane's label is the strip below.
 */
export function PageSketch({
  still,
  evicted,
  loading,
  title = "Release calendar",
  variant = "calendar",
  hot,
}: {
  still?: boolean;
  /** The still of a page closed to save memory: no board annotation over it. */
  evicted?: boolean;
  loading?: boolean;
  title?: string;
  variant?: "calendar" | "pricing";
  /** Pointing: the element under the pointer, by name. */ hot?: "price" | "button" | "field";
}) {
  return (
    <div
      className="br-sketch"
      data-still={still || undefined}
      data-evicted={evicted || undefined}
      aria-hidden="true"
    >
      <div className="br-sketch-nav">
        <i />
        <i />
        <i />
        <b />
      </div>
      <div className="br-sketch-body">
        <h4>{title}</h4>
        {variant === "calendar" ? (
          <>
            <div className="br-sketch-month">
              <i />
              <span />
              <i />
            </div>
            <div className="br-sketch-grid">
              {Array.from({ length: 21 }, (_, n) => (
                <i key={n} data-hot={n === 4 || n === 11 || n === 17 || undefined} />
              ))}
            </div>
            <p />
            <p />
            <p />
          </>
        ) : (
          <div className="br-sketch-plans">
            {["Free", "Pro", "Team"].map((plan, n) => (
              <div key={plan} className="br-plan" data-plan={plan}>
                <span className="br-plan-name">{plan}</span>
                <span
                  className="br-price"
                  data-hot={n === 1 && hot === "price" ? "" : undefined}
                  data-tag="span.price  64 × 28"
                >
                  {["$0", "$19", "$49"][n]}
                  <small>{n ? "/ month" : ""}</small>
                </span>
                <p />
                <p />
                <span
                  className="br-plan-button"
                  data-hot={n === 1 && hot === "button" ? "" : undefined}
                  data-tag="button  112 × 32"
                >
                  Choose
                </span>
              </div>
            ))}
            <label
              className="br-plan-field"
              data-hot={hot === "field" ? "" : undefined}
              data-tag="input  240 × 30"
            >
              <span />
            </label>
          </div>
        )}
      </div>
      {loading && <div className="br-sketch-veil" />}
      <span className="br-sketch-tag">{still ? "Still of the page" : "Page · native view"}</span>
    </div>
  );
}

const pageStates: Record<
  Exclude<PageKind, "page" | "loading" | "still" | "evicted">,
  (address: { host: string; scheme: string }) => {
    Icon: typeof Globe;
    title: string;
    body: string;
    primary?: string;
    secondary?: string;
    /** The certificate page: go on to the site anyway, as a quiet link under the buttons. */
    proceed?: string;
  }
> = {
  empty: () => ({
    Icon: Globe,
    title: "No page open",
    body: "Open a link from the chat, or type a web address above.",
    primary: "Import Cookies…",
  }),
  offline: () => ({
    Icon: WifiOff,
    title: "You’re offline",
    body: "Pages can’t load until your Mac is back online.",
    primary: "Try Again",
  }),
  failed: ({ host }) => ({
    Icon: TriangleAlert,
    title: `Can’t open ${host}`,
    body: "The server didn’t answer. Check the address, then try again.",
    primary: "Try Again",
    secondary: "Open With Safari",
  }),
  certificate: ({ host }) => ({
    Icon: ShieldAlert,
    title: "This connection isn’t private",
    body: `${host} showed a certificate that isn’t valid. Someone may be pretending to be the site. Continue only if you know why, as on a company network.`,
    primary: "Go Back",
    secondary: "Open With Safari",
    proceed: `Continue to ${host}`,
  }),
  blocked: ({ scheme }) => ({
    Icon: Ban,
    title: "Blocked",
    body:
      scheme === "file:"
        ? "JAI Browser opens a file on this Mac when it is an HTML page it can read. This one isn’t, or it can’t be read."
        : `JAI Browser opens only web addresses (http and https). This address starts with “${scheme}”.`,
    primary: "Go Back",
  }),
};
/** What the page area shows when no web view is attached: ordinary DOM, so it may hold text and buttons. */
export type PageAction = "again" | "safari" | "back" | "import" | "proceed";
export function PageState({
  kind,
  url = "",
  title: pageName,
  onAction,
  cookies = true,
  scheme: given,
}: {
  kind: keyof typeof pageStates | "evicted";
  url?: string;
  /** The closed page's name, for the quiet ground that stands in when there is no still. */
  title?: string;
  /** The app: what the buttons do. */ onAction?: (action: PageAction) => void;
  /** False leaves out Import Cookies and its hint (a main process with no import). */ cookies?: boolean;
  scheme?: string;
}) {
  const { host } = split(url),
    scheme = given ?? url.match(/^[a-z][a-z0-9+.-]*:/i)?.[0] ?? "that scheme:";
  // A page closed to save memory with no still: only its name, so the area is not read as "No page open". The notice under the page says why and has Reload.
  if (kind === "evicted")
    return (
      <div className="br-state" data-kind="evicted">
        <Globe size={28} aria-hidden="true" />
        <h3>{pageName || host}</h3>
        {pageName && pageName !== host && <p>{host}</p>}
      </div>
    );
  const state = pageStates[kind]({ host, scheme });
  const { Icon, title, body, secondary, proceed } = state;
  const primary = kind === "empty" && !cookies ? undefined : state.primary;
  const act = (name: PageAction) => (onAction ? () => onAction(name) : undefined);
  const primaryAction: PageAction =
    kind === "empty" ? "import" : kind === "blocked" || kind === "certificate" ? "back" : "again";
  return (
    <div className="br-state" data-kind={kind}>
      <Icon size={28} aria-hidden="true" />
      <h3>{title}</h3>
      <p>{body}</p>
      {(primary || secondary) && (
        <div className="br-state-actions">
          {primary &&
            (kind === "empty" ? (
              <Button type="button" variant="outline" size="sm" onClick={act(primaryAction)}>
                {primary}
              </Button>
            ) : (
              <Button type="button" size="sm" onClick={act(primaryAction)}>
                {primary}
              </Button>
            ))}
          {secondary && (
            <Button type="button" variant="outline" size="sm" onClick={act("safari")}>
              {secondary}
            </Button>
          )}
        </div>
      )}
      {proceed && (
        <Button
          type="button"
          variant="link"
          size="sm"
          className="br-state-proceed"
          onClick={act("proceed")}
        >
          {proceed}
        </Button>
      )}
      {kind === "empty" && cookies && (
        <p className="br-state-hint">Signed-in pages need cookies from Chrome.</p>
      )}
    </div>
  );
}

/** What the pointer is doing, said in the strip below the page. */
export type PickState =
  | { kind: "ready" }
  | {
      kind: "hover";
      /** What is under the pointer, as it will read in the chat: its role and its text. */ label: string;
      /** Said when the page is one the person is signed in to. */ signedIn?: string;
      /** A form field: its value is never sent. */ field?: boolean;
    }
  | { kind: "password" }
  | { kind: "gone" }
  /** The element under the pointer cannot be added: why, in the main process's words. */
  | { kind: "refused"; reason: string }
  | { kind: "stopped"; reason: string };

/**
 * The label of the element under the pointer. The page engine draws the outline inside the page; the label cannot go there (nothing of ours can draw
 * inside the page rectangle), so it sits in this strip, under the page, in words. Esc and Done both end pointing.
 */
export function PickStrip({
  state,
  added = 0,
  preview,
  onDone,
}: {
  state: PickState;
  /** How many elements this pointing has added to the chat so far: pointing goes on after each, until Done or Esc. */
  added?: number;
  preview?: "done";
  /** Done: pointing ends. */
  onDone?: () => void;
}) {
  const head = state.kind === "stopped" ? "Pointing stopped" : "Pointing";
  const body =
    state.kind === "ready"
      ? added > 0
        ? "Click another element, or Done."
        : "Move over the page and click an element."
      : state.kind === "gone"
        ? "That element is gone. Move over the page and click another."
        : state.kind === "password"
          ? "Password fields can’t be added."
          : state.kind === "stopped" || state.kind === "refused"
            ? state.reason
            : null;
  return (
    <div
      className="br-strip br-pick"
      role="group"
      aria-label="Pointing at the page"
      data-kind={state.kind}
    >
      <div className="br-pick-top">
        <SquareMousePointer size={14} aria-hidden="true" className="br-pick-icon" />
        <strong>{head}</strong>
        {added > 0 && <span className="br-pick-added">· {added} added</span>}
        {state.kind !== "stopped" && (
          <Button
            type="button"
            variant="outline"
            size="xs"
            className="br-pick-done"
            title="Stop pointing ⎋"
            data-preview={preview === "done" ? "focus" : undefined}
            onClick={onDone}
          >
            Done
          </Button>
        )}
      </div>
      {state.kind === "hover" ? (
        <>
          <p className="br-pick-label">{state.label}</p>
          {state.field && <p className="br-pick-note">A form field: its value is never sent.</p>}
          {state.signedIn && (
            <p className="br-pick-note br-pick-signed">
              <UserRound size={12} aria-hidden="true" />
              {state.signedIn}
            </p>
          )}
          <p className="br-pick-hint">
            Click or press Return to add it to the chat. ↑ ↓ move to its parent or child.
          </p>
        </>
      ) : (
        <p className="br-pick-label" data-plain>
          {body}
        </p>
      )}
      {(state.kind === "ready" || state.kind === "gone" || state.kind === "refused") && (
        <p className="br-pick-hint">Esc to stop.</p>
      )}
    </div>
  );
}

type HeadPreview = { hover?: "menu"; focus?: "menu" };
export type BrowserPaneProps = {
  tabs: BrowserTab[];
  active: string;
  address: AddressProps;
  drive?: Parameters<typeof DriveStrip>[0];
  notice?: ReactNode;
  /** The tab is drawn as a device: its bar, above the page. */
  deviceBar?: DeviceBarProps;
  page: PageKind;
  /** The real pane puts the web view here. Boards leave it empty and draw the placeholder. */
  pageSlot?: ReactNode;
  tabPreview?: Parameters<typeof TabStrip>[0]["preview"];
  /** The "+" after the tabs. */
  newTab?: NewTabProps;
  /** The addresses visited that match what is typed, under the field (or under the agent strip, so Stop stays in view). */
  suggest?: Parameters<typeof AddressList>[0];
  label?: string;
  /** Design preview only: the heading and kind of the placeholder page, and the element under the pointer. */
  pageTitle?: string;
  pageVariant?: "calendar" | "pricing";
  hot?: "price" | "button" | "field";
  /** Design preview only: a page closed to save memory still has a last view, drawn as the placeholder. */
  hasStill?: boolean;
  /** In pick mode: what the pointer is on. */
  pick?: PickState;
  /** How many elements this pointing has added so far (`PickStrip`). */
  pickAdded?: number;
  /** The strip's Done: pointing ends. */
  onPickDone?: () => void;
  /**
   * A page's own alert or confirm, asked by JAI (BrowserPageDialog): a tab-modal card at the top of the page area. The page is a still while it is
   * open (page "still"), with a scrim over the page area only; the tabs, the address and the chat stay live.
   */
  pageDialog?: ReactNode;
  /** It ends the address row. */
  menu?: MenuProps;
  headPreview?: HeadPreview;
  /** The app: the page is a native view laid over `slotRef`'s rectangle, and these are what the pane's controls do. Boards leave it out. */
  native?: {
    slotRef: Ref<HTMLDivElement>;
    /** An image of the page, shown in the rectangle while the view is hidden behind a dialog or menu. */
    still?: string | null;
    onSelectTab?: (id: string) => void;
    onCloseTab?: (id: string) => void;
    onPageAction?: (action: PageAction) => void;
    /** The scheme of a refused address, for the Blocked page. */
    scheme?: string;
    /** The device the tab is drawn as: the area round the page, and the still in the page's place. */
    device?: DeviceChoice;
    /** Where the main process put the device's view in `slotRef`'s rectangle. */
    box?: DeviceViewBox;
    /** Stage A has no pointer: it is left out, not disabled. */
    stageA?: boolean;
    /** There is a cookie import to open: the empty page offers Import Cookies… and its hint. Left out, they are not drawn. */
    cookies?: boolean;
  };
};

type DeviceViewBox = { x: number; y: number; width: number; height: number };

/**
 * The page area of a tab drawn as a device: the ground round it, with what stands in for the page where the view is. The box is the main
 * process's own, which fitted the view: a second fit here would differ under the app's zoom. The view is inset 1px from the left
 * (BrowserHost's rectangle). Before the box is known there is only the ground.
 */
function DeviceBox({
  device,
  box,
  children,
}: {
  device?: DeviceChoice;
  box?: DeviceViewBox;
  children: ReactNode;
}) {
  if (!device) return children;
  return (
    <div className="br-stage">
      {box && (
        <div
          className="br-stage-box br-stage-placed"
          style={{ left: box.x + 1, top: box.y, width: box.width, height: box.height }}
        >
          {children}
        </div>
      )}
    </div>
  );
}

export function BrowserPane({
  tabs,
  active,
  address,
  drive,
  notice,
  deviceBar,
  page,
  pageSlot,
  tabPreview,
  newTab,
  suggest,
  label = "Browser",
  pageTitle,
  pageVariant,
  hot,
  hasStill,
  pick,
  onPickDone,
  pickAdded,
  pageDialog,
  menu,
  headPreview,
  native,
}: BrowserPaneProps) {
  const id = useId();
  const attached = page === "page" || page === "loading" || page === "still";
  const pointing = pick !== undefined && pick.kind !== "stopped";
  // The pointer stays on while an agent works in the tab: only a page that is loading or waits for an answer, or none, turns it off.
  const pointOff =
    address.pointOff ??
    (pageDialog
      ? "The page is waiting for an answer. Answer it to point at the page."
      : page === "loading"
        ? "Wait for the page to load."
        : !attached
          ? "There is no page to point at."
          : undefined);
  // The pane draws edge to edge inside the inspector's own container (the rounded inset the other panes sit in), which clips it: toolbar bands above,
  // the page filling everything below them, strips as full-width bands. No padding or card around the page, so no gap between it and the container.
  return (
    <section
      className="br-pane"
      aria-label={label}
      data-page={page}
      data-picking={pointing ? "" : undefined}
    >
      <div className="br-toolbar">
        <header className="br-tabrow">
          <TabStrip
            tabs={tabs}
            active={active}
            preview={tabPreview}
            onClose={native?.onCloseTab}
            onSelect={native?.onSelectTab}
            newTab={newTab}
          />
        </header>
        <AddressStrip
          {...address}
          menu={menu ?? {}}
          preview={
            headPreview?.focus === "menu"
              ? { ...address.preview, focus: "menu" }
              : headPreview?.hover === "menu"
                ? { ...address.preview, hover: "menu" }
                : address.preview
          }
          point={pointing ? "on" : address.point}
          pointOff={pointOff}
          showPointer={native?.stageA ? Boolean(address.onPoint) : address.showPointer}
        />
        {suggest && !drive && <AddressList {...suggest} />}
      </div>
      {drive && <DriveStrip {...drive} />}
      {suggest && drive && <AddressList {...suggest} below />}
      {/* One bar for each tab: text typed for one is not another's. */}
      {deviceBar && <DeviceBar key={active} {...deviceBar} />}
      <div className="br-page" id={id} data-kind={page} data-native={native ? "" : undefined}>
        {native && (
          <div className="br-slot" ref={native.slotRef}>
            <DeviceBox
              device={attached || (page === "evicted" && native.still) ? native.device : undefined}
              box={native.box}
            >
              {native.still && (
                <img
                  className="br-still-img"
                  src={native.still}
                  // The still of a closed page is the only copy of its content: it gets a name. Under a dialog it is decoration.
                  alt={
                    page === "evicted"
                      ? `Last view of ${tabs.find((tab) => tab.id === active)?.title ?? "the page"}`
                      : ""
                  }
                  draggable={false}
                />
              )}
            </DeviceBox>
          </div>
        )}
        {native ? (
          attached || (page === "evicted" && native.still) ? null : (
            <PageState
              kind={page as keyof typeof pageStates | "evicted"}
              url={address.url}
              title={tabs.find((tab) => tab.id === active)?.title}
              onAction={native.onPageAction}
              cookies={native.cookies === true}
              scheme={native.scheme}
            />
          )
        ) : (
          (pageSlot ??
          (attached || (page === "evicted" && hasStill) ? (
            <PageSketch
              still={page === "still" || page === "evicted"}
              evicted={page === "evicted"}
              loading={page === "loading"}
              title={pageTitle}
              variant={pageVariant}
              hot={pick?.kind === "hover" ? hot : undefined}
            />
          ) : (
            <PageState
              kind={page as keyof typeof pageStates | "evicted"}
              url={address.url}
              title={pageTitle}
            />
          )))
        )}
        {page === "still" && <div className="br-still-veil" />}
        {page === "evicted" && (native ? Boolean(native.still) : hasStill) && (
          <div className="br-evicted-wash" aria-hidden="true" />
        )}
        {pageDialog}
      </div>
      {pick && <PickStrip state={pick} added={pickAdded} onDone={onPickDone} />}
      {notice}
    </section>
  );
}
