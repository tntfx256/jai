import {
  createContext,
  Fragment,
  memo,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  type ReactNode,
  type Ref,
  type UIEventHandler,
  type ComponentProps,
} from "react";
import ReactMarkdown, { defaultUrlTransform, type Components, type Options } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkBreaks from "remark-breaks";
import { safeHref } from "./links";
import { GitHubRefLink } from "./GitHubRefLink";
import {
  ChatIdContext,
  LinkMenu,
  LinkRouteContext,
  OpenChatContext,
  PathRouteContext,
} from "./LinkMenu";
import { fileUrl, linkPath, pathCandidate, type PathTarget } from "./filePaths";
import { recheckPath, usePathTarget } from "./pathStatus";
import { parseGitHubUrl, remarkGitHubRefs } from "./githubRefs";
import { splitStreamingMarkdown } from "./streamingMarkdown";
import { Bubble, BubbleContent } from "@jai/ui/components/ui/bubble";
import { Message, MessageContent, MessageFooter } from "@jai/ui/components/ui/message";
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
  useMessageScroller,
} from "@jai/ui/components/ui/message-scroller";
import { cn } from "@jai/ui/lib/utils";
import { TranscriptAttachments, type TranscriptAttachment } from "./AttachmentUI";

type ChatTranscriptProps = {
  children: ReactNode;
  viewportRef?: Ref<HTMLDivElement>;
  onScroll?: UIEventHandler<HTMLDivElement>;
  /** Changes when the user sends a message; the transcript then jumps to the end and follows the reply. */
  followToken?: string;
  /**
   * A reply or an agent's work is being written. While the view follows its end the scrollbar is not drawn: the primitive hides it only
   * for the moment of each scroll, so it blinked with every piece that arrived.
   */
  live?: boolean;
  /**
   * Where the transcript is when it first has messages. `start` leaves it for the parent to place (it restores a saved position
   * afterwards); `end` puts it at the end and keeps it there while the messages settle to their sizes. The primitive scrolls there
   * again whenever this changes, so a parent decides it once for as long as the transcript is mounted.
   */
  defaultScrollPosition?: "start" | "end";
  /** Drawn in the viewport before the messages, so it scrolls with them (the control that shows earlier messages). */
  prependHeader?: ReactNode;
  /**
   * Whether the scroller keeps the first message on screen where it is when messages are added above it (default). Off, it leaves the
   * position alone, for an expansion that keeps something else in place.
   */
  preserveScrollOnPrepend?: boolean;
  /**
   * Whether the messages that are added to the transcript are read out by a screen reader (the transcript is a log). Off while earlier
   * messages are drawn above the first one, which is not news: the status region beside the control says what was shown.
   */
  announceAdditions?: boolean;
  /** Puts the transcript where it was left when it comes back on screen (a page kept mounted); gets the scroller's `scrollToStart`. */
  placeOnReveal?: (scrollToStart: (options?: { behavior?: "auto" | "smooth" }) => boolean) => void;
};

// Jumps to the end when the user sends a message, wherever they had scrolled to.
function FollowOnSend({ token }: { token?: string }) {
  const { scrollToEnd } = useMessageScroller();
  const previous = useRef(token);
  useEffect(() => {
    if (previous.current === token) return;
    previous.current = token;
    if (token) scrollToEnd({ behavior: "auto" });
  }, [token, scrollToEnd]);
  return null;
}

/**
 * A transcript kept mounted while another page is shown comes back with the scroller at its end whatever it was at (it goes there when
 * its effects run again), so the parent puts it where it was left. The first run, the mount, is the parent's own placing.
 * It is drawn after the scroller: its effect runs after the scroller's, which would undo it.
 */
function PlaceOnReveal({
  place,
}: {
  place?: (scrollToStart: (options?: { behavior?: "auto" | "smooth" }) => boolean) => void;
}) {
  const { scrollToStart } = useMessageScroller();
  const shown = useRef(false);
  const placing = useRef(place);
  placing.current = place;
  useLayoutEffect(() => {
    if (shown.current) placing.current?.(scrollToStart);
    shown.current = true;
  }, [scrollToStart]);
  return null;
}

