/**
 * What the agent reads: a page's accessibility tree as numbered text (the format spike C0 locked, docs/browser-c0-spike.md), the refs
 * that name its elements, the delta after a same-page action, and the paging of a long page. Electron and CDP are never imported here:
 * the tree comes in as plain data (AxCapture), so the renderer runs under plain node against trees recorded from the real Electron
 * (test/fixtures/ax, see scripts/capture-ax.mjs).
 *
 * Page text must never look like text the host wrote. Every string taken from the page goes through the engine's helpers before it
 * reaches a line: names and values as quoted JSON (quoteBrowserText), running text escaped (escapeBrowserText). The host's own refs
 * `[12 link "Pricing"]` are the only lines a reader can trust.
 */
import { saysPassword } from "./browser-page.ts";
import { escapeBrowserText, quoteBrowserText } from "@jai/plugin-api/browser-text";

/* ---------- The tree, as recorded ---------- */

export interface AxProperty {
  name: string;
  value?: { type?: string; value?: unknown };
}
/** One node of Accessibility.getFullAXTree, as far as the renderer reads it. */
export interface AxNode {
  nodeId: string;
  backendDOMNodeId?: number;
  parentId?: string;
  childIds?: string[];
  ignored?: boolean;
  role?: { value?: unknown };
  name?: { value?: unknown };
  value?: { value?: unknown };
  properties?: AxProperty[];
}
/** The tree of one frame, and how it joins the others. */
export interface AxFrame {
  /**
   * Names the document these nodes belong to, for refs: the debugging session, the frame and how many times the frame has navigated.
   * Backend node ids restart in a new renderer process and repeat across the processes of a page, so an id means something only
   * within one scope.
   */
  scope: string;
  /**
   * The frame's address as the browser's frame tree gives it (not the page's own claim), which link addresses are shortened against
   * and the frame's origin is read from. Empty when it could not be read.
   */
  url: string;
  /**
   * The element that holds the frame is sandboxed without `allow-same-origin`: the frame's document has an opaque origin. Only the
   * frame's own element is read; a frame inside such a frame is the same, and the renderer carries it down. A sandbox that comes from
   * the frame's response (a `Content-Security-Policy: sandbox` header) is not visible here and is a stated limit.
   */
  opaque?: boolean;
  nodes: AxNode[];
  /** backendDOMNodeId of an iframe element in this tree -> key of the frame inside it. */
  iframes: Record<string, string>;
  /** backendDOMNodeId -> the element's attributes (name, value, name, value ...) for the fields that may be passwords. */
  attributes: Record<string, string[]>;
  /**
   * backendDOMNodeId of the fields whose attributes could not be read (the node was gone by the time they were asked for). Missing
   * attributes are never evidence that a field is not a secret: such a field's value is not shown.
   */
  unchecked?: string[];
}
export interface AxCapture {
  root: string;
  frames: Record<string, AxFrame>;
  /** How many frames were left out because they could not be read (or lay beyond the limits): the page is partial. */
  unreadFrames?: number;
}

/* ---------- Refs ---------- */

/** Where a ref points: the document and the node in it. */
export interface RefTarget {
  scope: string;
  backendNodeId: number;
}

/**
 * The refs of one tab. A number names one node and is never given to another: the counter is never reset, not on navigation either
 * (a reset let an old `click 2` land on whatever became element 2 on the next page). A node is known by its scope and backend id.
 * A ref is "gone" when an earlier snapshot showed it and the latest does not.
 */
