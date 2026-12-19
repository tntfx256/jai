import { Fragment, memo, useRef } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { safeHref } from "@jai/chat-state/links";
import { splitStreamingMarkdown } from "@jai/chat-state/streaming-markdown";
import { cn } from "@jai/ui/lib/utils";

/*
 * A reply's Markdown on the phone: the Mac's reader without its file, GitHub and browser routes (docs/mobile-step-3-plan.md, P4b).
 * A link the app may open (http, https, mailto: `safeHref`) is drawn as a link's text and does nothing yet: `openBrowser` is the sign-in
 * sheet, and opening a page waits for a native call of its own. Any other link, and a picture, is its text. A reply that is still
 * arriving is cut into blocks (`splitStreamingMarkdown`) and only the last is parsed again.
 */

const heading = "m-0 text-lg font-semibold";
const subheading = "m-0 text-base font-semibold";
const components: Components = {
  img: ({ alt }) => alt || null,
  a: ({ children, href }) => (
    <span
      className={cn(safeHref(href) && "text-primary underline underline-offset-2")}
      data-href={safeHref(href) ?? undefined}
    >
      {children}
    </span>
  ),
  p: ({ node: _node, ...p }) => <p {...p} className="m-0" />,
  ul: ({ node: _node, ...p }) => <ul {...p} className="m-0 list-disc ps-6" />,
  ol: ({ node: _node, ...p }) => <ol {...p} className="m-0 list-decimal ps-6" />,
  h1: ({ node: _node, ...p }) => <h3 {...p} className={heading} />,
  h2: ({ node: _node, ...p }) => <h3 {...p} className={heading} />,
  h3: ({ node: _node, ...p }) => <h4 {...p} className={subheading} />,
  h4: ({ node: _node, ...p }) => <h4 {...p} className={subheading} />,
  h5: ({ node: _node, ...p }) => <h4 {...p} className={subheading} />,
  h6: ({ node: _node, ...p }) => <h4 {...p} className={subheading} />,
  pre: ({ node: _node, ...p }) => (
    <pre
      {...p}
      className="m-0 overflow-x-auto rounded-xl bg-muted p-3 font-mono text-sm leading-snug whitespace-pre [&_code]:rounded-none [&_code]:bg-transparent [&_code]:p-0"
    />
  ),
  code: ({ node: _node, className, children, ...p }) => (
    <code {...p} className={cn(className ?? "rounded bg-muted px-1 py-0.5 font-mono text-[0.9em]")}>
      {children}
    </code>
  ),
  blockquote: ({ node: _node, ...p }) => (
    <blockquote {...p} className="m-0 border-s-2 ps-3 text-muted-foreground" />
  ),
  table: ({ children }) => (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-sm">{children}</table>
    </div>
  ),
  th: ({ node: _node, ...p }) => (
    <th {...p} className="border bg-muted px-2 py-1 text-start font-semibold" />
  ),
  td: ({ node: _node, ...p }) => <td {...p} className="border px-2 py-1 text-start align-top" />,
};

const plugins = [remarkGfm];
const urlTransform = defaultUrlTransform;

const Block = memo(function Block({ text }: { text: string }) {
  return (
    <ReactMarkdown
      skipHtml
      remarkPlugins={plugins}
      components={components}
      urlTransform={urlTransform}
    >
      {text}
    </ReactMarkdown>
  );
});

/** A reply's Markdown. `streaming`: it is still arriving. A reply drawn in blocks stays in blocks when it ends, so what is on screen is updated in place. */
export const PhoneMarkdown = memo(function PhoneMarkdown({
  content,
  streaming = false,
}: {
  content: string;
  streaming?: boolean;
}) {
  const wasBlocks = useRef(false);
  const blocks = streaming || wasBlocks.current ? splitStreamingMarkdown(content) : null;
  if (streaming && blocks) wasBlocks.current = true;
  return (
    <div
      className="flex flex-col gap-2 [overflow-wrap:anywhere]"
      data-streaming={streaming || undefined}
    >
      {blocks ? (
        blocks.map((text, index) => (
          <Fragment key={index}>
            <Block text={text} />
          </Fragment>
        ))
      ) : (
        <Block text={content} />
      )}
    </div>
  );
});