export function ChatTranscript({
  children,
  viewportRef,
  onScroll,
  followToken,
  live = false,
  defaultScrollPosition = "start",
  prependHeader,
  preserveScrollOnPrepend = true,
  announceAdditions = true,
  placeOnReveal,
}: ChatTranscriptProps) {
  // The primitive follows the end only while the viewport sits at the end, and stops when the user
  // scrolls away. Saved positions survive because it scrolls to the start on mount and the parent
  // restores the active chat afterwards in a layout effect.
  return (
    <MessageScrollerProvider autoScroll defaultScrollPosition={defaultScrollPosition}>
      <FollowOnSend token={followToken} />
      <MessageScroller className="ws-transcript" data-live={live || undefined}>
        <MessageScrollerViewport
          ref={viewportRef}
          onScroll={onScroll}
          className="ws-messages"
          tabIndex={0}
          aria-label="Conversation messages"
          preserveScrollOnPrepend={preserveScrollOnPrepend}
        >
          {prependHeader}
          <MessageScrollerContent
            className="ws-transcript-content"
            aria-live={announceAdditions ? undefined : "off"}
          >
            {children}
          </MessageScrollerContent>
        </MessageScrollerViewport>
        <MessageScrollerButton className="ws-jump-latest" />
      </MessageScroller>
      <PlaceOnReveal place={placeOnReveal} />
    </MessageScrollerProvider>
  );
}

type ChatTranscriptItemProps = {
  id: string;
  user: boolean;
  queued?: boolean;
  footer?: ReactNode;
  attachments?: readonly TranscriptAttachment[];
  onPreviewAttachment?: (attachment: TranscriptAttachment, trigger: HTMLElement) => void;
  children?: ReactNode;
};

export function ChatTranscriptItem({
  id,
  user,
  queued,
  footer,
  attachments,
  onPreviewAttachment,
  children,
}: ChatTranscriptItemProps) {
  const hasAttachments = Boolean(attachments && attachments.length > 0);
  const hasText =
    children !== undefined && children !== null && children !== false && children !== "";
  const imageOnly = Boolean(
    user &&
    hasAttachments &&
    !hasText &&
    !queued &&
    attachments!.every((item) => item.kind === "image"),
  );

  return (
    <MessageScrollerItem messageId={id} className="ws-transcript-item">
      <Message
        align={user ? "end" : "start"}
        className={user ? "ws-message-user" : "ws-reply"}
        data-quote-role={user ? "user" : "assistant"}
      >
        <MessageContent>
          {user ? (
            <Bubble variant="secondary" align="end" className="ws-user-bubble">
              <BubbleContent
                className={cn("ws-user", queued && "ws-queued", imageOnly && "ws-user-media-only")}
              >
                {hasAttachments && (
                  <TranscriptAttachments
                    attachments={attachments!}
                    onPreview={onPreviewAttachment}
                    imageOnly={imageOnly}
                  />
                )}
                {hasText && (
                  <div className={hasAttachments ? "ws-user-text" : undefined}>{children}</div>
                )}
              </BubbleContent>
            </Bubble>
          ) : (
            children
          )}
          {footer && <MessageFooter className="ws-message-footer">{footer}</MessageFooter>}
        </MessageContent>
      </Message>
    </MessageScrollerItem>
  );
}

/** The repository (owner/name) that bare references such as #233 belong to in the chat being shown. */
export const GitHubRepoContext = createContext<string | null>(null);
const Streaming = createContext(false);
const SentMessage = createContext(false);

/** True inside a link: a path in a link's text stays plain code, since a link cannot hold a link. */
const InLink = createContext(false);
const InDeadLink = createContext(false);

/** A link to a file or folder that exists: a click shows it in the Files pane; right-click opens it elsewhere or copies its path. */
function PathAnchor({
  path,
  found,
  chatId,
  words = false,
  children,
}: {
  path: string;
  found: PathTarget;
  chatId: string | null;
  /** The link holds the model's words rather than code, so it is drawn as a link is. */
  words?: boolean;
  children: ReactNode;
}) {
  const route = useContext(PathRouteContext);
  const open = () => route(chatId, path);
  return (
    <LinkMenu
      target={{
        kind: "path",
        path,
        resolved: found.path,
        folder: found.kind === "directory",
        chatId,
      }}
      onOpen={open}
    >
      <a
        href={fileUrl(found.path)}
        className={cn("ws-file-link", words && "ws-file-words")}
        title={found.path}
        onClick={(event) => {
          event.preventDefault();
          open();
        }}
      >
        {children}
      </a>
    </LinkMenu>
  );
}

