import * as React from "react";
import { ChevronRight, Search, X } from "lucide-react";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@jai/ui/components/ui/collapsible";
import { Card } from "@jai/ui/components/ui/card";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@jai/ui/components/ui/input-group";
import { NativeSelect } from "@jai/ui/components/ui/native-select";
import {
  hintHit,
  searchRows,
  searchesHints,
  shortHit,
  type Positions,
  type RowText,
} from "./pluginSearch";

/**
 * Settings > Plugins' rows as folded lines in group cards, with a search (docs/design/settings-plugins.md, revision 8).
 * A row is one line: a chevron and its name, a short status, its picker. Its own lines open under it. What is open and what is typed
 * live in the Settings dialog, so they stay while Settings is open and are dropped when it closes; nothing is saved.
 */

export type PluginsPaneInitial = {
  query?: string;
  /** Rows open as if clicked, by id. */
  opened?: string[];
  /** Design boards only: draw the search field focused. */
  focused?: boolean;
};

/** A row's words, or (`notice`) a group's note that its rows aren't there yet or couldn't be loaded, which a search can't answer. */
type Entry = { group: string; text: RowText; notice?: "loading" | "error" };

export type PluginsPaneState = {
  query: string;
  setQuery: (query: string) => void;
  /** A row opened or closed by the person, by id; absent: the row follows its own rule. */
  opened: Readonly<Record<string, boolean>>;
  setOpened: (id: string, open: boolean | undefined) => void;
  /** What each row on screen says, reported by the row. */
  rows: ReadonlyMap<string, Entry>;
  report: (id: string, entry: Entry | null) => void;
  /** The rows the query finds. */
  hits: ReadonlyMap<string, { opens: boolean }>;
  reset: () => void;
  focused: boolean;
};

const none: PluginsPaneState = {
  query: "",
  setQuery: () => {},
  opened: {},
  setOpened: () => {},
  rows: new Map(),
  report: () => {},
  hits: new Map(),
  reset: () => {},
  focused: false,
};
const PaneContext = React.createContext<PluginsPaneState>(none);
export const PluginsPaneProvider = PaneContext.Provider;
export const usePluginsPane = () => React.useContext(PaneContext);

export function usePluginsPaneState(initial?: PluginsPaneInitial): PluginsPaneState {
  const [query, setQuery] = React.useState(initial?.query ?? "");
  const [opened, setOpenedState] = React.useState<Record<string, boolean>>(() =>
    Object.fromEntries((initial?.opened ?? []).map((id) => [id, true])),
  );
  const [rows, setRows] = React.useState<ReadonlyMap<string, Entry>>(new Map());
  const setOpened = React.useCallback((id: string, open: boolean | undefined) => {
    setOpenedState((old) => {
      if (old[id] === open) return old;
      const { [id]: _gone, ...rest } = old;
      return open === undefined ? rest : { ...rest, [id]: open };
    });
  }, []);
  const report = React.useCallback((id: string, entry: Entry | null) => {
    setRows((old) => {
      const before = old.get(id);
      if (!entry && !before) return old;
      if (entry && before && JSON.stringify(before) === JSON.stringify(entry)) return old;
      const next = new Map(old);
      if (entry) next.set(id, entry);
      else next.delete(id);
      return next;
    });
  }, []);
  const reset = React.useCallback(() => {
    setQuery("");
    setOpenedState({});
  }, []);
  const hits = React.useMemo(
    () => searchRows(query, new Map([...rows].map(([id, { text }]) => [id, text]))),
    [query, rows],
  );
  return {
    query,
    setQuery,
    opened,
    setOpened,
    rows,
    report,
    hits,
    reset,
    focused: initial?.focused ?? false,
  };
}

// ---------------------------------------------------------------- marked letters

/** `text` with the letters the typed query landed on marked. Plain when nothing is typed or nothing lands. */
export function Hl({ children, hint = false }: { children: string; hint?: boolean }) {
  const { query } = usePluginsPane();
  if (!query.trim() || (hint && !searchesHints(query))) return children;
  const positions: Positions | null = hint ? hintHit(query, children) : shortHit(query, children);
  if (!positions?.length) return children;
  const marked = new Set(positions);
  const parts: React.ReactNode[] = [];
  let run = "";
  let on = false;
  const flush = (key: number) => {
    if (!run) return;
    parts.push(
      on ? (
        <mark key={key} className="plugin-mark">
          {run}
        </mark>
      ) : (
        run
      ),
    );
    run = "";
  };
  for (let i = 0; i < children.length; i++) {
    if (marked.has(i) !== on) {
      flush(i);
      on = marked.has(i);
    }
    run += children[i];
  }
  flush(children.length);
  return <>{parts}</>;
}

