import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { asyncDataLoaderFeature, hotkeysCoreFeature, type ItemInstance } from "@headless-tree/core";
import { useTree } from "@headless-tree/react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  ClipboardPaste,
  Copy,
  Ellipsis,
  LoaderCircle,
  Scissors,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import { usePanelRef } from "react-resizable-panels";
import { Button } from "@jai/ui/components/ui/button";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@jai/ui/components/ui/resizable";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@jai/ui/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@jai/ui/components/ui/dropdown-menu";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@jai/ui/components/ui/alert-dialog";
import { useFileActions } from "./useFileActions";
import { FileTree, FileTreeItem } from "@jai/ui/components/ui/file-tree";
import { escapeBack } from "./escapeBack";
import { OVERLAY, isOpen } from "./overlays";
import { folderStatuses, statusOf, type GitMap } from "./fileGit";
import type { FileCode, GitAnswer, ReadAnswer } from "./filesApi";
import {
  FilesEmpty,
  FilesHeader,
  ImageBody,
  NoFileOpen,
  NoPreview,
  PreviewHeader,
  TreeToggle,
  gitInfo,
  iconFor,
} from "./FilesPane";
import { CodeView } from "./CodeView";
import { FilesMarkdown } from "./FilesMarkdown";
import { describeFile, QuoteLayer } from "./QuoteLayer";
import { addPathToContext } from "./refStore";
import { PdfPreview } from "./PdfPreview";
import { formatSize } from "./formatSize";
import { filesColumns, splitMin, treeChoice, treeMin, viewMin } from "./filesRules";
import { dirOf } from "./markdownPaths";
import { appLabel, openWith, useFileApps } from "./fileApps";
import { useOpenInBrowser } from "./LinkMenu";
import { FilesHtml, isHtml } from "./FilesHtml";
import type { Located } from "./filePaths";
import { baseName } from "@jai/plugin-api/refs";

/**
 * The Files pane of the inspector (docs/design/file-explorer.md, docs/file-explorer-plan.md): the chat's folder as a tree, lazily listed, windowed,
 * coloured by git status; picking a file shows it. File changes are explicit user actions. One Headless Tree holds the open folders and the keyboard; the same state draws the
 * pane.
 */

type Node = {
  id: string;
  name: string;
  kind: "file" | "folder" | "note";
  link?: boolean;
  failed?: boolean;
};

const rowHeight = 22;
const message = (code: FileCode) =>
  code === "gone"
    ? "This file is not there any more. Go back and refresh."
    : code === "unreadable"
      ? "This file could not be read."
      : "This file cannot be shown.";

const joinPath = (folder: string, relative: string) =>
  relative ? `${folder.replace(/\/+$/, "")}/${relative}` : folder;
/** `path` is from the chat's folder, or absolute for a file a link pointed at outside it. */
/** `seen`: the version the answer was read for, kept for an answer that has none (a file that exists but cannot be read). */
type Preview = { path: string; answer: ReadAnswer | null; seen?: string };
const outside = (path: string) => path.startsWith("/");
/** How often an open file is looked at for a change while the page is on screen, and how long a missing one is given before it is said to be gone. */
const PREVIEW_CHECK_MS = 2000;
const PREVIEW_GONE_MS = 300;

/** What the row's right-click menu is about. */
type Target = { path: string; folder: boolean };

