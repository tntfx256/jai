import {
  createContext,
  memo,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import ReactMarkdown, { defaultUrlTransform, type Components, type Options } from "react-markdown";
import remarkGfm from "remark-gfm";
import { splitFrontMatter } from "./frontMatter";
import { LinkMenu, LinkRouteContext } from "./LinkMenu";
import { MarkdownProperties } from "./MarkdownProperties";
import { dirOf, inlineImage, looksLikeImage, resolveInRoot } from "./markdownPaths";
import { safeHref } from "./links";

/** Where a Markdown file sits, and what its links can do: the chat, the folder, the file's own folder, and opening another file of the pane. */
type Where = {
  chatId: string;
  root: string;
  dir: string;
  open: (path: string) => void;
  base?: string;
};
const WhereContext = createContext<Where | null>(null);

/** How many local images one document may load; the rest show their text. Each is one read over IPC, up to the image cap. */
const imageBudget = 40;
const Budget = createContext<{ used: number }>({ used: 0 });

/** Addresses of images in the text are kept as data: images; a file: address is kept for the renderers below; the rest is filtered as react-markdown does. */
const urlTransform: NonNullable<Options["urlTransform"]> = (url) =>
  inlineImage(url) || /^file:/i.test(url) ? url : defaultUrlTransform(url);

/** A local image: read through the pane's own read call, shown as a blob of an <img>, never by its address. */
function LocalImage({ path, alt }: { path: string; alt: string }) {
  const where = useContext(WhereContext)!;
  const budget = useContext(Budget);
  const slot = useRef<number | null>(null);
  if (slot.current === null) slot.current = budget.used++;
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    if ((slot.current ?? 0) >= imageBudget) return;
    let url: string | null = null;
    let live = true;
    const read = where.base
      ? window.jai.readFilePath(`${where.base}/${path}`, where.chatId)
      : window.jai.readFile(where.chatId, path);
    void read.then((answer) => {
      if (!live || !answer.ok || answer.kind !== "image" || !answer.bytes || !answer.mime) return;
      url = URL.createObjectURL(new Blob([answer.bytes as BlobPart], { type: answer.mime }));
      setSrc(url);
    });
    return () => {
      live = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [where.chatId, where.base, path]);
  return src ? <img src={src} alt={alt} /> : <>{alt}</>;
}

const components: Components = {
  img: function Image({ src, alt }) {
    const where = useContext(WhereContext);
    const text = alt ?? "";
    if (typeof src !== "string" || !where) return <>{text}</>;
    if (inlineImage(src)) return <img src={src} alt={text} />;
    const path = resolveInRoot(src, where.dir, where.root);
    return path && looksLikeImage(path) ? <LocalImage path={path} alt={text} /> : <>{text}</>;
  },
  a: function Link({ children, href }) {
    const where = useContext(WhereContext);
    const route = useContext(LinkRouteContext);
    const safe = safeHref(href);
    if (safe)
      return (
        <LinkMenu target={{ kind: "link", href: safe }} onOpen={() => route.open(safe)}>
          <a
            href={safe}
            title={safe}
            onClick={(event) => {
              event.preventDefault();
              route.open(safe);
            }}
          >
            {children}
          </a>
        </LinkMenu>
      );
    const path = href && where ? resolveInRoot(href, where.dir, where.root) : null;
    if (!path || !where) return <>{children}</>;
    return (
      <a
        href="#"
        title={path}
        onClick={(event) => {
          event.preventDefault();
          where.open(path);
        }}
      >
        {children}
      </a>
    );
  },
  table: ({ children, node: _node, ...props }) => (
    <div className="fp-md-table" tabIndex={0}>
      <table {...props}>{children}</table>
    </div>
  ),
};
const plugins = [remarkGfm];

/**
 * A Markdown file, rendered. No raw HTML, no web images (nothing is fetched), links to the web through the app's link route and links to
 * other files of the folder inside the pane. It is drawn with the same styles as a chat reply. Its front matter, if any, is drawn as
 * properties above it (MarkdownProperties.tsx).
 */
export const FilesMarkdown = memo(function FilesMarkdown({
  text,
  chatId,
  root,
  path,
  onOpenFile,
  base,
}: {
  text: string;
  chatId: string;
  root: string;
  /** The file's path relative to the folder. */
  path: string;
  onOpenFile: (path: string) => void;
  /** For a file outside the chat's folder: its own folder, which its images are read from. */
  base?: string;
}): ReactNode {
  const where: Where = { chatId, root, base, dir: dirOf(path), open: onOpenFile };
  // One budget per drawn document: a new text or path starts it again.
  const [budget] = useState(() => ({ used: 0 }));
  budget.used = 0;
  const { front, body } = useMemo(() => splitFrontMatter(text), [text]);
  return (
    <WhereContext.Provider value={where}>
      <Budget.Provider value={budget}>
        <div className="fp-markdown ws-markdown">
          {front && <MarkdownProperties front={front} />}
          <ReactMarkdown
            skipHtml
            remarkPlugins={plugins}
            components={components}
            urlTransform={urlTransform}
          >
            {body}
          </ReactMarkdown>
        </div>
      </Budget.Provider>
    </WhereContext.Provider>
  );
});