// ---------------------------------------------------------------- group cards

const GroupContext = React.createContext("");

/**
 * One group as a card, as Providers draws its accounts: @jai/ui's Card (size sm), its label at the top inside, its rows under it
 * with hairlines between them. Tighter inside than a provider's card, so three of them fit the default window, and rounded by
 * --radius-2xl (10 px, the picker's) in place of the Card's 24 px, as Providers' cards are. A group with no row the search finds hides: its rows stay
 * mounted, since they hold their own state, and say nothing.
 */
export function PluginGroup({ name, children }: { name: string; children: React.ReactNode }) {
  const { query, rows, hits } = usePluginsPane();
  const hidden =
    query.trim() !== "" &&
    ![...hits.keys()].some((id) => rows.get(id)?.group === name) &&
    ![...rows.values()].some((entry) => entry.group === name && entry.notice === "error");
  return (
    <GroupContext.Provider value={name}>
      <Card
        size="sm"
        className="plugin-card gap-0 rounded-2xl px-3 py-2"
        role="group"
        aria-label={name}
        hidden={hidden}
      >
        <h3 className="plugin-group">{name}</h3>
        {children}
      </Card>
    </GroupContext.Provider>
  );
}

/**
 * What a group says while its rows aren't there: `loading` says nothing but keeps the search from claiming no row matches; `error`
 * shows its words in the group, searching or not, since the rows that failed to load can't be searched.
 */
export function PluginNotice({
  id,
  state,
  children,
}: {
  id: string;
  state: "loading" | "error";
  children?: React.ReactNode;
}) {
  const group = React.useContext(GroupContext);
  const { report } = usePluginsPane();
  React.useLayoutEffect(() => {
    report(id, { group, text: { line: [], labels: [], hints: [] }, notice: state });
    return () => report(id, null);
  }, [report, id, group, state]);
  return state === "error" ? (
    <p role="alert" className="plugin-notice text-destructive">
      {children}
    </p>
  ) : null;
}

/** Said in place of the groups when the search finds nothing. */
export function NoPluginMatch() {
  const { query, rows, hits } = usePluginsPane();
  // Rows that aren't there yet, or couldn't be loaded, might have matched: nothing is said about them.
  if (!query.trim() || !rows.size || hits.size || [...rows.values()].some((e) => e.notice))
    return null;
  return <p className="plugin-search-empty" role="status">{`No plugin matches “${query}”.`}</p>;
}

// ---------------------------------------------------------------- a row

type Tone = "ok" | "attention" | "error";
const dots: Record<Tone, string> = {
  ok: "size-1.5 shrink-0 rounded-full bg-emerald-500",
  attention: "size-1.5 shrink-0 rounded-full bg-amber-500",
  error: "size-1.5 shrink-0 rounded-full bg-destructive",
};

/** What a slot row's line says: Checking while it loads, Set at launch under a switch, or the row's own summary. */
export const launchStatus = "Set at launch";
export const slotStatus = (
  state: { value: string | null; launchSwitch?: string; error?: string },
  own?: string,
) =>
  state.value === null
    ? state.error
      ? undefined
      : "Checking…"
    : state.launchSwitch
      ? launchStatus
      : own;

const RowContext = React.createContext<string | null>(null);

/**
 * One plugin as one line: a chevron and its name (the trigger), what needs saying about it, and its picker. Its own lines open
 * under it. It is open when it needs something (`attention`), when the person opened it, or when the search found its text in the
 * folded part; a row the search doesn't find hides.
 */