export function FilesHost({
  chatId,
  folder,
  missing,
  onChooseFolder,
  onWide,
  onOpened,
  request,
  onRequestDone,
}: {
  chatId: string;
  /** The chat's working folder, or null. */
  folder: string | null;
  missing: boolean;
  onChooseFolder: () => void;
  /** Tells the frame the pane wants room: a preview is open (the pane widens, and never narrows). */
  onWide?: (wide: boolean) => void;
  /** A file was opened, by the person or a link: the pane may want room. Not said when a kept pane is shown again. */
  onOpened?: () => void;
  /** A file link that was clicked: shown once, then `onRequestDone`. */
  request?: Located | null;
  onRequestDone?: () => void;
}) {
  const usable = Boolean(folder) && !missing;
  const store = useRef(new Map<string, Node>());
  const rootName = folder ? baseName(folder) : "";
  useMemo(() => {
    store.current.set("", { id: "", name: rootName, kind: "folder" });
  }, [rootName]);
  const scrollTo = useRef<(index: number) => void>(() => {});
  const listScroll = useRef(0);
  const trashCancel = useRef<HTMLButtonElement>(null);
  const listFocus = useRef<HTMLDivElement>(null);

  // Git status: asked when the pane is shown and on Refresh, killed when the pane or the chat goes.
  const [git, setGit] = useState<GitMap | null>(null);
  const [gitNote, setGitNote] = useState<string | null>(null);
  // Every call waits on the main process's run, and each is one waiter there: leaving cancels as many times as there are calls in flight.
  const gitPending = useRef(0);
  const loadGit = useCallback(() => {
    if (!usable) return;
    gitPending.current++;
    void window.jai.gitStatus(chatId, { fresh: true }).then((answer: GitAnswer) => {
      gitPending.current = Math.max(0, gitPending.current - 1);
      if (answer.ok) {
        setGit(answer.status);
        setGitNote(null);
      } else {
        setGit(null);
        // Not a repository, no git, or cancelled: nothing is said. Too slow or too big: the tree stays and one line says why.
        setGitNote(
          answer.code === "too-slow" || answer.code === "too-big"
            ? "Git status took too long. Refresh to try again."
            : null,
        );
      }
    });
  }, [chatId, usable]);
  useEffect(() => {
    loadGit();
    return () => {
      for (let waiting = gitPending.current; waiting > 0; waiting--)
        void window.jai.cancelGitStatus(chatId);
    };
  }, [chatId, loadGit]);
  const folders = useMemo(() => (git ? folderStatuses(git) : {}), [git]);

  const [preview, setPreview] = useState<Preview | null>(null);
  const readSeq = useRef(0);
  // The file revealed from its preview in one column, where no preview is left to mark its row. Until the next file is opened.
  const [revealed, setRevealed] = useState<string>();
  const openFile = useCallback(
    (path: string) => {
      onOpened?.();
      const seq = ++readSeq.current;
      setRevealed(undefined);
      setPreview({ path, answer: null });
      const read = outside(path)
        ? window.jai.readFilePath(path, chatId, true)
        : window.jai.readFile(chatId, path);
      void read.then((answer) => {
        if (readSeq.current === seq) setPreview({ path, answer });
      });
    },
    [chatId, onOpened],
  );
  const previewRef = useRef(preview);
  previewRef.current = preview;
  /** Reads the open file again and puts the answer in its place, with nothing shown meanwhile: not an opening (no room asked, no reveal). */
  const reread = useCallback(
    async (path: string, seen?: string) => {
      const seq = readSeq.current;
      const answer = await (outside(path)
        ? window.jai.readFilePath(path, chatId)
        : window.jai.readFile(chatId, path));
      // Another file was opened, or the preview was left, while it was read.
      if (readSeq.current !== seq) return;
      setPreview((current) =>
        !current || current.path !== path
          ? current
          : // The same version: nothing to draw again (a page would load again, a PDF would be read again).
            current.answer?.ok && answer.ok && current.answer.stamp === answer.stamp
            ? current
            : // An answer that is no better than the one shown (still unreadable, still not there): nothing to draw again.
              current.answer &&
                !current.answer.ok &&
                !answer.ok &&
                current.answer.code === answer.code &&
                current.seen === seen
              ? current
              : { path, answer, seen },
      );
    },
    [chatId],
  );
  const checking = useRef(false);
  /**
   * Whether the file that is open is still the version shown: asked without reading it, and read again only when it is not (written,
   * replaced by a save that renames, deleted, or back). `force` reads it whatever (Refresh). A file written by an agent, or by an editor,
   * is then shown as it is now, where it was shown as it was when it was opened.
   */
  const checkPreview = useCallback(
    async (force = false) => {
      const shown = previewRef.current;
      if (!shown?.answer || checking.current) return;
      const { path } = shown;
      const ask = outside(path)
        ? () => window.jai.fileStampPath?.(path, chatId)
        : () => window.jai.fileStamp?.(chatId, path);
      checking.current = true;
      try {
        const asked = await ask();
        if (!asked || previewRef.current?.path !== path || !previewRef.current.answer) return;
        const shownNow = previewRef.current;
        const have = shownNow.answer?.ok ? shownNow.answer.stamp : (shownNow.seen ?? null);
        if (asked.ok) {
          if (force || asked.stamp !== have) await reread(path, asked.stamp);
        } else if (have !== null || force) {
          // A save that replaces the file leaves a moment with no file: it is looked at again before it is said to be gone.
          await new Promise((resolve) => setTimeout(resolve, PREVIEW_GONE_MS));
          if (previewRef.current?.path === path) await reread(path);
        }
      } finally {
        checking.current = false;
      }
    },
    [chatId, reread],
  );
  const previewPath = preview?.path;
  useEffect(() => {
    if (!previewPath) return;
    // Run again when a hidden pane is shown: what changed meanwhile is seen at once.
    void checkPreview();
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void checkPreview();
    }, PREVIEW_CHECK_MS);
    const focused = () => void checkPreview();
    window.addEventListener("focus", focused);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", focused);
    };
  }, [previewPath, checkPreview]);
  const wanted = Boolean(preview);
  useEffect(() => onWide?.(wanted), [wanted]);
  useEffect(() => () => onWide?.(false), []);

  const tree = useTree<Node>({
    rootItemId: "",
    // The store is the source of truth: an item's data is there as soon as its folder is listed, before the tree's own copy is.
    getItemName: (item) => store.current.get(item.getId())?.name ?? "",
    isItemFolder: (item) => store.current.get(item.getId())?.kind === "folder",
    createLoadingItemData: () => ({ id: "", name: "", kind: "file" as const }),
    onPrimaryAction: (item) => {
      const data = store.current.get(item.getId());
      if (data?.kind === "file") openFile(data.id);
    },
    scrollToItem: (item) => scrollTo.current(item.getItemMeta().index),
    dataLoader: {
      getItem: (id) => store.current.get(id) ?? { id, name: baseName(id), kind: "file" },
      getChildren: async (id) => {
        if (!usable) return [];
        const answer = await window.jai.listFiles(chatId, id);
        const prefix = id ? id + "/" : "";
        if (!answer.ok) {
          const note = `${prefix}\0error`;
          store.current.set(note, {
            id: note,
            name: "Could not read this folder. Refresh to try again.",
            kind: "note",
            failed: true,
          });
          return [note];
        }
        const ids = answer.entries.map((entry) => {
          const child = prefix + entry.name;
          store.current.set(child, {
            id: child,
            name: entry.name,
            kind: entry.kind,
            link: entry.link,
          });
          return child;
        });
        if (answer.more) {
          const note = `${prefix}\0more`;
          store.current.set(note, {
            id: note,
            name: "More than 5,000 entries. The rest are not listed.",
            kind: "note",
          });
          ids.push(note);
        }
        return ids;
      },
    },
    features: [asyncDataLoaderFeature, hotkeysCoreFeature],
  });

  const refresh = (affected: string[] = []) => {
    void checkPreview(true);
    const ids = new Set(["", ...affected]);
    for (const item of tree.getItems()) {
      if (item.isFolder() && item.isExpanded()) ids.add(item.getId());
    }
    for (const id of ids) void tree.getItemInstance(id).invalidateChildrenIds(true);
    loadGit();
  };
  const mutations = useFileActions(chatId, usable ? folder : null, (removed, destination) => {
    const inRemoved = (relative?: string) =>
      Boolean(removed && relative && (relative === removed || relative.startsWith(`${removed}/`)));
    if (inRemoved(previewRef.current?.path)) back();
    if (inRemoved(revealed)) setRevealed(undefined);
    if (removed && inRemoved(tree.getState().focusedItem ?? undefined)) {
      const id = tree.getState().focusedItem;
      const items = tree.getItems();
      const index = items.findIndex((item) => item.getId() === id);
      const surviving = (item: (typeof items)[number]) =>
        !inRemoved(item.getId()) && store.current.get(item.getId())?.kind !== "note";
      const next =
        items.slice(index + 1).find(surviving) ?? items.slice(0, index).reverse().find(surviving);
      if (next) next.setFocused();
      else tree.setState((state) => ({ ...state, focusedItem: null }));
      const list = listFocus.current;
      const active = document.activeElement;
      if (list?.getClientRects().length && (list.contains(active) || active === document.body)) {
        if (next) tree.updateDomFocus();
        else list.focus();
      }
    }
    refresh([
      ...(removed ? [dirOf(removed)] : []),
      ...(destination === undefined ? [] : [destination]),
    ]);
  });
  const collapseAll = () => {
    for (const item of tree.getItems()) if (item.isFolder() && item.isExpanded()) item.collapse();
  };
  // Leaving a preview also drops any read still on its way, so that it cannot bring the preview back.
  const back = () => {
    readSeq.current++;
    setPreview(null);
  };

  // A row brought into view (a folder link, or a preview's Reveal in File Tree): its parents are opened one after another (each has to be
  // listed first), and a folder is opened too.
  const revealRow = async (relative: string, kind: "file" | "folder", found?: () => void) => {
    const parts = relative.split("/").filter(Boolean);
    for (let depth = 1; depth <= parts.length; depth++) {
      const id = parts.slice(0, depth).join("/");
      const parent = parts.slice(0, depth - 1).join("/");
      await tree.loadChildrenIds(parent);
      // Made after its parent was listed (an agent's new folder): list it again. Still not there (the tree hides it): Finder has it.
      if (!store.current.has(id)) await tree.getItemInstance(parent).invalidateChildrenIds(true);
      if (!store.current.has(id))
        return void (kind === "folder"
          ? window.jai.openPath(chatId, absolute(relative))
          : window.jai.revealPath(chatId, absolute(relative)));
      if (kind === "file" && depth === parts.length) break;
      const item = tree.getItemInstance(id);
      item.expand();
      await tree.loadChildrenIds(id);
    }
    if (!parts.length) return;
    found?.();
    tree.rebuildTree();
    const item = tree.getItemInstance(parts.join("/"));
    item.setFocused();
    tree.updateDomFocus();
    void item.scrollTo();
  };
  useEffect(() => {
    if (!request) return;
    if (!request.folder) openFile(request.relative ?? request.path);
    else if (request.relative !== null && usable) {
      back();
      setHidden(false);
      void revealRow(request.relative, "folder");
    }
    onRequestDone?.();
  }, [request]);

  const absolute = (path: string) => (outside(path) || !folder ? path : joinPath(folder, path));
  const actions = {
    context: (path: string, kind: "file" | "folder") => void addPathToContext(chatId, path, kind),
    preview: (path: string) => openFile(path),
    full: absolute,
    open: (path: string) => void window.jai.openPath(chatId, absolute(path)),
    reveal: (path: string) => void window.jai.revealPath(chatId, absolute(path)),
    copy: (path: string) => void navigator.clipboard?.writeText(absolute(path)).catch(() => {}),
    copyRelative: (path: string) => void navigator.clipboard?.writeText(path).catch(() => {}),
  };

  // Wide enough for the tree and a preview side by side (the pane's own width, whatever set it: a dragged divider, or the room a preview asked for).
  const [hostNode, setHostNode] = useState<HTMLDivElement | null>(null);
  const [split, setSplit] = useState(false);
  useEffect(() => {
    if (!hostNode) return;
    setSplit(hostNode.clientWidth >= splitMin);
    // The change of layout is made a frame later, not inside the observer's own callback: a layout change there makes the browser report
    // "ResizeObserver loop completed with undelivered notifications".
    let frame = 0;
    const watch = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => setSplit(hostNode.clientWidth >= splitMin));
    });
    watch.observe(hostNode);
    return () => {
      cancelAnimationFrame(frame);
      watch.disconnect();
    };
  }, [hostNode]);

  // The tree's own width is the panel's; whether it shows is the person's choice, kept apart from any size the library reports.
  const treeSize = useTreeWidth();
  const treePanel = usePanelRef();
  const separator = useRef<HTMLDivElement>(null);
  const byKey = useRef(false);
  const wasSplit = useRef(false);
  const moveFocus = useRef(false);
  const [hidden, setHiddenState] = useState(treeChoice.hidden);
  // Another chat's pane may have hidden or shown the tree while this one was away.
  useEffect(() => setHiddenState(treeChoice.hidden()), []);
  // A tree hidden before this pane was made starts shut.
  const [startsShut] = useState(treeChoice.hidden);
  const columns = filesColumns(split, hidden, Boolean(preview));
  const setHidden = (next: boolean) => {
    if (next === treeChoice.hidden()) return;
    // Focus in a tree that goes, or on what brings it back, follows the toggle to its other place.
    const focused = document.activeElement;
    moveFocus.current = next
      ? Boolean(hostNode?.querySelector(".fp-split-tree")?.contains(focused))
      : Boolean(focused?.matches(".fp-split-view :is([data-tree-toggle], .fp-empty button)"));
    treeChoice.set(next);
    setHiddenState(next);
  };
  // At once while both columns are up. On entering them, a frame later: the group has to measure the panels first.
  useLayoutEffect(() => {
    if (!split) {
      wasSplit.current = false;
      return;
    }
    const apply = () => {
      const entered = !wasSplit.current;
      wasSplit.current = true;
      const panel = treePanel.current;
      if (!panel) return;
      if (hidden) panel.collapse();
      else if (entered || panel.isCollapsed()) panel.resize(treeSize.size());
    };
    if (wasSplit.current) return apply();
    const frame = requestAnimationFrame(apply);
    return () => cancelAnimationFrame(frame);
  }, [split, hidden]);
  useLayoutEffect(() => {
    if (!moveFocus.current) return;
    moveFocus.current = false;
    hostNode
      ?.querySelector<HTMLButtonElement>(`.fp-split-${hidden ? "view" : "tree"} [data-tree-toggle]`)
      ?.focus();
  }, [hidden]);
  // ⌥⌘B, by the key's place: Option changes the character it types. Only where there is a toggle to do the same.
  useEffect(() => {
    if (!usable || !columns.toggle) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.code !== "KeyB" || !event.metaKey || !event.altKey) return;
      if (event.ctrlKey || event.shiftKey || event.repeat) return;
      // Not behind a dialog: Settings, the new-chat sheet, Spotlight, a confirm.
      if (isOpen(OVERLAY.dialogContent, OVERLAY.alertContent, OVERLAY.sidebarDialog)) return;
      if (isOpen(OVERLAY.chatActionDialog)) return;
      event.preventDefault();
      setHidden(!treeChoice.hidden());
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  });
  const toggle = columns.toggle && (
    <TreeToggle open={!hidden} onToggle={() => setHidden(!hidden)} />
  );
  const previewParts = preview && (
    <PreviewBody
      chatId={chatId}
      root={folder ?? ""}
      onOpenFile={openFile}
      preview={preview}
      actions={actions}
      split={split && usable}
      leading={columns.toggle === "view" ? toggle : undefined}
      onBack={back}
      onClose={back}
      onRevealInTree={
        usable && !outside(preview.path)
          ? () =>
              // Only once the row is there: a file the tree does not list (.git) is shown in Finder, and the preview stays.
              void revealRow(preview.path, "file", () => {
                // One column has no room for both: the preview gives way to the tree.
                if (!split) {
                  back();
                  setRevealed(preview.path);
                }
                setHidden(false);
              })
          : undefined
      }
    />
  );
  // With no folder to list, a linked file is all there is to show; Back leaves it for the folder's own notice.
  if (!usable && previewParts)
    return (
      <div className="fp-pane" onKeyDown={escapeBack(back)}>
        {previewParts}
      </div>
    );

  if (!folder)
    return (
      <div className="fp-pane">
        <FilesEmpty
          title="No folder"
          detail="Choose a folder to see its files here."
          action="Choose Folder…"
          onAction={onChooseFolder}
        />
      </div>
    );
  if (missing)
    return (
      <div className="fp-pane">
        <FilesEmpty
          title="This folder is not there"
          detail={`${folder} could not be found.`}
          action="Choose Another Folder…"
          onAction={onChooseFolder}
        />
      </div>
    );

  const empty = tree.getItems().length === 0 && !tree.getItemInstance("").isLoading();
  const list = (
    <FilesList
      tree={tree}
      store={store}
      label={`Files in ${rootName}`}
      git={git}
      folders={folders}
      selected={preview?.path ?? revealed}
      scrollTo={scrollTo}
      remembered={listScroll}
      parent={listFocus}
      actions={actions}
      onRefresh={() => refresh()}
      mutations={mutations}
      empty={empty}
      chatId={chatId}
      absolute={absolute}
    />
  );
  const header = (
    <FilesHeader
      folder={rootName}
      path={folder}
      leading={columns.toggle === "tree" ? toggle : undefined}
      onRefresh={() => refresh()}
      onCollapse={collapseAll}
    />
  );
  const notice = gitNote && <p className="fp-foot">{gitNote}</p>;

  return (
    <div className="fp-host" ref={setHostNode}>
      {/* One shape at every width, so that crossing the split width (a dragged divider, or the room a preview asks for) does not
          remount the tree or the preview: both panels are always there, and styles/05-files-terminal.css leaves one when the pane is too narrow for both. */}
      <ResizablePanelGroup
        orientation="horizontal"
        className="fp-group"
        // The hidden tree's edge is only as wide as it is drawn: the library's usual 10px would reach the right sidebar's divider.
        resizeTargetMinimumSize={split && hidden ? hiddenEdgeTarget : undefined}
        data-split={split || undefined}
        data-tree-hidden={(split && hidden) || undefined}
        onLayoutChanged={(layout, meta) => {
          if (!split || !meta.isUserInteraction || !hostNode) return;
          // From the layout it reports: it is called before the panel is drawn at its new width.
          const pixels = Math.round(((layout.tree ?? 0) / 100) * hostNode.clientWidth);
          // Dragged shut, it comes back at its narrowest; shut from the keyboard, at the width it had.
          if (pixels > 0) treeSize.choose(pixels);
          else if (!byKey.current) treeSize.choose(treeMin);
          byKey.current = false;
          setHidden(pixels === 0);
        }}
      >
        <ResizablePanel
          id="tree"
          panelRef={treePanel}
          collapsible
          collapsedSize={0}
          defaultSize={startsShut ? 0 : treeSize.size()}
          minSize={treeMin}
          groupResizeBehavior={treeSize.chosen ? "preserve-pixel-size" : "preserve-relative-size"}
          onResize={(size) => {
            // While the edge is dragged, the toggle moves as the tree shuts. Every other change is the app's or the window's.
            if (split && separator.current?.getAttribute("data-separator") === "active")
              setHidden(size.inPixels === 0);
          }}
        >
          <div className="fp-pane fp-split-tree" hidden={!columns.tree}>
            {mutations.available ? (
              <ContextMenu>
                <ContextMenuTrigger render={<div />}>{header}</ContextMenuTrigger>
                <ContextMenuContent aria-label="Workspace folder actions">
                  <PasteFileItem target={null} mutations={mutations} />
                  <ContextMenuSeparator />
                  <ContextMenuItem onClick={() => refresh()}>Refresh</ContextMenuItem>
                </ContextMenuContent>
              </ContextMenu>
            ) : (
              header
            )}
            {list}
            {notice}
            {mutations.notice && (
              <p
                className="fp-foot fp-action-note"
                role={mutations.notice.error ? "alert" : "status"}
              >
                {mutations.notice.text}
              </p>
            )}
          </div>
        </ResizablePanel>
        {split && (
          <ResizableHandle
            className="fp-divider"
            aria-label="Resize file tree"
            elementRef={separator}
            disableDoubleClick
            onDoubleClick={() => {
              treeSize.choose(null);
              setHidden(false);
              treePanel.current?.resize("38%");
            }}
            onKeyDownCapture={(event) => {
              // Enter and Home shut the tree at once; an arrow passes its narrowest width on the way.
              byKey.current = event.key === "Enter" || event.key === "Home";
              // The library would open a tree that was made hidden at its narrowest; this brings it back at the width it had.
              if (!hidden || (event.key !== "Enter" && event.key !== "ArrowRight")) return;
              event.preventDefault();
              setHidden(false);
            }}
            onPointerDownCapture={() => (byKey.current = false)}
          />
        )}
        {/* Not clipped: with the tree hidden its content reaches back over the edge (styles/05-files-terminal.css). */}
        <ResizablePanel id="view" minSize={viewMin} style={{ overflow: "visible" }}>
          <div
            className="fp-pane fp-split-view"
            hidden={!columns.view}
            onKeyDown={escapeBack(back)}
          >
            {previewParts ??
              (split &&
                (hidden ? (
                  <NoFileOpen leading={toggle} onShow={() => setHidden(false)} />
                ) : (
                  <div className="fp-preview-body">
                    <FilesEmpty title="Pick a file" detail="It is shown here." />
                  </div>
                )))}
          </div>
        </ResizablePanel>
      </ResizablePanelGroup>
      <AlertDialog
        open={Boolean(mutations.confirm)}
        onOpenChange={(open) => {
          if (!open) mutations.cancelTrash();
        }}
      >
        {mutations.confirm && (
          <AlertDialogContent initialFocus={trashCancel}>
            <AlertDialogHeader>
              <AlertDialogTitle>
                Move “{baseName(mutations.confirm.target.path)}” to Trash?
              </AlertDialogTitle>
              <AlertDialogDescription className="break-all">
                “{rootName}/{mutations.confirm.target.path}”
                {mutations.confirm.target.folder ? " and everything inside it" : ""} will move to
                the Mac’s Trash.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel ref={trashCancel}>Cancel</AlertDialogCancel>
              <AlertDialogAction variant="destructive" onClick={() => void mutations.trash()}>
                Move to Trash
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        )}
      </AlertDialog>
    </div>
  );
}

