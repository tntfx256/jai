import type { ReactNode, RefObject } from "react";
import {
  ChevronLeft,
  ChevronRight,
  ChevronsDownUp,
  Ellipsis,
  File,
  FileCode,
  FileImage,
  FileText,
  Folder,
  FolderOpen,
  FolderSearch,
  LoaderCircle,
  PanelLeft,
  RotateCw,
  TriangleAlert,
  X,
} from "lucide-react";
import { Button } from "@jai/ui/components/ui/button";
import { FileTree, FileTreeItem, type GitStatus } from "@jai/ui/components/ui/file-tree";

/**
 * The Files pane of the inspector, drawn from props (docs/design/file-explorer.md). Read only. In the app a Headless Tree supplies the rows,
 * the keyboard and the open state, and the code view is CodeMirror; here they are fixed so that the design boards can draw every state.
 */

/** The status as a screen reader says it. The row shows it by colour alone. */
export const gitInfo: Record<GitStatus, { label: string }> = {
  added: { label: "added" },
  modified: { label: "modified" },
  deleted: { label: "deleted" },
  renamed: { label: "renamed" },
  untracked: { label: "untracked" },
  ignored: { label: "ignored" },
  conflicted: { label: "conflicted" },
};

export type FileEntry = {
  kind: "file" | "folder";
  path: string;
  name: string;
  depth: number;
  open?: boolean;
  git?: GitStatus;
  /** A folder's colour comes from what is inside it. */ inherited?: boolean;
  loading?: boolean;
  preview?: "hover" | "focus";
};
export type FileNote = { kind: "note"; depth: number; text: string; failed?: boolean };
export type FileRow = FileEntry | FileNote;

const codeExtensions = /\.(tsx?|jsx?|mjs|cjs|css|json|html|py|rs|go|swift|sh|ya?ml|toml|sql)$/i;

/** The icon of a row, by what it is. */
export function iconFor(name: string, kind: "file" | "folder", open?: boolean) {
  const common = { size: 14, "aria-hidden": true } as const;
  if (kind === "folder")
    return open ? (
      <FolderOpen {...common} className="text-muted-foreground" />
    ) : (
      <Folder {...common} className="text-muted-foreground" />
    );
  if (/\.(png|jpe?g|gif|webp|svg|bmp|ico)$/i.test(name)) return <FileImage {...common} />;
  if (/\.(md|markdown|txt|pdf)$/i.test(name)) return <FileText {...common} />;
  if (codeExtensions.test(name)) return <FileCode {...common} />;
  return <File {...common} />;
}

/** The rows of the tree, flat, as the tree pattern draws them. */
export function FilesTree({
  rows,
  selected,
  label,
}: {
  rows: FileRow[];
  selected?: string;
  label: string;
}) {
  return (
    <FileTree aria-label={label} className="fp-tree">
      {rows.map((row, index) => {
        if (row.kind === "note")
          return (
            <div
              key={"note" + index}
              role="none"
              className="fp-note"
              data-failed={row.failed || undefined}
              style={{ paddingLeft: 4 + row.depth * 12 + 36 }}
            >
              {row.failed && <TriangleAlert size={12} aria-hidden="true" />}
              {row.text}
            </div>
          );
        const git = row.git;
        const info = git ? gitInfo[git] : undefined;
        return (
          <FileTreeItem
            key={row.path}
            kind={row.kind}
            name={row.name}
            depth={row.depth}
            open={row.open}
            selected={row.path === selected}
            git={git ?? "none"}
            preview={row.preview}
            statusLabel={
              info ? (row.inherited ? `contains ${info.label} files` : info.label) : undefined
            }
            icon={iconFor(row.name, row.kind, row.open)}
            trailing={
              row.loading ? (
                <LoaderCircle
                  size={12}
                  aria-label="Loading"
                  className="fp-spin shrink-0 text-muted-foreground"
                />
              ) : undefined
            }
          />
        );
      })}
    </FileTree>
  );
}

/**
 * Shows or hides the tree beside a preview: the sidebar toggle's button and icon (SidebarToggle.tsx), at the start of the tree's header
 * or, with the tree hidden, of the preview's (docs/design/file-explorer.md, "Hiding the tree").
 */
export function TreeToggle({
  open,
  onToggle,
  preview,
}: {
  open: boolean;
  onToggle?: () => void;
  /** Design preview only: draws one of the button's states at rest. */ preview?: "hover" | "focus";
}) {
  const label = open ? "Hide File Tree" : "Show File Tree";
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      className="fp-tree-toggle"
      aria-label={label}
      aria-pressed={open}
      aria-keyshortcuts="Meta+Alt+B"
      title={`${label} (⌥⌘B)`}
      data-preview={preview}
      data-tree-toggle
      onClick={onToggle}
    >
      <PanelLeft size={14} aria-hidden="true" />
    </Button>
  );
}

