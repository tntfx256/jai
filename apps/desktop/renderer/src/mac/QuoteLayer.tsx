import * as React from "react";
import { createPortal } from "react-dom";
import { REF_LIMITS, type QuoteFrom } from "@jai/plugin-api/refs";
import { peekChunk } from "./chunks";
import { addRef, newRefId } from "./refStore";
import { QuoteDialog, SelectionBar } from "./Refs";

/** A selection that can be quoted. */
export type Quotable = { text: string; from: QuoteFrom; code: boolean };
export type Describe = (range: Range, root: HTMLElement) => Quotable | null;

const fit = (text: string) =>
  text.length > REF_LIMITS.quote ? `${text.slice(0, REF_LIMITS.quote - 1)}…` : text;

const element = (node: Node) => (node instanceof Element ? node : node.parentElement);

/** A selection in the transcript: inside one message, or across several. */
export const describeMessages: Describe = (range) => {
  const text = range.toString().trim();
  const start = element(range.startContainer);
  const end = element(range.endContainer);
  const first = start?.closest<HTMLElement>("[data-quote-role]");
  const last = end?.closest<HTMLElement>("[data-quote-role]");
  if (!text || !first || !last) return null;
  const who = first !== last ? "both" : first.dataset.quoteRole === "user" ? "user" : "assistant";
  return {
    // The selection's own text, which keeps the lines a range's text loses between blocks.
    text: fit(first.ownerDocument.getSelection()?.toString().trim() || text),
    from: { type: "message", who },
    code: Boolean(start?.closest("pre") && end?.closest("pre")),
  };
};

/** A selection in a file's preview: lines of code keep their numbers, rendered text has none. */
export const describeFile =
  (path: string): Describe =>
  (range, root) => {
    const editor = root.querySelector<HTMLElement>(".cm-editor");
    const cm = editor?.contains(range.startContainer) ? peekChunk("codemirror") : undefined;
    const view = editor && cm ? cm.EditorView.findFromDOM(editor) : null;
    if (view) {
      const from = view.posAtDOM(range.startContainer, range.startOffset);
      const to = view.posAtDOM(range.endContainer, range.endOffset);
      const text = view.state.sliceDoc(from, to);
      if (!text.trim()) return null;
      const line = (at: number) => view.state.doc.lineAt(at).number;
      return {
        text: fit(text.replace(/\n+$/, "")),
        // A selection that ends at the start of a line does not take that line.
        from: { type: "file", path, lines: [line(from), line(Math.max(from, to - 1))] },
        code: true,
      };
    }
    const text = root.ownerDocument.getSelection()?.toString().trim();
    return text ? { text: fit(text), from: { type: "file", path }, code: false } : null;
  };

/**
 * Quote (docs/design/refs.md): a button at the end of a selection inside `root`, and the dialog it opens. What is added goes to the
 * chat's composer.
 */
export function QuoteLayer({
  chatId,
  root,
  describe,
}: {
  chatId: string;
  root: React.RefObject<HTMLElement | null>;
  describe: Describe;
}) {
  const [bar, setBar] = React.useState<{ x: number; y: number; quote: Quotable } | null>(null);
  const [quoting, setQuoting] = React.useState<Quotable | null>(null);
  const latest = React.useRef(describe);
  latest.current = describe;

  React.useEffect(() => {
    let pressed = false;
    const read = () => {
      const within = root.current;
      const selection = within?.ownerDocument.getSelection();
      if (!within || !selection || selection.isCollapsed || !selection.rangeCount)
        return setBar(null);
      const range = selection.getRangeAt(0);
      if (!within.contains(range.startContainer) || !within.contains(range.endContainer))
        return setBar(null);
      const quote = latest.current(range, within);
      if (!quote) return setBar(null);
      const rects = range.getClientRects?.();
      const end = rects?.[rects.length - 1] ?? range.getBoundingClientRect?.();
      setBar({ x: end?.right ?? 0, y: (end?.bottom ?? 0) + 6, quote });
    };
    const onBar = (event: Event) => Boolean((event.target as Element).closest?.(".ref-bar"));
    const down = (event: Event) => {
      if (onBar(event)) return;
      pressed = true;
      setBar(null);
    };
    // A drag is read when it ends, so the button does not run after the pointer.
    const up = (event: Event) => {
      pressed = false;
      if (!onBar(event)) setTimeout(read);
    };
    const changed = () => {
      if (!pressed) read();
    };
    document.addEventListener("mousedown", down, true);
    document.addEventListener("mouseup", up, true);
    document.addEventListener("selectionchange", changed);
    // A scroll, a reply that streams included, moves the button with the selection.
    document.addEventListener("scroll", changed, true);
    return () => {
      document.removeEventListener("mousedown", down, true);
      document.removeEventListener("mouseup", up, true);
      document.removeEventListener("selectionchange", changed);
      document.removeEventListener("scroll", changed, true);
    };
  }, [root]);

  return (
    <>
      {bar &&
        !quoting &&
        createPortal(
          <div
            className="ref-float"
            style={{ left: Math.max(90, Math.min(bar.x, window.innerWidth - 8)), top: bar.y }}
          >
            <SelectionBar
              onQuote={() => {
                setQuoting(bar.quote);
                setBar(null);
              }}
            />
          </div>,
          document.body,
        )}
      {quoting && (
        <QuoteDialog
          text={quoting.text}
          from={quoting.from}
          code={quoting.code}
          onCancel={() => setQuoting(null)}
          onAdd={(comment) => {
            addRef(chatId, {
              id: newRefId(),
              kind: "quote",
              text: quoting.text,
              from: quoting.from,
              ...(comment.trim() ? { comment } : {}),
            });
            setQuoting(null);
            document.getSelection()?.removeAllRanges();
          }}
        />
      )}
    </>
  );
}