/** Code that names a file or folder which exists is a link to it. */
function FileCode({
  text,
  active,
  children,
  ...props
}: { text: string; active: boolean; children: ReactNode } & Record<string, unknown>) {
  const chatId = useContext(ChatIdContext);
  const path = pathCandidate(text);
  const found = usePathTarget(path, chatId, active);
  // A file made after the message was read becomes a link when the pointer reaches it.
  if (!path || !found)
    return (
      <code {...props} onMouseEnter={path ? () => recheckPath(chatId, path) : undefined}>
        {children}
      </code>
    );
  return (
    <PathAnchor path={path} found={found} chatId={chatId}>
      <code {...props}>{children}</code>
    </PathAnchor>
  );
}

/** The words of a Markdown node, to tell whether a link's text is its own path. */
const textOf = (node: unknown): string => {
  const item = node as { type?: string; value?: string; children?: unknown[] } | undefined;
  if (item?.type === "text") return item.value ?? "";
  return (item?.children ?? []).map(textOf).join("");
};

/**
 * A Markdown link to a local file (`file:` address, absolute or home path) is a link to the file as a path in code is, with the words
 * the model wrote. While it is not known whether the file exists the words are shown with the path on hover; when it does not exist the
 * path is written after them, so the address is never lost.
 */
function FileLink({
  path,
  label,
  active,
  children,
}: {
  path: string;
  label: string;
  active: boolean;
  children: ReactNode;
}) {
  const chatId = useContext(ChatIdContext);
  const found = usePathTarget(path, chatId, active);
  if (found)
    return (
      <PathAnchor path={path} found={found} chatId={chatId} words>
        {children}
      </PathAnchor>
    );
  const recheck = () => recheckPath(chatId, path);
  if (found === undefined)
    return (
      <span title={path} onMouseEnter={recheck}>
        {children}
      </span>
    );
  return (
    <span className="ws-file-missing" title={`Not found: ${path}`} onMouseEnter={recheck}>
      {label.trim() === path ? (
        children
      ) : (
        <>
          {children} (<code>{path}</code>)
        </>
      )}
    </span>
  );
}
/**
 * A table keeps its words whole while they fit. When they do not it says so on its box (`data-tight`, set by hand so nothing is rendered
 * again as a pane is dragged), and they break: the chat never scrolls sideways.
 */