export function FilesHeader({
  folder,
  path,
  leading,
  onRefresh,
  onCollapse,
}: {
  /** At the header's start, in place of the folder's icon: the tree's toggle. */ leading?: ReactNode;
  folder: string;
  path: string;
  onRefresh?: () => void;
  onCollapse?: () => void;
}) {
  return (
    <header className="fp-head">
      {leading ?? <FolderOpen size={14} aria-hidden="true" className="text-muted-foreground" />}
      <h3 title={path}>{folder}</h3>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label="Refresh"
        title="Refresh"
        onClick={onRefresh}
      >
        <RotateCw size={14} aria-hidden="true" />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label="Collapse all folders"
        title="Collapse all folders"
        onClick={onCollapse}
      >
        <ChevronsDownUp size={14} aria-hidden="true" />
      </Button>
    </header>
  );
}

/** The pane: the folder's name and the tree. `notice` is one line under the tree (colours unavailable, entries left out). */
export function FilesPane({
  folder,
  path,
  rows,
  selected,
  notice,
  empty,
  bare,
  leading,
}: {
  /** The tree's toggle, when the pane is wide enough to have one. */ leading?: ReactNode;
  folder: string;
  path: string;
  rows: FileRow[];
  selected?: string;
  notice?: ReactNode;
  /** What an empty folder says, in the place of the tree. */ empty?: string;
  /** Design preview only: the tree without its header. */ bare?: boolean;
}) {
  return (
    <div className="fp-pane">
      {!bare && <FilesHeader folder={folder} path={path} leading={leading} />}
      <div className="fp-scroll">
        {rows.length === 0 && empty ? (
          <p className="fp-note fp-empty-note">{empty}</p>
        ) : (
          <FilesTree rows={rows} selected={selected} label={`Files in ${folder || "the folder"}`} />
        )}
      </div>
      {notice && <p className="fp-foot">{notice}</p>}
    </div>
  );
}

/** What the pane says when there is no tree: no folder, a missing one, an empty one. */
export function FilesEmpty({
  title,
  detail,
  action,
  onAction,
}: {
  title: string;
  detail?: string;
  action?: string;
  onAction?: () => void;
}) {
  return (
    <div className="fp-empty">
      <FolderSearch size={28} aria-hidden="true" />
      <p className="fp-empty-title">{title}</p>
      {detail && <p className="fp-empty-detail">{detail}</p>}
      {action && (
        <Button type="button" variant="secondary" size="sm" onClick={onAction}>
          {action}
        </Button>
      )}
    </div>
  );
}

/** The tree hidden and no file open: a header with the toggle alone, and the way back to the tree. */
export function NoFileOpen({ leading, onShow }: { leading: ReactNode; onShow?: () => void }) {
  return (
    <>
      <header className="ws-agent-head fp-preview-head">{leading}</header>
      <div className="fp-preview-body">
        <FilesEmpty title="No file open" action="Show File Tree" onAction={onShow} />
      </div>
    </>
  );
}

/** The preview's header: the way back (the tree), the file's name, the controls. The handlers are the app's; the design boards draw it without. */
export function PreviewHeader({
  name,
  toggle,
  menuPreview,
  split,
  onBack,
  onClose,
  onToggle,
  menu,
  backRef,
  leading,
}: {
  /** Beside the tree's place only: the tree's toggle, before the name. */ leading?: ReactNode;
  name: string;
  /** Markdown only: which view is shown. */ toggle?: "preview" | "source";
  menuPreview?: boolean;
  /** Drawn beside the tree: no Back, the name is the title; Close lets go of the file. */ split?: boolean;
  onBack?: () => void;
  onClose?: () => void;
  onToggle?: (view: "preview" | "source") => void;
  /** The ⋯ menu; the design boards draw a plain button. */ menu?: ReactNode;
  backRef?: RefObject<HTMLButtonElement | null>;
}) {
  return (
    <header className="ws-agent-head fp-preview-head">
      {!split && (
        <nav className="ws-crumb" aria-label="Breadcrumb">
          <Button
            ref={backRef}
            type="button"
            variant="ghost"
            size="icon-sm"
            className="ws-crumb-back"
            aria-label="Back to files"
            title="Back to files"
            onClick={onBack}
          >
            <ChevronLeft size={16} aria-hidden="true" />
          </Button>
          <ol>
            <li>
              <button type="button" className="ws-crumb-link" onClick={onBack}>
                Files
              </button>
            </li>
            <li aria-hidden="true" className="fp-crumb-sep">
              <ChevronRight size={12} />
            </li>
            <li aria-current="page" title={name}>
              {name}
            </li>
          </ol>
        </nav>
      )}
      {split && leading}
      {split && (
        <h2 className="fp-title" title={name}>
          {name}
        </h2>
      )}
      {toggle && (
        <div role="group" aria-label="View" className="fp-toggle">
          <Button
            type="button"
            size="xs"
            variant={toggle === "preview" ? "secondary" : "ghost"}
            aria-pressed={toggle === "preview"}
            onClick={() => onToggle?.("preview")}
          >
            Preview
          </Button>
          <Button
            type="button"
            size="xs"
            variant={toggle === "source" ? "secondary" : "ghost"}
            aria-pressed={toggle === "source"}
            onClick={() => onToggle?.("source")}
          >
            Source
          </Button>
        </div>
      )}
      {menu ?? (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="More"
          title="More"
          data-preview={menuPreview ? "hover" : undefined}
        >
          <Ellipsis size={14} aria-hidden="true" />
        </Button>
      )}
      {split && (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Close"
          title="Close"
          onClick={onClose}
        >
          <X size={14} aria-hidden="true" />
        </Button>
      )}
    </header>
  );
}

