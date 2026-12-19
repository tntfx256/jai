import { useEffect, useRef, useInsertionEffect, useState } from "react";
import { Button } from "@jai/ui/components/ui/button";
import type { EditorView } from "@codemirror/view";
import { loadChunk, type ChunkMap } from "./chunks";

type CodeMirrorChunk = ChunkMap["codemirror"];

let cachedStyles: {
  highlight: ReturnType<CodeMirrorChunk["HighlightStyle"]["define"]>;
  theme: ReturnType<CodeMirrorChunk["EditorView"]["theme"]>;
} | null = null;

function stylesFor(cm: CodeMirrorChunk) {
  if (cachedStyles) return cachedStyles;
  const { HighlightStyle, EditorView: View, tags } = cm;
  cachedStyles = {
    highlight: HighlightStyle.define([
      {
        tag: [tags.keyword, tags.modifier, tags.controlKeyword, tags.operatorKeyword],
        class: "tok-keyword",
      },
      { tag: [tags.string, tags.regexp, tags.special(tags.string)], class: "tok-string" },
      { tag: [tags.number, tags.bool, tags.null, tags.atom], class: "tok-number" },
      {
        tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment],
        class: "tok-comment",
      },
      {
        tag: [tags.function(tags.variableName), tags.function(tags.propertyName)],
        class: "tok-function",
      },
      { tag: [tags.typeName, tags.className, tags.namespace], class: "tok-type" },
      { tag: [tags.heading], class: "tok-heading" },
      { tag: [tags.link, tags.url], class: "tok-link" },
    ]),
    theme: View.theme({
      "&": { height: "100%", fontSize: "12px", color: "var(--fg)", backgroundColor: "transparent" },
      "&.cm-focused": {
        outline: "2px solid var(--accent)",
        outlineOffset: "-2px",
      },
      ".cm-scroller": { fontFamily: "var(--mono)", lineHeight: "1.55", overflow: "auto" },
      ".cm-content": { padding: "6px 0 10px" },
      ".cm-line": { padding: "0 16px 0 6px" },
      ".cm-gutters": { backgroundColor: "var(--card)", color: "var(--fg2)", border: "none" },
      ".cm-lineNumbers .cm-gutterElement": { padding: "0 8px 0 10px", minWidth: "32px" },
    }),
  };
  return cachedStyles;
}

/**
 * A file's text, read only, in CodeMirror: it draws only the lines in view, so a large file is not tens of thousands of rows. The text goes
 * in as the document, never as HTML. Colours come from the app's tokens through classes (`.tok-*` in styles/05-files-terminal.css), so both themes follow.
 */
export function CodeView({ text, name }: { text: string; name: string }) {
  const host = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // Kept while the pane is hidden, so that it is scrolled where it was: made again only for other text.
  const made = useRef<{ view: EditorView; text: string; name: string }>(undefined);
  useEffect(() => {
    let live = true;
    setFailed(false);
    void loadChunk("codemirror")
      .then((cm) => {
        if (!live || !host.current) return;
        if (made.current?.text === text && made.current.name === name) return;
        // The same file with other text (it was written while it is open): the changed part is replaced in the view that is there, so that
        // it stays scrolled where it was, and the selection with it. Not across the size where highlighting stops.
        const before = made.current;
        if (
          before &&
          before.name === name &&
          before.text.length <= cm.maxHighlightChars === text.length <= cm.maxHighlightChars
        ) {
          const next = cm.clipLongLines(text).text;
          const old = before.view.state.doc.toString();
          let from = 0;
          const most = Math.min(old.length, next.length);
          while (from < most && old.charCodeAt(from) === next.charCodeAt(from)) from++;
          let oldEnd = old.length;
          let newEnd = next.length;
          while (
            oldEnd > from &&
            newEnd > from &&
            old.charCodeAt(oldEnd - 1) === next.charCodeAt(newEnd - 1)
          ) {
            oldEnd--;
            newEnd--;
          }
          before.view.dispatch({ changes: { from, to: oldEnd, insert: next.slice(from, newEnd) } });
          made.current = { view: before.view, text, name };
          return;
        }
        made.current?.view.destroy();
        made.current = undefined;
        const { highlight, theme } = stylesFor(cm);
        const { text: shown } = cm.clipLongLines(text);
        const language = text.length <= cm.maxHighlightChars ? cm.languageFor(name) : null;
        const view = new cm.EditorView({
          parent: host.current,
          state: cm.EditorState.create({
            doc: shown,
            extensions: [
              cm.EditorState.readOnly.of(true),
              cm.EditorView.editable.of(false),
              cm.lineNumbers(),
              theme,
              cm.EditorView.contentAttributes.of({
                tabindex: "0",
                "aria-label": `Contents of ${name}`,
                "aria-readonly": "true",
              }),
              ...(language ? [language.support(), cm.syntaxHighlighting(highlight)] : []),
            ],
          }),
        });
        made.current = { view, text, name };
      })
      .catch(() => {
        if (live) setFailed(true);
      });
    return () => {
      live = false;
    };
  }, [text, name, attempt]);
  // An insertion effect is cleaned up when the view is taken down, not when it is only hidden.
  useInsertionEffect(
    () => () => {
      made.current?.view.destroy();
      made.current = undefined;
    },
    [],
  );
  return (
    <>
      <div className="fp-cm" ref={host} hidden={failed} />
      {failed && (
        <div className="fp-empty" role="alert">
          <span>Could not load the code preview.</span>
          <Button variant="outline" size="sm" onClick={() => setAttempt((n) => n + 1)}>
            Retry
          </Button>
        </div>
      )}
    </>
  );
}