function ChatTable({ children, ...props }: { children?: ReactNode } & Record<string, unknown>) {
  const box = useRef<HTMLDivElement>(null);
  const fit = () => {
    const wrap = box.current;
    const table = wrap?.querySelector("table");
    if (!wrap || !table) return;
    wrap.removeAttribute("data-tight");
    if (table.offsetWidth <= wrap.clientWidth) return;
    const columns = Math.max(1, ...Array.from(table.rows, (row) => row.cells.length));
    wrap.style.setProperty("--column", `${Math.floor((wrap.clientWidth - 1) / columns)}px`);
    wrap.style.removeProperty("--shrink");
    wrap.setAttribute("data-tight", "");
    // More columns than there is room for a letter each: the letters are smaller.
    for (const shrink of [0.75, 0.5, 0.35, 0.2]) {
      if (table.offsetWidth <= wrap.clientWidth) break;
      wrap.style.setProperty("--shrink", String(shrink));
    }
  };
  // As it is drawn (a table that is still arriving is drawn again for each piece), and when the chat's width changes: in the next frame,
  // since it may change the height of what is being watched.
  useLayoutEffect(fit, [children]);
  useEffect(() => {
    let frame = 0;
    let width = box.current!.clientWidth;
    const watch = new ResizeObserver(() => {
      if (box.current?.clientWidth === width) return;
      width = box.current?.clientWidth ?? 0;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(fit);
    });
    watch.observe(box.current!);
    return () => {
      cancelAnimationFrame(frame);
      watch.disconnect();
    };
  }, []);
  return (
    <div className="ws-table-wrap" ref={box}>
      <table {...props}>{children}</table>
    </div>
  );
}
function MarkdownLink({
  children,
  href,
  node,
  ...props
}: ComponentProps<"a"> & { node?: unknown }) {
  const safe = safeHref(href);
  const streaming = useContext(Streaming);
  const sent = useContext(SentMessage);
  const openChat = useContext(OpenChatContext);
  // A click goes where the app routes web links: the Browser pane when it can show the page, else the system browser.
  const { open: OpenLink } = useContext(LinkRouteContext);
  // A run's chat, as a schedule's chat names it: opens in the app, never in a browser.
  const chatLink = /^jai:chat\/([0-9a-f-]{36})$/.exec(href ?? "");
  if (chatLink)
    return (
      <InLink.Provider value={true}>
        <a
          href={href}
          className="ws-chat-link"
          onClick={(event) => {
            event.preventDefault();
            if (!streaming) openChat(chatLink[1]);
          }}
        >
          {children}
        </a>
      </InLink.Provider>
    );
  if (!safe) {
    const path = linkPath(href, sent);
    // Words of a link that goes nowhere: an address in code among them does not become a link of its own.
    if (!path) return <InDeadLink.Provider value={true}>{children}</InDeadLink.Provider>;
    return (
      <InLink.Provider value={true}>
        <FileLink path={path} label={textOf(node)} active={!streaming}>
          {children}
        </FileLink>
      </InLink.Provider>
    );
  }
  const bare = (props as Record<string, unknown>)["data-gh-bare"] === "true";
  if (!sent && (bare || parseGitHubUrl(safe)))
    return (
      <InLink.Provider value={true}>
        <GitHubRefLink href={safe} open={OpenLink} bare={bare} active={!streaming}>
          {children}
        </GitHubRefLink>
      </InLink.Provider>
    );
  return (
    <InLink.Provider value={true}>
      <LinkMenu target={{ kind: "link", href: safe }} onOpen={() => OpenLink(safe)}>
        <a
          href={safe}
          title={safe}
          onClick={(event) => {
            event.preventDefault();
            OpenLink(safe);
          }}
        >
          {children}
        </a>
      </LinkMenu>
    </InLink.Provider>
  );
}

/** A code span that is nothing but a web address. One holding a placeholder (`<port>`, `{id}`) is not an address to open. */
const codeUrl = (text: string): string | null =>
  /^https?:\/\/[^\s<>{}]+$/i.test(text) ? safeHref(text) : null;

// Defined once: a new components object or plugin list on every render makes react-markdown rebuild its pipeline.
const components: Components = {
  img: ({ alt }) => alt || null,
  table: ({ children, node: _node, ...props }) => <ChatTable {...props}>{children}</ChatTable>,
  a: MarkdownLink,
  code: function Code({ children, className, node: _node, ...props }) {
    const streaming = useContext(Streaming);
    const inLink = useContext(InLink);
    const inDeadLink = useContext(InDeadLink);
    const text =
      typeof children === "string"
        ? children
        : Array.isArray(children) && children.every((part) => typeof part === "string")
          ? children.join("")
          : null;
    // A fenced block carries a language class or a final newline; only an inline span can be a path.
    if (text === null || className || inLink || text.includes("\n"))
      return (
        <code className={className} {...props}>
          {children}
        </code>
      );
    // An address written as code is still a link, and keeps the code look.
    const url = inDeadLink ? null : codeUrl(text);
    if (url)
      return (
        <MarkdownLink href={url}>
          <code {...props} className="ws-url">
            {children}
          </code>
        </MarkdownLink>
      );
    return (
      <FileCode text={text} active={!streaming} {...props}>
        {children}
      </FileCode>
    );
  },
};
/** Keeps a file: address for the link renderer, which opens it as a path; every other address is filtered as react-markdown does. */
const urlTransform: NonNullable<Options["urlTransform"]> = (url) =>
  /^file:/i.test(url) || /^jai:chat\/[0-9a-f-]{36}$/.test(url) ? url : defaultUrlTransform(url);
const plain = [remarkGfm];
const sentPlugins = [remarkGfm, remarkBreaks];

type TreeNode = { type: string; tagName?: string; properties?: object; children?: TreeNode[] };
const setDirection = (node: TreeNode, dir: "auto" | "ltr") =>
  (node.properties = { ...node.properties, dir });
