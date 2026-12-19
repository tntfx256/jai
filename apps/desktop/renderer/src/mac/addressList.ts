import * as React from "react";
import type { Suggestion } from "./BrowserPane";

/** The main process's address list: the pages visited that match what is typed, and the forgetting of one. */
export type HistoryAPI = {
  search(query: string): Promise<Suggestion[]>;
  remove(url: string): Promise<boolean>;
};

/** The longest query the main process takes (`MAX_QUERY` in browser-ipc.ts). */
const MAX_QUERY = 256;

/** The search engine the address field searches with: what it is called, and its address for a query. */
export const SEARCH_ENGINE = "Google";

/**
 * Typed text the field searches for, not an address: words with a space, or one word that is no host (no dot, no colon, no slash, and not
 * this Mac). The main process decides the same way (`normalizeAddress` refuses it, so `go` searches); a path or a file address is neither.
 */
/** Schemes whose text is an address whatever follows them: never searched for. */
const addressSchemes = new Set(
  "javascript vbscript data file about blob http https ftp mailto tel view-source chrome".split(
    " ",
  ),
);
export function isSearchText(text: string): boolean {
  const typed = text.trim();
  if (!typed || /^[/~]/.test(typed)) return false;
  // Something that starts with a scheme is an address ("mailto:x", "localhost:3000"), and so are words after a scheme that runs or
  // opens things ("javascript: …"). Words after a word and a colon ("Error: ENOENT", "note: buy milk") are words.
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(typed)?.[1]?.toLowerCase();
  if (scheme && (!/\s/.test(typed) || addressSchemes.has(scheme))) return false;
  if (/\s/.test(typed)) return true;
  return !/[.:/[]/.test(typed) && !/^localhost$/i.test(typed);
}

export type AddressRows = {
  rows: Suggestion[];
  /** What was typed, when it reads as a search: the list's first row searches for it, and `active` counts it as row 0. */
  search: string | null;
  /** The row the keyboard is on: its index, or -1 for the text as typed. */
  active: number;
  /** Whether the list is showing: there are rows, and it was not closed (Escape, Tab). Typing opens it again. */
  open: boolean;
  /** ↓ and ↑: through the rows, and through the text as typed between the last and the first. Opens a list that was closed. */
  move(direction: 1 | -1): void;
  close(): void;
  /** Forgets the row's address: it goes now, and the list is asked again, so a row that was left out comes in. */
  remove(index: number): void;
};

/**
 * The rows for the address being typed. `text` is the field's, or null while no address is being typed; `typed` says the person has
 * changed it since the edit began (the address a tab opens with is not a query: nothing is asked for it, and nothing listed). Each key asks
 * the main process, which matches in memory. Rows stay on screen between two keys, as a list does, but they are for the text they were asked
 * for: until the answer for the text now is in, no row is the keyboard's (the highlight is off at the keystroke, not when the answer comes),
 * ↓ does not walk into them, and Return opens what is typed. An answer for text that has been typed over since is dropped, and so is one
 * that was on its way when the list was closed or the edit ended. Without a `history` there is no list, and one that showed closes.
 */
export function useAddressRows(
  history: HistoryAPI | undefined,
  text: string | null,
  typed: boolean,
): AddressRows {
  // The rows, and the text they were asked for.
  const [answer, setAnswer] = React.useState<{ text: string; rows: Suggestion[] } | null>(null);
  const [active, setActive] = React.useState(-1);
  const [open, setOpen] = React.useState(false);
  const [refill, setRefill] = React.useState(0);
  const latest = React.useRef(0);
  // The answer that follows a removal keeps the highlight where it was; an answer for new text starts from the text.
  const keep = React.useRef(false);
  const lastText = React.useRef<string | null>(null);
  const wanted = history && text !== null && typed && text.trim() !== "" ? text : null;
  const rows = answer?.rows ?? [];
  const fresh = answer !== null && answer.text === wanted;
  // Words with a space are a search; one word is a search row only when no visited address matches it (Return searches either way).
  const search =
    wanted !== null &&
    isSearchText(wanted) &&
    (/\s/.test(wanted.trim()) || (fresh && rows.length === 0))
      ? wanted.trim()
      : null;
  const offset = search ? 1 : 0;
  const total = rows.length + offset;

  React.useEffect(() => {
    const mine = ++latest.current;
    if (lastText.current !== wanted) {
      keep.current = false;
      setActive(-1);
    }
    lastText.current = wanted;
    if (wanted === null || !history) {
      setAnswer(null);
      setActive(-1);
      setOpen(false);
      return;
    }
    // The main process takes at most 256 characters, and a long address that was pasted is matched by its first 256 anyway.
    void history.search(wanted.slice(0, MAX_QUERY)).then(
      (found) => {
        if (mine !== latest.current) return;
        const next = Array.isArray(found) ? found : [];
        // Read now: an updater runs later, after the flag has been put down.
        const stay = keep.current;
        keep.current = false;
        setAnswer({ text: wanted, rows: next });
        setActive((current) => (stay ? Math.min(current, next.length - 1) : -1));
        // The answer to a removal changes what is listed and not whether it is: a list that was closed meanwhile (Escape) stays closed.
        const searches = isSearchText(wanted) && (/\s/.test(wanted.trim()) || next.length === 0);
        setOpen((was) =>
          stay ? was && next.length + (searches ? 1 : 0) > 0 : next.length > 0 || searches,
        );
      },
      () => {
        if (mine !== latest.current) return;
        setAnswer(null);
        setActive(-1);
        setOpen(false);
      },
    );
  }, [history, wanted, refill]);

  const move = React.useCallback(
    (direction: 1 | -1) => {
      if (!open) {
        // Closed: ↓ brings the list back, asking again if its answer was dropped when it was closed.
        if (!fresh) {
          if (wanted !== null) setRefill((count) => count + 1);
        } else if (total > 0) setOpen(true);
        return;
      }
      if (!fresh) return;
      const slots = total + 1;
      setActive((current) => ((current + 1 + direction + slots) % slots) - 1);
    },
    [open, fresh, wanted, total],
  );
  const close = React.useCallback(() => {
    // An answer that is on its way is not wanted any more: the list comes back with the next key.
    latest.current++;
    setOpen(false);
    setActive(-1);
  }, []);
  const remove = React.useCallback(
    (at: number) => {
      // The search row is not a visited address: nothing to forget.
      const index = at - offset;
      const row = rows[index];
      if (!row || !history) return;
      keep.current = true;
      setAnswer((current) =>
        current ? { ...current, rows: current.rows.filter((_, at) => at !== index) } : current,
      );
      setActive((current) =>
        current > at ? current - 1 : current === at ? Math.min(at, total - 2) : current,
      );
      void history
        .remove(row.url)
        .catch(() => false)
        .then(() => setRefill((count) => count + 1));
    },
    [history, rows, offset, total],
  );

  return {
    rows,
    search,
    active: fresh ? active : -1,
    open: wanted !== null && open && total > 0,
    move,
    close,
    remove,
  };
}