const hiddenEdgeTarget = { fine: 4, coarse: 4 };

/** The tree's width as the person last dragged it, remembered; none until then, which is 38% of the pane. */
function useTreeWidth() {
  const [width, setWidth] = useState<number | null>(() => {
    try {
      const stored = Number(localStorage.getItem(widthKey));
      return stored > 0 ? stored : null;
    } catch {
      return null;
    }
  });
  const latest = useRef(width);
  return {
    chosen: width !== null,
    /** What a panel takes: pixels, or the layout's own share. */
    size: () => (latest.current === null ? "38%" : `${latest.current}px`),
    choose: (next: number | null) => {
      latest.current = next;
      setWidth(next);
      try {
        if (next === null) localStorage.removeItem(widthKey);
        else localStorage.setItem(widthKey, String(next));
      } catch {
        // Not remembered; the width still holds while the pane is open.
      }
    },
  };
}
const widthKey = "jai-files-tree-width";

type Actions = {
  context: (path: string, kind: "file" | "folder") => void;
  preview: (path: string) => void;
  /** The absolute path. */
  full: (path: string) => string;
  open: (path: string) => void;
  reveal: (path: string) => void;
  copy: (path: string) => void;
  copyRelative: (path: string) => void;
};

/** The ⋯ menu of a preview: Open With where macOS has apps for it, Show in Finder, Copy Path, and the path from the folder when it is in it. */
function FileMenu({
  path,
  chatId,
  full,
  actions,
  onRevealInTree,
}: {
  path: string;
  chatId: string;
  full: string;
  actions: Actions;
  /** Only for a file inside the folder. */
  onRevealInTree?: () => void;
}) {
  const [shown, setShown] = useState(false);
  const apps = useFileApps(chatId, shown ? full : null);
  const inBrowser = useOpenInBrowser(full);
  return (
    <DropdownMenu onOpenChange={setShown}>
      <DropdownMenuTrigger
        render={
          <Button type="button" variant="ghost" size="icon-sm" aria-label="More" title="More" />
        }
      >
        <Ellipsis size={14} aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-52" align="end">
        <DropdownMenuItem onClick={() => actions.context(path, "file")}>
          Add to Context
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        {(apps.length > 0 || inBrowser) && (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>Open With</DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="w-max">
              {inBrowser && <DropdownMenuItem onClick={inBrowser}>JAI Browser</DropdownMenuItem>}
              {apps.map((app) => (
                <DropdownMenuItem key={app.path} onClick={() => openWith(chatId, full, app)}>
                  {appLabel(app)}
                </DropdownMenuItem>
              ))}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
        {onRevealInTree && (
          <DropdownMenuItem onClick={onRevealInTree}>Reveal in File Tree</DropdownMenuItem>
        )}
        <DropdownMenuItem onClick={() => actions.reveal(path)}>Show in Finder</DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={() => actions.copy(path)}>Copy Path</DropdownMenuItem>
        {!outside(path) && (
          <DropdownMenuItem onClick={() => actions.copyRelative(path)}>
            Copy Relative Path
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A blob made from the bytes the main process sent; revoked when the preview changes. Never the file's own address. */
function BlobImage({ bytes, mime, name }: { bytes: Uint8Array; mime: string; name: string }) {
  // Made in the effect, not while drawing: a hidden pane lets its address go and takes a new one when it is shown again.
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    const next = URL.createObjectURL(new Blob([bytes as BlobPart], { type: mime }));
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [bytes, mime]);
  return url ? <ImageBody src={url} alt={name} /> : null;
}

/** Which view of a Markdown file the person last chose: Preview until they pick Source, and kept for the next file and the next launch. */
const viewKey = "jai-files-markdown-view";
const savedView = (): "preview" | "source" => {
  try {
    return localStorage.getItem(viewKey) === "source" ? "source" : "preview";
  } catch {
    return "preview";
  }
};

function PreviewBody({
  chatId,
  root,
  onOpenFile,
  preview,
  actions,
  split,
  leading,
  onBack,
  onClose,
  onRevealInTree,
}: {
  chatId: string;
  /** The chat's folder, for the images and links of a Markdown file. */
  root: string;
  onOpenFile: (path: string) => void;
  preview: Preview;
  actions: Actions;
  /** Drawn beside the tree: no Back, the name is the title. */
  split: boolean;
  /** The tree's toggle, while the tree is hidden. */
  leading?: ReactNode;
  onBack: () => void;
  onClose: () => void;
  onRevealInTree?: () => void;
}) {
  const quoteRoot = useRef<HTMLDivElement>(null);
  const { path, answer } = preview;
  // Kept the same from one draw to the next, so that the Markdown below is not parsed again.
  const openBeside = useCallback(
    (next: string) => onOpenFile(`${dirOf(path)}/${next}`),
    [onOpenFile, path],
  );
  const [view, setView] = useState(savedView);
  const choose = (next: "preview" | "source") => {
    setView(next);
    try {
      localStorage.setItem(viewKey, next);
    } catch {
      /* the choice is kept for this window only */
    }
  };
  const markdown = answer?.ok === true && answer.kind === "markdown";
  // Why the PDF open now cannot be shown, when the viewer has found out.
  // It is of the version that was shown: another one of the file (it was written meanwhile) is tried again.
  const [pdf, setPdf] = useState<{
    path: string;
    stamp?: string;
    failed?: "password" | "broken";
  } | null>(null);
  const pdfNow =
    pdf?.path === path && pdf.stamp === (answer?.ok ? answer.stamp : undefined) ? pdf : null;
  const name = baseName(path);
  // An HTML file is a page, whatever its size as text: Source is there only while it is small enough to read.
  const readable = answer?.ok === true && answer.kind === "text";
  const html = isHtml(name) && (readable || (answer?.ok === true && answer.reason === "too-large"));
  let body: ReactNode;
  if (!answer) body = <p className="fp-note fp-empty-note">Loading…</p>;
  else if (!answer.ok)
    body = (
      <NoPreview
        name={name}
        size=""
        reason={message(answer.code)}
        open={false}
        onReveal={() => actions.reveal(path)}
      />
    );
  else if (html && (view === "preview" || !readable))
    body = <FilesHtml chatId={chatId} path={path} name={name} version={answer} />;
  else if (answer.kind === "text" || answer.kind === "markdown") {
    body =
      answer.kind === "markdown" && view === "preview" ? (
        <FilesMarkdown
          text={answer.text ?? ""}
          chatId={chatId}
          // A file outside the chat's folder reads its images and links from its own folder.
          root={outside(path) ? dirOf(path) : root}
          base={outside(path) ? dirOf(path) : undefined}
          path={outside(path) ? name : path}
          onOpenFile={outside(path) ? openBeside : onOpenFile}
        />
      ) : (
        <CodeView text={answer.text ?? ""} name={name} />
      );
  } else if (answer.kind === "pdf" && answer.bytes && !pdfNow?.failed) {
    body = (
      <PdfPreview
        key={path}
        bytes={answer.bytes}
        onFailed={(failed) => setPdf({ path, stamp: answer.stamp, failed })}
      />
    );
  } else if (answer.kind === "pdf" && pdfNow?.failed) {
    body = (
      <NoPreview
        name={name}
        size={formatSize(answer.size)}
        reason={
          pdfNow.failed === "password"
            ? "This PDF is password protected."
            : "This PDF could not be read."
        }
        open={answer.open}
        onOpen={() => actions.open(path)}
        onReveal={() => actions.reveal(path)}
      />
    );
  } else if (answer.kind === "image" && answer.bytes && answer.mime) {
    body = <BlobImage bytes={answer.bytes} mime={answer.mime} name={name} />;
  } else {
    body = (
      <NoPreview
        name={name}
        size={formatSize(answer.size)}
        reason={
          answer.reason === "too-large"
            ? "Too large to show here."
            : answer.reason === "binary"
              ? "This file is not text."
              : "This kind of file cannot be shown."
        }
        open={answer.open}
        onOpen={() => actions.open(path)}
        onReveal={() => actions.reveal(path)}
      />
    );
  }
  return (
    <>
      <PreviewHeader
        name={name}
        toggle={markdown || (html && readable) ? view : undefined}
        onToggle={choose}
        split={split}
        leading={leading}
        onBack={onBack}
        onClose={onClose}
        menu={
          <FileMenu
            path={path}
            chatId={chatId}
            full={actions.full(path)}
            actions={actions}
            onRevealInTree={onRevealInTree}
          />
        }
      />
      <div className="fp-preview-body" ref={quoteRoot}>
        {body}
      </div>
      <QuoteLayer chatId={chatId} root={quoteRoot} describe={describeFile(path)} />
    </>
  );
}

/**
 * The windowed list of rows: only the rows in view are in the DOM, each placed by its offset, so a folder of thousands of entries is not
 * thousands of rows. The tree pattern's semantics come from Headless Tree (level, size, position and focus of each row).
 */
type Mutations = ReturnType<typeof useFileActions>;
const destinationOf = (target: Target | null) =>
  target ? (target.folder ? target.path : dirOf(target.path)) : "";
function PasteFileItem({ target, mutations }: { target: Target | null; mutations: Mutations }) {
  if (!mutations.available || (target && !target.folder && !mutations.clipboard)) return null;
  const moving = mutations.clipboard?.kind === "move";
  const parent = target && !target.folder;
  return (
    <ContextMenuItem
      disabled={!mutations.clipboard || mutations.busy}
      onClick={() => void mutations.paste(destinationOf(target))}
    >
      <ClipboardPaste className="size-3.5" />
      {moving
        ? parent
          ? "Move to Parent Folder"
          : "Move Here"
        : parent
          ? "Paste in Parent Folder"
          : "Paste Here"}
      <ContextMenuShortcut>⌘V</ContextMenuShortcut>
    </ContextMenuItem>
  );
}

function FilesList({
  chatId,
  absolute,
  tree,
  store,
  label,
  git,
  folders,
  selected,
  scrollTo,
  remembered,
  parent,
  actions,
  onRefresh,
  mutations,
  empty,
}: {
  chatId: string;
  absolute: (path: string) => string;
  tree: ReturnType<typeof useTree<Node>>;
  store: { current: Map<string, Node> };
  label: string;
  git: GitMap | null;
  folders: GitMap;
  selected?: string;
  scrollTo: { current: (index: number) => void };
  remembered: { current: number };
  parent: React.RefObject<HTMLDivElement | null>;
  actions: Actions;
  onRefresh: () => void;
  mutations: Mutations;
  empty: boolean;
}) {
  const items = tree.getItems();
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => parent.current,
    estimateSize: () => rowHeight,
    overscan: 12,
    initialRect: { width: 280, height: 480 },
    initialOffset: remembered.current,
    // Not flushed inside the size observer's own callback: the pane changes shape (hidden, shown, split) and a flush there makes the browser
    // report "ResizeObserver loop completed with undelivered notifications".
    useFlushSync: false,
  });
  scrollTo.current = (index) => virtualizer.scrollToIndex(index);
  const [target, setTarget] = useState<Target | null>(null);
  const [menuShown, setMenuShown] = useState(false);
  const full = target ? absolute(target.path) : "";
  const apps = useFileApps(chatId, menuShown && target ? full : null);
  const inBrowser = useOpenInBrowser(target && !target.folder ? full : undefined);
  return (
    <ContextMenu onOpenChange={setMenuShown}>
      <ContextMenuTrigger
        render={
          <div
            ref={parent}
            className="fp-scroll"
            tabIndex={empty ? 0 : -1}
            onKeyDownCapture={(event) => {
              if (
                !mutations.available ||
                event.defaultPrevented ||
                event.altKey ||
                event.shiftKey ||
                event.ctrlKey
              )
                return;
              const element = event.target as HTMLElement;
              const row = element.closest<HTMLElement>("[data-path]");
              const selection = row?.dataset.path
                ? { path: row.dataset.path, folder: row.dataset.kind === "folder" }
                : null;
              if (
                event.key === "Escape" &&
                !event.metaKey &&
                mutations.clipboard?.kind === "move"
              ) {
                event.preventDefault();
                event.stopPropagation();
                mutations.clear();
                return;
              }
              if (!event.metaKey) return;
              const command = { KeyX: "move", KeyC: "copy", Backspace: "trash" }[event.code] as
                | "move"
                | "copy"
                | "trash"
                | undefined;
              if (!(command && selection) && !(event.code === "KeyV" && mutations.clipboard))
                return;
              event.preventDefault();
              event.stopPropagation();
              if (event.repeat || mutations.busy) return;
              if (command && selection) void mutations.pick(command, selection);
              else void mutations.paste(destinationOf(selection));
            }}
            onScroll={(event) => (remembered.current = event.currentTarget.scrollTop)}
            onContextMenu={(event) => {
              const row = (event.target as HTMLElement).closest<HTMLElement>("[data-path]");
              if (row?.dataset.path) tree.getItemInstance(row.dataset.path).setFocused();
              row?.focus({ preventScroll: true });
              setTarget(
                row
                  ? { path: row.dataset.path ?? "", folder: row.dataset.kind === "folder" }
                  : null,
              );
            }}
          />
        }
      >
        {empty && <p className="fp-note fp-empty-note">This folder is empty.</p>}
        <FileTree
          {...tree.getContainerProps(label)}
          className="fp-tree fp-tree-window"
          style={{ height: virtualizer.getTotalSize() }}
        >
          {virtualizer.getVirtualItems().map((virtual) => {
            const item: ItemInstance<Node> = items[virtual.index];
            const data = store.current.get(item.getId());
            if (!data) return null;
            const style = { transform: `translateY(${virtual.start}px)` };
            if (data.kind === "note")
              return (
                <div
                  key={item.getId()}
                  data-row
                  role="none"
                  className="fp-note"
                  data-failed={data.failed || undefined}
                  style={{ ...style, paddingLeft: 4 + item.getItemMeta().level * 8 + 36 }}
                >
                  {data.failed && <TriangleAlert size={12} aria-hidden="true" />}
                  {data.name}
                </div>
              );
            const path = data.id;
            const status = (git && statusOf(git, path)) ?? folders[path];
            const props = item.getProps();
            return (
              <div key={item.getId()} data-row style={style}>
                <FileTreeItem
                  {...props}
                  data-path={path}
                  data-kind={data.kind}
                  data-cut={
                    (mutations.clipboard?.kind === "move" &&
                      mutations.clipboard.target.path === path) ||
                    undefined
                  }
                  aria-selected={path === selected}
                  aria-label={status ? `${data.name}, ${gitInfo[status].label}` : data.name}
                  kind={data.kind as "file" | "folder"}
                  name={data.name}
                  depth={item.getItemMeta().level}
                  open={item.isExpanded()}
                  git={status ?? "none"}
                  icon={iconFor(data.name, data.kind as "file" | "folder", item.isExpanded())}
                  trailing={
                    item.isLoading() ? (
                      <LoaderCircle
                        size={12}
                        aria-label="Loading"
                        className="fp-spin shrink-0 text-muted-foreground"
                      />
                    ) : undefined
                  }
                />
              </div>
            );
          })}
        </FileTree>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-52" aria-label="More for this row">
        {target && (
          <>
            <ContextMenuItem
              onClick={() => actions.context(target.path, target.folder ? "folder" : "file")}
            >
              Add to Context
            </ContextMenuItem>
            <ContextMenuSeparator />
          </>
        )}
        {target && !target.folder && (
          <ContextMenuItem onClick={() => actions.preview(target.path)}>
            Open Preview
          </ContextMenuItem>
        )}
        {target && (
          <>
            {(apps.length > 0 || inBrowser) && (
              <ContextMenuSub>
                <ContextMenuSubTrigger>Open With</ContextMenuSubTrigger>
                <ContextMenuSubContent className="w-max">
                  {inBrowser && <ContextMenuItem onClick={inBrowser}>JAI Browser</ContextMenuItem>}
                  {apps.map((app) => (
                    <ContextMenuItem key={app.path} onClick={() => openWith(chatId, full, app)}>
                      {appLabel(app)}
                    </ContextMenuItem>
                  ))}
                </ContextMenuSubContent>
              </ContextMenuSub>
            )}
            <ContextMenuItem onClick={() => actions.reveal(target.path)}>
              Show in Finder
            </ContextMenuItem>
            <ContextMenuSeparator />
            {mutations.available && (
              <>
                <ContextMenuItem
                  disabled={mutations.busy}
                  onClick={() => void mutations.pick("move", target)}
                >
                  <Scissors className="size-3.5" />
                  Cut<ContextMenuShortcut>⌘X</ContextMenuShortcut>
                </ContextMenuItem>
                <ContextMenuItem
                  disabled={mutations.busy}
                  onClick={() => void mutations.pick("copy", target)}
                >
                  <Copy className="size-3.5" />
                  Copy<ContextMenuShortcut>⌘C</ContextMenuShortcut>
                </ContextMenuItem>
                <PasteFileItem target={target} mutations={mutations} />
                <ContextMenuSeparator />
              </>
            )}
            <ContextMenuItem onClick={() => actions.copy(target.path)}>Copy Path</ContextMenuItem>
            <ContextMenuItem onClick={() => actions.copyRelative(target.path)}>
              Copy Relative Path
            </ContextMenuItem>
          </>
        )}
        {!target && <PasteFileItem target={null} mutations={mutations} />}
        {(target?.folder || (!target && mutations.available)) && (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem onClick={onRefresh}>Refresh</ContextMenuItem>
          </>
        )}
        {target && mutations.available && (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem
              variant="destructive"
              disabled={mutations.busy}
              onClick={() => void mutations.pick("trash", target)}
            >
              <Trash2 className="size-3.5" />
              Move to Trash<ContextMenuShortcut>⌘⌫</ContextMenuShortcut>
            </ContextMenuItem>
          </>
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
}