const codeLeftToRight = (node: TreeNode) => {
  if (node.tagName === "pre" || node.tagName === "code") setDirection(node, "ltr");
  node.children?.forEach(codeLeftToRight);
};
/** Each block reads in the direction of its own first letters, so Persian or Arabic starts from the right. Only the top-level blocks
 * say so: a child with its own `dir` is left out when its parent's direction is decided. Code is always left to right. */
const textDirection = () => (tree: TreeNode) => {
  for (const block of tree.children ?? [])
    if (block.type === "element") setDirection(block, "auto");
  codeLeftToRight(tree);
};
const directed = [textDirection];

/** Sent text is formatted for reading only. HTML is shown as text, and links
 * don't look up GitHub data just because the user pasted an address. */
export const SentMarkdown = memo(function SentMarkdown({ content }: { content: string }) {
  return (
    <div className="ws-markdown ws-sent-markdown">
      <SentMessage.Provider value={true}>
        <ReactMarkdown
          remarkPlugins={sentPlugins}
          rehypePlugins={directed}
          components={components}
          urlTransform={urlTransform}
        >
          {content}
        </ReactMarkdown>
      </SentMessage.Provider>
    </div>
  );
});

type Plugins = NonNullable<Options["remarkPlugins"]>;
const refPlugins = new Map<string, Plugins>();
const pluginsFor = (repo: string | null, streaming: boolean): Plugins => {
  // A message that is still arriving is not scanned for references: half a number must not look up issue 2 or 23.
  if (streaming) return plain;
  const key = repo ?? "";
  let list = refPlugins.get(key);
  if (!list) refPlugins.set(key, (list = [remarkGfm, [remarkGitHubRefs, { repo }]]));
  return list;
};

/** One block of a reply that was cut into blocks. It is drawn from its own text, so a block that did not change is skipped. */
const MarkdownBlock = memo(function MarkdownBlock({
  text,
  plugins,
}: {
  text: string;
  plugins: Plugins;
}) {
  return (
    <ReactMarkdown
      skipHtml
      remarkPlugins={plugins}
      rehypePlugins={directed}
      components={components}
      urlTransform={urlTransform}
    >
      {text}
    </ReactMarkdown>
  );
});

/**
 * Memoized: while one reply streams, the messages above it do not re-parse. And while the reply itself streams, it is cut into blocks
 * (streamingMarkdown.ts) and only the last is parsed again, drawn straight into the same container as the finished reply is, with the
 * line break between blocks that one parse puts there, so that it looks as it will when it is done.
 *
 * A reply that was drawn in blocks stays in blocks when it is done, with the plugins of a finished reply (the references to GitHub work
 * on one text at a time, so a block gives what one parse does). Its elements are then the ones on the page, and are updated in place:
 * what the person selected, a link's menu that is open or the focus on a link are not lost as the reply ends. A reply that is drawn
 * finished (one opened later) is one parse. `split={false}` draws a streaming reply as one parse, which is what the split is checked
 * against.
 */
export const ChatMarkdown = memo(function ChatMarkdown({
  content,
  streaming = false,
  split = true,
}: {
  content: string;
  streaming?: boolean;
  split?: boolean;
}) {
  const repo = useContext(GitHubRepoContext);
  const wasBlocks = useRef(false);
  const blocks = (streaming || wasBlocks.current) && split ? splitStreamingMarkdown(content) : null;
  if (streaming && blocks) wasBlocks.current = true;
  const plugins = pluginsFor(repo, streaming);
  return (
    <div className="ws-markdown" data-streaming={streaming || undefined}>
      <Streaming.Provider value={streaming}>
        {blocks ? (
          blocks.map((text, index) => (
            <Fragment key={index}>
              {index > 0 && "\n"}
              <MarkdownBlock text={text} plugins={plugins} />
            </Fragment>
          ))
        ) : (
          <ReactMarkdown
            skipHtml
            remarkPlugins={plugins}
            rehypePlugins={directed}
            components={components}
            urlTransform={urlTransform}
          >
            {content}
          </ReactMarkdown>
        )}
      </Streaming.Provider>
    </div>
  );
});