export function PluginRow({
  id,
  name,
  status,
  tone,
  keepStatus = false,
  attention,
  choice,
  labels = [],
  hints = [],
  look,
  picker,
  children,
}: {
  /** The row's own name for the pane's records (`memory`, `web`): the family for a tool. */
  id: string;
  name: string;
  /** A few words on the line while the row is folded. */
  status?: string;
  tone?: Tone;
  /** The status stays on the line when open too: the row's own lines don't say it (running jobs). */
  keepStatus?: boolean;
  /** The row needs something to act on or to know: it opens by itself. */
  attention: boolean;
  /** The label the picker shows, which the search looks in. */
  choice?: string;
  /** The short labels and sentences inside the row, as the search looks in them. */
  labels?: string[];
  hints?: string[];
  /** Design boards only: draw the name as hovered or focused. */
  look?: "hover" | "focus";
  picker: React.ReactNode;
  children: React.ReactNode;
}) {
  const pane = usePluginsPane();
  const group = React.useContext(GroupContext);
  const text: RowText = { line: [name, status ?? "", choice ?? ""], labels, hints };
  const key = JSON.stringify([group, text]);
  const { report } = pane;
  React.useLayoutEffect(() => {
    report(id, { group, text: JSON.parse(key)[1] });
    return () => report(id, null);
  }, [report, id, group, key]);

  // A row the person closed that needs something again opens by itself; one they opened stays open when that ends.
  const { setOpened } = pane;
  const closedByHand = pane.opened[id] === false;
  const before = React.useRef(attention);
  React.useLayoutEffect(() => {
    if (attention && !before.current && closedByHand) setOpened(id, undefined);
    before.current = attention;
  }, [attention, closedByHand, id, setOpened]);

  const query = pane.query.trim();
  const hit = pane.hits.get(id);
  // A row the search opened and the person then closed stays closed for that text.
  const [closedFor, setClosedFor] = React.useState<string | null>(null);
  const searchOpens = !!hit?.opens && closedFor !== query;
  const open = searchOpens || (pane.opened[id] ?? attention);
  if (query && !hit) return null;
  return (
    <RowContext.Provider value={id}>
      <Collapsible
        open={open}
        onOpenChange={(next) => {
          pane.setOpened(id, next);
          setClosedFor(next ? null : query);
        }}
        className="plugin-row"
        data-plugin={id}
      >
        <div className="plugin-line">
          <CollapsibleTrigger className="plugin-trigger" data-look={look}>
            <ChevronRight size={14} aria-hidden="true" className="plugin-chevron" />
            <span className="plugin-name">
              <Hl>{name}</Hl>
            </span>
            {/* Said on the line only while folded: open, the row's own lines say it. */}
            {status && (!open || keepStatus) && (
              <span className="plugin-status">
                {tone && <span aria-hidden="true" className={dots[tone]} />}
                <span className="truncate">
                  <Hl>{status}</Hl>
                </span>
              </span>
            )}
          </CollapsibleTrigger>
          {picker}
        </div>
        <CollapsibleContent className="plugin-body">{children}</CollapsibleContent>
      </Collapsible>
    </RowContext.Provider>
  );
}

/** A row's picker, on its line: the row's own choices. Picking one opens the row, so its new hint and options show. */
export function PluginPicker({
  name,
  value,
  disabled,
  look,
  onChange,
  children,
}: {
  name: string;
  value: string;
  disabled: boolean;
  /** Design boards only: draw the select as hovered or focused. */
  look?: "hover" | "focus";
  onChange?: (value: string) => void;
  children: React.ReactNode;
}) {
  const { setOpened } = usePluginsPane();
  const id = React.useContext(RowContext);
  return (
    <NativeSelect
      aria-label={name}
      className={
        look === "hover"
          ? "shrink-0 [&_select]:bg-input/80"
          : look === "focus"
            ? "shrink-0 [&_select]:border-ring [&_select]:ring-3 [&_select]:ring-ring/30"
            : "shrink-0"
      }
      value={value}
      disabled={disabled}
      onChange={(event) => {
        if (id) setOpened(id, true);
        onChange?.(event.currentTarget.value);
      }}
    >
      {children}
    </NativeSelect>
  );
}

// ---------------------------------------------------------------- the search field

/**
 * Plugins' search in the dialog's header, between the title and the close button, with its clear button once something is typed.
 * Only while Plugins is the section shown; the header of every other section is as it is.
 */
export function PluginSearchField({
  inputRef,
}: {
  inputRef: React.RefObject<HTMLInputElement | null>;
}) {
  const { query, setQuery, focused } = usePluginsPane();
  return (
    <div className="plugin-search">
      <InputGroup className={focused ? "h-7 border-ring ring-3 ring-ring/30" : "h-7"}>
        <InputGroupAddon>
          <Search aria-hidden="true" />
        </InputGroupAddon>
        <InputGroupInput
          ref={inputRef}
          type="search"
          aria-label="Search plugins"
          placeholder="Search plugins"
          value={query}
          onChange={(event) => setQuery(event.currentTarget.value)}
        />
        {query && (
          <InputGroupAddon align="inline-end">
            <InputGroupButton
              size="icon-xs"
              aria-label="Clear search"
              title="Clear"
              onClick={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
            >
              <X aria-hidden="true" />
            </InputGroupButton>
          </InputGroupAddon>
        )}
      </InputGroup>
    </div>
  );
}