const tokenPattern =
  /(\/\/.*$|\/\*.*?\*\/)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)|\b(import|from|export|type|const|let|function|return|if|else|new|as|true|false|null)\b|\b(\d+)\b/g;

/** Design only: a small tokenizer so the boards can draw colours. The app uses CodeMirror's own. */
function tokens(line: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const match of line.matchAll(tokenPattern)) {
    if (match.index > last) out.push(line.slice(last, match.index));
    const [text, comment, string, keyword] = match;
    out.push(
      <span
        key={match.index}
        className={
          comment ? "tok-comment" : string ? "tok-string" : keyword ? "tok-keyword" : "tok-number"
        }
      >
        {text}
      </span>,
    );
    last = match.index + text.length;
  }
  if (last < line.length) out.push(line.slice(last));
  return out;
}

/** Numbered lines, read only. `cut` marks a line shown to its first 10,000 characters. */
export function CodeBody({
  lines,
  cut,
  selected,
  action,
}: {
  lines: string[];
  cut?: number;
  /** Design preview only: the first and last line of a selection, and what floats at its end. */
  selected?: [number, number];
  action?: ReactNode;
}) {
  return (
    <div className="fp-code" role="region" aria-label="File contents" tabIndex={0}>
      {lines.map((line, index) => (
        <div
          className="fp-line"
          key={index}
          data-selected={
            (selected && index + 1 >= selected[0] && index + 1 <= selected[1]) || undefined
          }
        >
          <span className="fp-gutter" aria-hidden="true">
            {index + 1}
          </span>
          <code>
            {tokens(line)}
            {cut === index && <span className="fp-cut"> … line cut at 10,000 characters</span>}
          </code>
          {selected?.[1] === index + 1 && <span className="ref-anchor">{action}</span>}
        </div>
      ))}
    </div>
  );
}

const checker = "fp-image-board";

/** An image, fitted to the pane. The source is a blob made from the bytes the main process sent; nothing is drawn by the file itself. */
export function ImageBody({ src, alt }: { src: string; alt: string }) {
  return (
    <div className={checker}>
      <img src={src} alt={alt} />
    </div>
  );
}

/** One page of a PDF, drawn as a still: bars for the lines. */
export function PdfPageStill({ number, total }: { number: number; total: number }) {
  return (
    <figure className="fp-page">
      <div className="fp-sheet" aria-hidden="true">
        <i style={{ width: "48%", height: 7 }} />
        <i style={{ width: "90%" }} />
        <i style={{ width: "84%" }} />
        <i style={{ width: "88%" }} />
        <i style={{ width: "62%" }} />
        <i className="fp-gap" />
        <i style={{ width: "90%" }} />
        <i style={{ width: "76%" }} />
        <i style={{ width: "86%" }} />
        <i style={{ width: "40%" }} />
      </div>
      <figcaption>
        Page {number} of {total}
      </figcaption>
    </figure>
  );
}

export function PdfBody({ pages, total }: { pages: number[]; total: number }) {
  return (
    <div className="fp-pdf" role="region" aria-label="PDF pages" tabIndex={0}>
      {pages.map((number) => (
        <PdfPageStill key={number} number={number} total={total} />
      ))}
    </div>
  );
}

/** A file that cannot be shown: what it is, why, and what can be done with it. */
export function NoPreview({
  name,
  size,
  reason,
  open,
  onOpen,
  onReveal,
}: {
  onOpen?: () => void;
  onReveal?: () => void;
  name: string;
  size: string;
  reason: string;
  /** The existing Open call applies only to some files; Reveal always does. */ open: boolean;
}) {
  return (
    <div className="fp-nopreview">
      <File size={32} aria-hidden="true" />
      <p className="fp-empty-title" title={name}>
        {name}
      </p>
      <p className="fp-empty-detail">
        {size} · {reason}
      </p>
      <div className="fp-actions">
        {open && (
          <Button type="button" variant="secondary" size="sm" onClick={onOpen}>
            Open
          </Button>
        )}
        <Button type="button" variant="secondary" size="sm" onClick={onReveal}>
          Show in Finder
        </Button>
      </div>
    </div>
  );
}