export function createRefTable(
  /** Where the next number comes from: shared by the tabs of a chat, so that a number of one tab is never a number of another. */
  numbers: { next: number } = { next: 1 },
  /** The fields seen as passwords, by frame and node: the tab's own, kept when another agent is given the tab. */
  passwords: Set<string> = new Set(),
) {
  const byKey = new Map<string, number>();
  const targets = new Map<number, RefTarget>();
  let live = new Set<number>();
  /** Password fields stay redacted for the life of the tab, even when a "show password" button turns them into plain text fields. */
  const field = (n: number) => {
    const target = targets.get(n);
    return target ? `${target.scope.split("|")[1] ?? ""}|${target.backendNodeId}` : "";
  };
  let last = 0;
  return {
    /** The ref of a node, new when it has none. */
    refFor(scope: string, backendNodeId: number): number {
      const key = `${scope}|${backendNodeId}`;
      let n = byKey.get(key);
      if (n === undefined) {
        n = last = numbers.next++;
        byKey.set(key, n);
        targets.set(n, { scope, backendNodeId });
      }
      return n;
    },
    /** Called with the refs of every snapshot taken: what is not among them is gone. */
    setLive(refs: Set<number>) {
      live = refs;
    },
    /** `unknown` for a number never issued, `gone` for one that is not on the page any more. */
    status(n: number): "live" | "gone" | "unknown" {
      if (!targets.has(n)) return "unknown";
      return live.has(n) ? "live" : "gone";
    },
    target: (n: number): RefTarget | undefined => targets.get(n),
    markPassword(n: number) {
      passwords.add(field(n));
    },
    isPassword: (n: number) => passwords.has(field(n)),
    issued: () => last,
  };
}
export type RefTable = ReturnType<typeof createRefTable>;

/* ---------- Tokens ---------- */

interface ElementProps {
  href?: string;
  disabled?: boolean;
  required?: boolean;
  checked?: boolean | "mixed";
  expanded?: boolean;
  selected?: boolean;
  value?: string;
  options?: string;
  password?: boolean;
  /** The field's attributes could not be read, so it may be a password: it is shown without a value and the actions refuse it. */
  unchecked?: boolean;
}
type Token =
  | { t: "text"; s: string }
  | { t: "img"; s: string }
  | { t: "el"; ref: number; role: string; name: string; p: ElementProps }
  | { t: "h"; l: number }
  | { t: "hEnd" }
  | { t: "li" }
  | { t: "lm"; role: string; name: string }
  | { t: "sep" }
  | { t: "br" }
  | { t: "frame"; name: string; origin?: string }
  | { t: "frameEnd" }
  | { t: "dlgS" }
  | { t: "dlgE" };

const INTERACTIVE = new Set([
  "button",
  "link",
  "checkbox",
  "radio",
  "switch",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "textbox",
  "searchbox",
  "combobox",
  "slider",
  "spinbutton",
  "treeitem",
  "DisclosureTriangle",
  "PopUpButton",
  "ComboBox",
  "TextField",
  "TextFieldWithComboBox",
  "ListBoxOption",
  "MenuListOption",
]);
const BLOCK = new Set([
  "paragraph",
  "article",
  "section",
  "region",
  "blockquote",
  "figure",
  "list",
  "table",
  "grid",
  "row",
  "listbox",
  "menu",
  "tablist",
  "tree",
  "group",
  "toolbar",
  "caption",
  "figcaption",
  "Section",
  "DescriptionList",
  "term",
  "definition",
  "pre",
  "status",
  "alert",
]);
const LANDMARK = new Set([
  "navigation",
  "main",
  "banner",
  "contentinfo",
  "complementary",
  "search",
  "form",
  "dialog",
  "alertdialog",
]);
const TRANSPARENT = new Set(["none", "generic", "GenericContainer", "presentation", "Unknown"]);
/** What a browser shows in place of a password's characters. */
const MASK = /^•+$/;
const MAX_DEPTH = 250;
const MAX_NODES = 400_000;
const MAX_OPTIONS = 12;
const MAX_HREF = 80;
const MAX_VALUE = 80;
const MAX_NAME = 100;

const property = (node: AxNode, name: string): unknown =>
  node.properties?.find((p) => p.name === name)?.value?.value;
const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** A link's address as short as it can be and still say where it goes: off-site as host and path, on-site as a path, the same page as its fragment. */
function shortHref(href: string, base: string): string | undefined {
  try {
    const url = new URL(href);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    const page = new URL(base);
    let short: string;
    if (url.origin !== page.origin) short = url.host + url.pathname + url.search;
    else if (url.pathname + url.search === page.pathname + page.search) short = url.hash || "#";
    else short = url.pathname + url.search;
    return short.length > MAX_HREF ? short.slice(0, MAX_HREF) + "…" : short;
  } catch {
    return undefined;
  }
}

/** Roles of an element that may take its text in a field inside it (browser-page.ts, TEXT_FIELD_OF). */
const WRAPPING_ROLES = new Set([
  "combobox",
  "searchbox",
  "textbox",
  "spinbutton",
  "ComboBox",
  "TextField",
  "SearchBox",
  "SpinButton",
]);

/** Whether a field holds a secret: a password input, a field the page says takes a password, or one the browser masks. */
function secretField(frame: AxFrame, node: AxNode): boolean {
  const attributes = frame.attributes[String(node.backendDOMNodeId)];
  if (attributes) {
    for (let i = 0; i + 1 < attributes.length; i += 2) {
      const name = attributes[i].toLowerCase();
      const said = attributes[i + 1];
      const value = said.toLowerCase();
      if (name === "type" && value.trim() === "password") return true;
      if (name === "autocomplete" && /(^|\s)(current|new)-password(\s|$)/.test(value)) return true;
      // A password the person typed and turned into plain text before an agent had the tab: the field says what it is.
      if ((name === "name" || name === "id") && saysPassword(said)) return true;
    }
  }
  return MASK.test(text(node.value?.value));
}

/** The longest host the marker of a frame shows: a longer one keeps its end (the part that says whose it is). */
const MAX_ORIGIN_HOST = 60;
/**
 * What a host written by the browser's URL parser can hold once its brackets are taken off: letters, digits, dots, dashes, colons and
 * underscores (a real host name may have one). Anything else the parser lets through (a ")" or a quote, say) is not shown as a host.
 */
const SAFE_HOST = /^[a-z0-9._:-]+$/;

/**
 * The origin of an address when it is an http or https one (`scheme://host:port`), else null. A `blob:` address has the origin of the
 * page that made it, which its address holds (`blob:https://host/id`): a blob of an opaque origin (`blob:null/id`) has none.
 */
function webOrigin(address: string): string | null {
  try {
    const url = new URL(address);
    if (url.protocol === "http:" || url.protocol === "https:") return url.origin;
    if (url.protocol === "blob:" && /^https?:\/\//.test(url.origin)) return url.origin;
    return null;
  } catch {
    return null;
  }
}

/**
 * What a frame's marker says about where its page came from, written by the host from the address the browser's frame tree gave
 * (never from page text): the host (and a port that is not the scheme's own) of an http or https frame whose origin is not the
 * page's, in its punycode form and cut from the front when it is long; and `sandboxed` for a frame with an opaque origin (the element
 * that holds it is sandboxed without `allow-same-origin`, or its address is a `data:` one). A frame of the page's own origin has no
 * marker, and neither has one without an address of its own (`about:srcdoc`, `about:blank`, `blob:`): it takes its creator's.
 */
export function frameOriginMarker(
  address: string,
  opaque: boolean,
  pageOrigin: string | null,
  inOtherProcess = false,
): string | undefined {
  const parts: string[] = [];
  const origin = webOrigin(address);
  // A frame in a process of its own whose address could not be read (its session's frame tree did not give one) is from somewhere,
  // and that is said: silence would read as the page's own. (Measured, Electron 45.5: the frame tree's `securityOrigin` is made from
  // the address, so it is `://` for `about:blank`, srcdoc and data: frames, in a process of its own as in the page's: it cannot tell.)
  if (!address && inOtherProcess) parts.push("unknown origin");
  if (origin && origin !== pageOrigin) {
    const url = new URL(origin);
    // An IPv6 address is written without its brackets (a "[" followed by digits reads as the start of a ref).
    const ipv6 = url.hostname.startsWith("[");
    const host = ipv6 ? url.hostname.slice(1, -1) : url.hostname;
    if (!SAFE_HOST.test(host)) parts.push("unknown origin");
    else {
      const shown = host.length > MAX_ORIGIN_HOST ? "…" + host.slice(1 - MAX_ORIGIN_HOST) : host;
      parts.push(url.port ? (ipv6 ? `${shown} port ${url.port}` : `${shown}:${url.port}`) : shown);
    }
  }
  let scheme = "";
  try {
    scheme = new URL(address).protocol;
  } catch {
    /* an address that does not parse has no scheme to read */
  }
  if (opaque || scheme === "data:") parts.push("sandboxed");
  return parts.length ? parts.join(" ") : undefined;
}

/** The tokens of a frame's tree (and, inline, the frames inside it), in reading order. */
function tokensOf(capture: AxCapture, refs: RefTable): Token[] {
  const out: Token[] = [];
  let budget = MAX_NODES;
  // The page's own origin, which a frame's marker is measured against.
  const pageOrigin = webOrigin(capture.frames[capture.root]?.url ?? "");
  const visitFrame = (key: string, depth: number, inheritedOpaque = false) => {
    let frame = capture.frames[key];
    if (!frame) return;
    // A frame inside a sandboxed frame is sandboxed too (the flags are inherited).
    const opaque = inheritedOpaque || Boolean(frame.opaque);
    const byId = new Map(frame.nodes.map((n) => [n.nodeId, n]));
    const unchecked = new Set(frame.unchecked ?? []);
    const kids = (n: AxNode) =>
      (n.childIds ?? []).map((id) => byId.get(id)).filter(Boolean) as AxNode[];
    const visit = (n: AxNode, level: number) => {
      if (budget-- <= 0 || level > MAX_DEPTH) return;
      const role = text(n.role?.value);
      const name = text(n.name?.value);
      if (n.ignored || TRANSPARENT.has(role)) {
        if (role === "generic" && !n.ignored && kids(n).length === 0 && name)
          out.push({ t: "text", s: name });
        for (const child of kids(n)) visit(child, level + 1);
        return;
      }
      if (role === "StaticText") {
        const s = name.replace(/\s+/g, " ").trim();
        if (s) out.push({ t: "text", s });
        return;
      }
      if (role === "InlineTextBox" || role === "ListMarker") return;
      if (role === "LineBreak") {
        out.push({ t: "br" });
        return;
      }
      if (INTERACTIVE.has(role) && n.backendDOMNodeId !== undefined) {
        const ref = refs.refFor(frame.scope, n.backendDOMNodeId);
        const p: ElementProps = {};
        const shown =
          role === "DisclosureTriangle" ? "button" : role === "PopUpButton" ? "combobox" : role;
        if (role === "link") {
          const url = text(property(n, "url"));
          const href = url ? shortHref(url, frame.url) : undefined;
          if (href) p.href = href;
        }
        if (property(n, "disabled")) p.disabled = true;
        if (property(n, "required")) p.required = true;
        const checked = property(n, "checked");
        if (checked === "true") p.checked = true;
        else if (checked === "mixed") p.checked = "mixed";
        const expanded = property(n, "expanded");
        if (expanded === true) p.expanded = true;
        else if (expanded === false) p.expanded = false;
        if (property(n, "selected") === true) p.selected = true;
        // A combobox, search box or text box drawn around an input takes its text in that input (type retargets to it), so a secret
        // field inside one makes the box a password too, before the page can turn the field into plain text.
        const inner: AxNode[] = [];
        if (WRAPPING_ROLES.has(role)) {
          const gather = (x: AxNode) => {
            for (const c of kids(x)) {
              inner.push(c);
              gather(c);
            }
          };
          gather(n);
        }
        if (secretField(frame, n) || inner.some((c) => secretField(frame, c))) {
          refs.markPassword(ref);
          p.password = true;
        } else if (refs.isPassword(ref)) p.password = true;
        // A field whose attributes could not be read may be a password: its value is not shown.
        else if (
          unchecked.has(String(n.backendDOMNodeId)) ||
          inner.some((c) => unchecked.has(String(c.backendDOMNodeId)))
        ) {
          p.unchecked = true;
        } else {
          const value = n.value?.value;
          if (value !== undefined && value !== "" && role !== "link" && role !== "button")
            p.value = String(value);
        }
        if (role === "combobox" || role === "PopUpButton") {
          const options: string[] = [];
          const collect = (x: AxNode) => {
            for (const c of kids(x)) {
              const r = text(c.role?.value);
              if (r === "option" || r === "MenuListOption" || r === "ListBoxOption")
                options.push(text(c.name?.value));
              else collect(c);
            }
          };
          collect(n);
          if (options.length)
            p.options =
              options.length > MAX_OPTIONS
                ? options.slice(0, MAX_OPTIONS).join("|") + `|…(${options.length})`
                : options.join("|");
        }
        out.push({ t: "el", ref, role: shown, name, p });
        return;
      }
      if (role === "heading") {
        out.push({ t: "br" });
        out.push({ t: "h", l: Number(property(n, "level")) || 2 });
        for (const child of kids(n)) visit(child, level + 1);
        out.push({ t: "hEnd" });
        return;
      }
      if (role === "listitem") {
        out.push({ t: "br" }, { t: "li" });
        for (const child of kids(n)) visit(child, level + 1);
        out.push({ t: "br" });
        return;
      }
      if (role === "image" || role === "img") {
        if (name) out.push({ t: "img", s: name });
        return;
      }
      if (["cell", "gridcell", "columnheader", "rowheader"].includes(role)) {
        out.push({ t: "sep" });
        for (const child of kids(n)) visit(child, level + 1);
        return;
      }
      if (role === "Iframe" || role === "iframe") {
        const inner =
          n.backendDOMNodeId === undefined ? undefined : frame.iframes[String(n.backendDOMNodeId)];
        const held = inner ? capture.frames[inner] : undefined;
        const origin = held
          ? frameOriginMarker(
              held.url,
              opaque || Boolean(held.opaque),
              pageOrigin,
              held.scope.split("|")[0] !== "",
            )
          : undefined;
        out.push({ t: "frame", name, ...(origin ? { origin } : {}) });
        if (inner && depth < 4) visitFrame(inner, depth + 1, opaque);
        out.push({ t: "frameEnd" });
        return;
      }
      if (LANDMARK.has(role)) {
        const dialog = role === "dialog" || role === "alertdialog";
        out.push({ t: "br" });
        if (dialog) out.push({ t: "dlgS" });
        out.push({ t: "lm", role, name });
        for (const child of kids(n)) visit(child, level + 1);
        out.push({ t: "br" });
        if (dialog) out.push({ t: "dlgE" });
        return;
      }
      const block = BLOCK.has(role) || role === "RootWebArea" || role === "WebArea";
      if (block) out.push({ t: "br" });
      for (const child of kids(n)) visit(child, level + 1);
      if (block) out.push({ t: "br" });
    };
    const root = frame.nodes.find((n) => !n.parentId) ?? frame.nodes[0];
    // The frame's address is on its root node when the recording did not carry it.
    if (root && !frame.url) frame = { ...frame, url: text(property(root, "url")) };
    if (root) visit(root, 0);
  };
  visitFrame(capture.root, 0);
  return out;
}

/**
 * Moves every dialog (which may nest) to the front: a page's cap must never hide the thing that is in the way. A dialog that sits in
 * a frame keeps the frames around it (`(iframe "Pay")`, outermost first) as its wrapper at the front, so the reader still sees whose
 * dialog it is and that its elements belong to that frame.
 */
function dialogsFirst(tokens: Token[]): Token[] {
  const front: Token[] = [];
  const rest: Token[] = [];
  /** The frames open around the token being read, outermost first. Only frames outside any dialog are counted: a dialog's own frames open and close inside it. */
  const around: Token[] = [];
  let depth = 0;
  for (const token of tokens) {
    if (depth === 0) {
      if (token.t === "frame") around.push(token);
      else if (token.t === "frameEnd") around.pop();
      else if (token.t === "dlgS") front.push(...around);
    }
    if (token.t === "dlgS") depth++;
    (depth > 0 ? front : rest).push(token);
    if (token.t === "dlgE" && depth > 0 && --depth === 0)
      for (let i = 0; i < around.length; i++) front.push({ t: "frameEnd" });
  }
  return front.length ? [...front, { t: "br" }, ...rest] : tokens;
}

/* ---------- Lines ---------- */

export interface SnapLine {
  text: string;
  /** The refs on the line, in order. */
  refs: number[];
}
export interface Snapshot {
  lines: SnapLine[];
  /** Every ref on the page, which is what "gone" is measured against. */
  refs: Set<number>;
  elements: number;
  /** Each ref as the host writes it in an outcome line, `[12 button "Send"]`: role and name only, the name quoted and cut. */
  labels: Map<number, string>;
  /** Each ref's name exactly as the page gave it (raw page data: whoever shows it cleans it). Absent for an element with no name. */
  names: Map<number, string>;
  /** The refs of fields whose attributes could not be read: they may be passwords. */
  unchecked: Set<number>;
  /** Frames the page has that this snapshot does not show. */
  unreadFrames: number;
}

function elementText(
  ref: number,
  role: string,
  name: string,
  p: ElementProps,
  showHref: boolean,
): string {
  let s = `[${ref} ${role}`;
  if (name) s += " " + quoteBrowserText(name, MAX_NAME);
  if (showHref && p.href) s += " " + quoteHref(p.href);
  if (p.password) s += " password";
  else if (p.value !== undefined && p.value !== "")
    s += " value=" + quoteBrowserText(p.value, MAX_VALUE);
  if (p.options) s += " options=" + quoteBrowserText(p.options, 160);
  if (p.checked === "mixed") s += " checked=mixed";
  else if (p.checked) s += " checked";
  if (p.selected) s += " selected";
  if (p.disabled) s += " disabled";
  if (p.required) s += " required";
  if (p.expanded !== undefined) s += p.expanded ? " expanded" : " collapsed";
  return s + "]";
}
/**
 * An address inside a ref: page-derived, so only printable ASCII goes through as it is. Everything else (spaces, brackets, a backslash,
 * line separators such as U+0085, zero-width and fullwidth characters, bidi overrides) is written as percent escapes. The address
 * is never decoded first: a fragment like #%EF%BC%BB99 stays as the page wrote it.
 */
export const quoteHref = (href: string) =>
  href.replace(/[^\x21-\x5a\x5e-\x7e]/gu, (c) => {
    try {
      return encodeURIComponent(c);
    } catch {
      return "%EF%BF%BD";
    }
  });

interface Piece {
  s: string;
  /** Written by the host (an element): never escaped. */
  host: boolean;
  ref?: number;
}

/** Tokens -> lines of text, with the refs each holds. Names and values are quoted, running text escaped, once per run of text. */
export function renderSnapshot(
  capture: AxCapture,
  refs: RefTable,
  options: { dialogsFirst?: boolean } = {},
): Snapshot {
  let tokens = tokensOf(capture, refs);
  if (options.dialogsFirst !== false) tokens = dialogsFirst(tokens);
  // A link's address is shown only where its name does not say where it goes: an empty name, a name used twice, an address off the site.
  const names = new Map<string, number>();
  for (const t of tokens)
    if (t.t === "el" && t.role === "link") names.set(t.name, (names.get(t.name) ?? 0) + 1);
  const lines: SnapLine[] = [];
  const seen = new Set<number>();
  const labels = new Map<number, string>();
  const refNames = new Map<number, string>();
  const unchecked = new Set<number>();
  let current: Piece[] = [];
  let prefix = "";
  const join = (pieces: Piece[]): string => {
    let out = "";
    let run: string[] = [];
    const flushRun = () => {
      if (!run.length) return;
      let merged = "";
      for (const part of run)
        merged =
          merged === ""
            ? part
            : /^[,.;:!?)%]/.test(part) || /[([]$/.test(merged)
              ? merged + part
              : merged + " " + part;
      // A run that starts the line (nothing before it, no "- " or "# " prefix) could be taken for a marker the host wrote, and its
      // "(" is escaped; after an element, other text or a prefix it is ordinary text ("(2020)", "(opens in a new tab)").
      const escaped = escapeBrowserText(merged, { continuesLine: out !== "" || prefix !== "" });
      out = out === "" ? escaped : joinText(out, escaped);
      run = [];
    };
    for (const piece of pieces) {
      if (piece.host) {
        flushRun();
        out = out === "" ? piece.s : joinText(out, piece.s);
      } else run.push(piece.s);
    }
    flushRun();
    return out;
  };
  const joinText = (a: string, b: string) =>
    /^[,.;:!?)%]/.test(b) || /[([]$/.test(a) ? a + b : a + " " + b;
  const flush = () => {
    const line = join(current)
      .replace(/ \| \|/g, " |")
      .trim();
    if (line) {
      const text = prefix + line;
      if (lines.length === 0 || lines[lines.length - 1].text !== text)
        lines.push({
          text,
          refs: current.flatMap((p) => (p.ref !== undefined ? [p.ref] : [])),
        });
      prefix = "";
    }
    current = [];
  };
  for (const t of tokens) {
    switch (t.t) {
      case "text":
        current.push({ s: t.s, host: false });
        break;
      case "img":
        current.push({ s: `[img ${quoteBrowserText(t.s, 60)}]`, host: true });
        break;
      case "el": {
        seen.add(t.ref);
        labels.set(
          t.ref,
          `[${t.ref} ${t.role}${t.name ? " " + quoteBrowserText(t.name, 40) : ""}]`,
        );
        if (t.name) refNames.set(t.ref, t.name);
        if (t.p.unchecked) unchecked.add(t.ref);
        const showHref =
          Boolean(t.p.href) &&
          !(t.role === "link" && t.name && names.get(t.name) === 1 && /^[/#]/.test(t.p.href!));
        current.push({
          s: elementText(t.ref, t.role, t.name, t.p, showHref),
          host: true,
          ref: t.ref,
        });
        break;
      }
      case "h":
        flush();
        prefix = "#".repeat(Math.min(t.l, 6)) + " ";
        break;
      case "hEnd":
        flush();
        prefix = "";
        break;
      case "li":
        flush();
        prefix = "- ";
        break;
      case "lm":
        flush();
        current.push({
          s: `(${t.role}${t.name ? " " + quoteBrowserText(t.name, 40) : ""})`,
          host: true,
        });
        flush();
        break;
      case "sep":
        current.push({ s: "|", host: true });
        break;
      case "br":
        flush();
        break;
      case "frame":
        flush();
        current.push({
          s: `(iframe${t.name ? " " + quoteBrowserText(t.name, 40) : ""}${t.origin ? " " + t.origin : ""})`,
          host: true,
        });
        flush();
        break;
      case "frameEnd":
        flush();
        break;
    }
  }
  flush();
  return {
    lines,
    refs: seen,
    elements: seen.size,
    labels,
    names: refNames,
    unchecked,
    unreadFrames: capture.unreadFrames ?? 0,
  };
}

/* ---------- Delta ---------- */

const hash = (s: string) => {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return h;
};
/** An identity for each line: its first ref, or a hash of its text (the nth repeat of a text is a line of its own). */
function identities(lines: SnapLine[]): Map<string, SnapLine> {
  const counts = new Map<string, number>();
  const out = new Map<string, SnapLine>();
  for (const line of lines) {
    let id = line.refs.length ? "r" + line.refs[0] : "t" + hash(line.text);
    const count = (counts.get(id) ?? 0) + 1;
    counts.set(id, count);
    if (count > 1) id += "#" + count;
    out.set(id, line);
  }
  return out;
}
const refSegments = (line: string) =>
  new Map([...line.matchAll(/\[(\d+) [^\]\n]*\]/g)].map((m) => [m[1], m[0]]));
const withoutRefs = (line: string) => line.replace(/\[\d+ [^\]\n]*\]/g, "#");

export interface Delta {
  /** `+` added, `~` changed, and a final `- gone:` line; empty when nothing changed. */
  text: string;
  added: number;
  changed: number;
  removed: number;
}

/** What a same-page action changed: lines that are new, lines whose text changed, and the refs that are gone. */
export function diffSnapshots(prev: SnapLine[], next: SnapLine[]): Delta {
  const before = identities(prev);
  const after = identities(next);
  const out: string[] = [];
  let added = 0;
  let changed = 0;
  let previousText: string | null = null;
  let anchored = false;
  for (const [id, line] of after) {
    const old = before.get(id);
    if (!old) {
      if (!anchored) {
        out.push(`@ after ${quoteBrowserText(previousText ?? "(top)", 50)}`);
        anchored = true;
      }
      out.push("+ " + line.text);
      added++;
    } else if (old.text !== line.text) {
      anchored = false;
      // A line that holds several elements (a form row): show only the elements whose own text changed, when the words around them did not.
      const was = refSegments(old.text);
      const now = refSegments(line.text);
      const changedSegments = [...now].filter(([n, s]) => was.get(n) !== s).map((x) => x[1]);
      out.push(
        "~ " +
          (changedSegments.length &&
          withoutRefs(old.text) === withoutRefs(line.text) &&
          was.size === now.size
            ? changedSegments.join(" ")
            : line.text),
      );
      changed++;
    } else anchored = false;
    previousText = line.text;
  }
  const removed: number[] = [];
  for (const [id, line] of before) if (!after.has(id)) removed.push(...line.refs.slice(0, 1));
  if (removed.length)
    out.push(
      "- gone: " +
        removed.slice(0, 20).join(" ") +
        (removed.length > 20 ? ` …+${removed.length - 20}` : ""),
    );
  return { text: out.join("\n"), added, changed, removed: removed.length };
}

/* ---------- Pages ---------- */

/** Lines cut to `cap`, joined, and split into pages of at most `cap` characters (a page always holds at least one line). */
export function paginate(lines: SnapLine[], cap: number): string[] {
  const longest = Math.max(500, cap - 200);
  const pages: string[] = [];
  let page = "";
  for (const line of lines) {
    const text = line.text.length > longest ? line.text.slice(0, longest) + "…" : line.text;
    if (page && page.length + text.length + 1 > cap) {
      pages.push(page);
      page = "";
    }
    page += (page ? "\n" : "") + text;
  }
  if (page) pages.push(page);
  return pages;
}

/** The lines that hold `query`, case-insensitively, each cut to 300 characters; at most 40. */
export function searchLines(lines: SnapLine[], query: string): { hits: string[]; total: number } {
  const needle = query.toLowerCase();
  const all = lines.filter((l) => l.text.toLowerCase().includes(needle));
  return {
    hits: all.slice(0, 40).map((l) => (l.text.length > 300 ? l.text.slice(0, 300) + "…" : l.text)),
    total: all.length,
  };
}
