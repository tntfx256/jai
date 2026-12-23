import { benchRender } from "./bench";
import { attentionWord, type Attention } from "./chatAttention";
import * as React from "react";
import { Check, ChevronRight, Ellipsis } from "lucide-react";
import {
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@jai/ui/components/ui/sidebar";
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
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@jai/ui/components/ui/context-menu";
import { Button } from "@jai/ui/components/ui/button";
import { Input } from "@jai/ui/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@jai/ui/components/ui/dialog";
import { CreationDialog } from "./CreationDialog";
import { SidebarToggle } from "./SidebarToggle";
import { JaiMenu, type CreationKind } from "./JaiMenu";
import { folderName, folderPath, inheritedFolder } from "./folderPaths";
import { cleanIpcErrorMessage } from "./attachmentHelpers";

type Chat = { id: string; title: string; workspacePath?: string | null };
export type SidebarFolder = {
  id: string;
  name: string;
  parentId?: string | null;
  /** Where its chats work, unless a chat or a folder in it says otherwise. */
  workspacePath?: string | null;
};
type PreviewRow = "hover" | "focus" | "dragging" | "target" | "before";
type ChatPlacement = { folderId?: string; folderName?: string };
/** Folders in sidebar order, and chat IDs per folder ID. The key '' holds the chats that are in none. */
export type SidebarLayout = { folders: SidebarFolder[]; items: Record<string, string[]> };
/** Where the sidebar keeps its folders: the engine in the app, localStorage in the design preview. */
export type SidebarStore = {
  load(): Promise<SidebarLayout>;
  /** A folder is made with its working folder in the same step, so one that cannot be used leaves no folder behind. */
  createFolder(
    name: string,
    parentId?: string | null,
    path?: string | null,
  ): Promise<SidebarLayout>;
  renameFolder(id: string, name: string): Promise<SidebarLayout>;
  removeFolder(id: string): Promise<SidebarLayout>;
  /** Puts back a folder that was removed. */
  restoreFolder?(id: string): Promise<SidebarLayout>;
  moveFolder(id: string, before?: string, parentId?: string | null): Promise<SidebarLayout>;
  moveChat(id: string, folderId: string, before?: string): Promise<SidebarLayout>;
  /** Stores that don't know every chat (the preview) take the order the sidebar shows before a move. */
  adopt?(items: Record<string, string[]>): void;
};
type Props = {
  /** Shows the toggle left of the JAI menu; the frame hides and shows the sidebar. */ onToggleSidebar?: () => void;
  /** Design preview only: folders drawn open. */ defaultExpanded?: string[];
  onRename: (id: string, name: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  /** Adds another chat to the open chat's composer as a ref. */
  onAddToContext?: (id: string) => void;
  mode: string;
  /** Rows above the chats, such as Schedules with its line (docs/design/schedules.md). */
  top?: React.ReactNode;
  /** In place of the JAI menu: the website's own menu (design boards only, docs/design/website-marketplace.md). The app passes nothing. */
  menu?: React.ReactNode;
  store?: SidebarStore;
  /** Working Folder… of a folder. */
  onFolderWorkspace?: (folder: SidebarFolder, trigger: HTMLElement | null) => void;
  /** Something was moved or removed, in words, with the way back. */
  onUndoable?: (message: string, undo: () => Promise<void>) => void;
  onChatFolder?: (id: string, trigger: HTMLElement | null) => void;
  /** A chat's saved logs: whether it has any, and Show Logs in Finder. */
  chatLogs?: { has(id: string): Promise<boolean>; show(id: string): void };
  layoutKey?: string;
  persistExpansion?: boolean;
  chats: readonly Chat[];
  active: string;
  onSelect: (id: string) => void;
  onNew: (title: string, placement?: ChatPlacement) => Promise<string> | string;
  onPlugins?: (trigger: HTMLElement | null) => void;
  onSettings: (trigger: HTMLElement | null) => void;
  revision?: number;
  creation: CreationKind | null;
  onCreationChange: (kind: CreationKind | null, trigger?: HTMLElement) => void;
  creationContainer?: HTMLElement | null;
  creationFinalFocus?: React.RefObject<HTMLElement | null>;
  creationPreview?: boolean;
  /** Lets New Folder choose where its chats work. */ chooseFolder?: () => Promise<string | null>;
  /** Design preview only: holds a menu open (a folder's id or 'chat:id'), a folder's rename field, or a Move To submenu ('folder:id' or 'chat:id'), and portals menus into a container. */ previewMenu?: string;
  previewRename?: string;
  previewRenameError?: string;
  previewSubmenu?: string;
  /** Design preview only: rows drawn in a state, by a chat's or a folder's ID. */
  previewRows?: Record<string, PreviewRow>;
  menuContainer?: HTMLElement | null;
  /** A chat's dot (docs/design/chat-status.md); a closed folder shows the dot of a chat in it that needs the user. */
  statusFor: (id: string) => Attention | null;
};

const emptyLayout: SidebarLayout = { folders: [], items: { "": [] } };
/** Every row in the tree, folder or chat, draws its icon at this size, so rows line up. */
const ROW_ICON = 16;
const expansionKey = "jai-sidebar-expanded-v1";
function readExpansion(): string[] | null {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(expansionKey) ?? "null");
    return Array.isArray(value) && value.every((id) => typeof id === "string") ? value : null;
  } catch {
    return null;
  }
}

function readLocal(key: string): SidebarLayout {
  try {
    const saved = JSON.parse(localStorage.getItem("jai-sidebar-v2:" + key) || "null");
    if (saved && Array.isArray(saved.folders) && saved.items) return saved;
  } catch {
    /* storage is optional */
  }
  return emptyLayout;
}

/** A localStorage store for the design preview, which has no engine. */
export function localSidebarStore(key: string): SidebarStore {
  return memorySidebarStore(readLocal(key), (next) => {
    try {
      localStorage.setItem("jai-sidebar-v2:" + key, JSON.stringify(next));
    } catch {
      /* storage is optional */
    }
  });
}

/** An in-memory store, optionally persisted by the caller. Design screens use it for a fixed starting layout. */
export function memorySidebarStore(
  initial: SidebarLayout,
  persist?: (layout: SidebarLayout) => void,
): SidebarStore {
  let layout = initial;
  const removed = new Map<string, { folder: SidebarFolder; folders: string[]; chats: string[] }>();
  const save = (next: SidebarLayout) => {
    layout = next;
    persist?.(next);
    return Promise.resolve(next);
  };
  const key = (name: string) => name.trim().replace(/\s+/g, " ").normalize("NFC").toLowerCase();
  const unique = (name: string, except?: string) => {
    const value = name.trim().replace(/\s+/g, " ");
    if (!value || value.length > 80) throw new Error("Enter a folder name of 1 to 80 characters.");
    if (layout.folders.some((f) => f.id !== except && key(f.name) === key(value)))
      throw new Error(`A folder named “${value}” already exists. Choose another name.`);
    return value;
  };
  const place = <T,>(list: T[], item: T, before?: T) => {
    const next = list.filter((x) => x !== item);
    next.splice(
      before !== undefined && next.includes(before) ? next.indexOf(before) : next.length,
      0,
      item,
    );
    return next;
  };
  return {
    adopt: (items) => {
      layout = { ...layout, items: { ...layout.items, ...items } };
    },
    load: () => Promise.resolve(layout),
    createFolder: async (name, parentId = null, workspacePath = null) => {
      const value = unique(name);
      const id = "f-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      return save({
        folders: [...layout.folders, { id, name: value, parentId, workspacePath }],
        items: { ...layout.items, [id]: [] },
      });
    },
    renameFolder: async (id, name) => {
      const value = unique(name, id);
      return save({
        ...layout,
        folders: layout.folders.map((f) => (f.id === id ? { ...f, name: value } : f)),
      });
    },
    removeFolder: async (id) => {
      const parent = layout.folders.find((f) => f.id === id)?.parentId ?? null;
      const { [id]: moved = [], ...items } = layout.items;
      const folder = layout.folders.find((g) => g.id === id);
      if (folder)
        removed.set(id, {
          folder,
          folders: layout.folders.filter((g) => g.parentId === id).map((g) => g.id),
          chats: moved,
        });
      const target = parent ?? "";
      return save({
        folders: layout.folders
          .filter((f) => f.id !== id)
          .map((f) => (f.parentId === id ? { ...f, parentId: parent } : f)),
        items: { ...items, [target]: [...(items[target] || []), ...moved] },
      });
    },
    restoreFolder: async (id) => {
      const was = removed.get(id);
      if (!was) throw new Error("This folder can’t be put back.");
      removed.delete(id);
      const { folder, folders, chats } = was;
      const items = Object.fromEntries(
        Object.entries(layout.items).map(([k, list]) => [
          k,
          list.filter((chat) => !chats.includes(chat)),
        ]),
      );
      return save({
        folders: [
          folder,
          ...layout.folders.map((f) => (folders.includes(f.id) ? { ...f, parentId: id } : f)),
        ],
        items: { ...items, [id]: chats },
      });
    },
    moveFolder: async (id, before, parentId) => {
      const folder = layout.folders.find((f) => f.id === id);
      if (!folder) return layout;
      const parent = parentId === undefined ? (folder.parentId ?? null) : parentId;
      for (let p = parent; p;) {
        if (p === id) throw new Error("A folder cannot be moved into itself or its descendants.");
        const found = layout.folders.find((f) => f.id === p);
        if (!found) throw new Error("Parent must be a folder.");
        p = found.parentId ?? null;
      }
      const updated = { ...folder, parentId: parent };
      return save({
        ...layout,
        folders: place(
          layout.folders.filter((f) => f.id !== id),
          updated,
          layout.folders.find((f) => f.id === before),
        ),
      });
    },
    moveChat: async (id, folderId, before) => {
      if (!(folderId in layout.items)) return layout;
      const items = Object.fromEntries(
        Object.entries(layout.items).map(([k, list]) => [k, list.filter((x) => x !== id)]),
      );
      items[folderId] = place(items[folderId], id, before);
      return save({ ...layout, items });
    },
  };
}

/** Shows only known chats, each once, and puts chats the layout doesn't list at the end of those in no folder. */
function visible(layout: SidebarLayout, chats: readonly Chat[]) {
  const ids = new Set(chats.map((c) => c.id)),
    seen = new Set<string>();
  const items: Record<string, string[]> = {};
  for (const key of ["", ...layout.folders.map((f) => f.id)])
    items[key] = (layout.items[key] || []).filter(
      (id) => ids.has(id) && !seen.has(id) && !!seen.add(id),
    );
  chats.forEach(({ id }) => {
    if (!seen.has(id)) items[""].push(id);
  });
  return items;
}

/** The menu parts a row's actions are drawn with: the dropdown's, from the "More" button, and the context menu's, from a right click. */
type MenuParts = {
  Item: typeof DropdownMenuItem | typeof ContextMenuItem;
  Separator: typeof DropdownMenuSeparator | typeof ContextMenuSeparator;
  Sub: typeof DropdownMenuSub | typeof ContextMenuSub;
  SubTrigger: typeof DropdownMenuSubTrigger | typeof ContextMenuSubTrigger;
  SubContent: typeof DropdownMenuSubContent | typeof ContextMenuSubContent;
};
const dropdownParts: MenuParts = {
  Item: DropdownMenuItem,
  Separator: DropdownMenuSeparator,
  Sub: DropdownMenuSub,
  SubTrigger: DropdownMenuSubTrigger,
  SubContent: DropdownMenuSubContent,
};
const contextParts: MenuParts = {
  Item: ContextMenuItem,
  Separator: ContextMenuSeparator,
  Sub: ContextMenuSub,
  SubTrigger: ContextMenuSubTrigger,
  SubContent: ContextMenuSubContent,
};

/** A chat's status as a dot, in the slot the more button takes on hover. */
const StatusDot = ({ kind }: { kind: Attention }) => (
  <span className="cl-dot" data-kind={kind} role="img" aria-label={attentionWord[kind]} />
);

/** What holds a Move To submenu open and where menus are drawn (the design preview's; the app has neither). */
type MoveToPreview = { open?: boolean; held: boolean; container?: HTMLElement | null };
/** Move To ▸, as in Mail and Notes: the current place is checked and dimmed, and choosing another moves at once. */
const moveTo = (
  { Item, Sub, SubTrigger, SubContent }: MenuParts,
  places: { id: string; label: string }[],
  current: string,
  onMove: (id: string) => void,
  preview: MoveToPreview,
) => (
  <Sub open={preview.open || undefined}>
    <SubTrigger>Move To</SubTrigger>
    <SubContent
      className="cl-menu w-max"
      {...(SubContent === DropdownMenuSubContent
        ? {
            container: preview.container,
            collisionAvoidance: preview.held
              ? { side: "none" as const, align: "none" as const }
              : undefined,
          }
        : {})}
    >
      {places.map((place) => (
        <Item key={place.id} disabled={place.id === current} onClick={() => onMove(place.id)}>
          <Check aria-hidden="true" className={place.id === current ? "" : "invisible"} />
          {place.label}
        </Item>
      ))}
    </SubContent>
  </Sub>
);

/**
 * What a chat's row asks of the sidebar. The functions never change (they read the sidebar's latest state when they run), so the
 * rows, which are memoized, are drawn again only when something that is theirs changes.
 */
type RowActions = {
  select(id: string): void;
  addToContext(id: string): void;
  focus(id: string): void;
  setMenuOpen(id: string, open: boolean): void;
  rename(id: string, title: string): void;
  move(id: string, to: string): void;
  workingFolder(id: string): void;
  copyId(id: string): void;
  /** Whether the chat has saved logs, asked when its menu opens. */
  hasLogs(id: string): Promise<boolean>;
  showLogs(id: string): void;
  remove(id: string): void;
  dragStart(event: React.DragEvent, id: string): void;
  dragEnd(): void;
  dragOver(event: React.DragEvent<HTMLElement>, id: string): void;
  drop(event: React.DragEvent, id: string, folderId: string, next: string | undefined): void;
};

type ChatRowProps = {
  id: string;
  title: string;
  status: Attention | null;
  selected: boolean;
  tabStop: boolean;
  folderId: string;
  /** aria-level of the row: one in no folder, two below the folder's heading. */
  level: number;
  /** The chat after this one in its folder, which a drop on the lower half goes before. */
  next?: string;
  dragging: boolean;
  dropBefore: boolean;
  dropAfter: boolean;
  menuOpen: boolean;
  canWorkingFolder: boolean;
  canAddToContext: boolean;
  folders: readonly SidebarFolder[];
  /** Design preview only: a menu is held open somewhere, this row's submenu is, and where menus are drawn. */
  previewMenu: boolean;
  previewRow?: PreviewRow;
  previewSubmenu: boolean;
  previewSubmenuHeld: boolean;
  menuContainer?: HTMLElement | null;
  actions: RowActions;
};

/** The items of a chat's menu, drawn when the menu is: a row that is not open builds none. */
function ChatRowActions({
  parts,
  id,
  title,
  folderId,
  canWorkingFolder,
  canAddToContext,
  selected,
  folders,
  previewSubmenu,
  previewSubmenuHeld,
  menuContainer,
  actions,
}: Pick<
  ChatRowProps,
  | "id"
  | "title"
  | "folderId"
  | "canWorkingFolder"
  | "canAddToContext"
  | "selected"
  | "folders"
  | "previewSubmenu"
  | "previewSubmenuHeld"
  | "menuContainer"
  | "actions"
> & { parts: MenuParts }) {
  const { Item, Separator } = parts;
  return (
    <>
      {canAddToContext && !selected && (
        <>
          <Item onClick={() => actions.addToContext(id)}>Add to Context</Item>
          <Separator />
        </>
      )}
      <Item onClick={() => actions.rename(id, title)}>Rename</Item>
      {moveTo(
        parts,
        [
          { id: "", label: "Top Level" },
          ...folders.map((f) => ({ id: f.id, label: folderPath(folders, f) })),
        ],
        folderId,
        (to) => {
          actions.move(id, to);
        },
        { open: previewSubmenu, held: previewSubmenuHeld, container: menuContainer },
      )}
      {canWorkingFolder && <Item onClick={() => actions.workingFolder(id)}>Working Folder…</Item>}
      <Item onClick={() => actions.copyId(id)}>Copy ID</Item>
      <LogsItem id={id} actions={actions} Item={Item} />
      <Separator />
      <Item onClick={() => actions.remove(id)}>Delete</Item>
    </>
  );
}

/** Show Logs in Finder, in a chat's menu while it has saved logs (docs/design/settings-logger.md). Asked when the menu opens. */
function LogsItem({
  id,
  actions,
  Item,
}: {
  id: string;
  actions: RowActions;
  Item: MenuParts["Item"];
}) {
  const [has, setHas] = React.useState(false);
  React.useEffect(() => {
    let current = true;
    actions.hasLogs(id).then(
      (value) => {
        if (current) setHas(value);
      },
      () => {},
    );
    return () => {
      current = false;
    };
  }, [actions, id]);
  return has ? <Item onClick={() => actions.showLogs(id)}>Show Logs in Finder</Item> : null;
}

/**
 * One chat's row, with its two menus. Memoized: it is drawn again only when one of its own props changes, so choosing another chat
 * (which changes the selection of two rows) draws two rows and not every row of the list.
 */
const ChatRow = React.memo(function ChatRow(props: ChatRowProps) {
  if (typeof __JAI_BENCH__ !== "undefined" && __JAI_BENCH__) benchRender("ChatRow");
  const {
    id,
    title,
    status,
    selected,
    tabStop,
    folderId,
    level,
    next,
    dragging,
    dropBefore,
    dropAfter,
    menuOpen,
    previewMenu,
    previewRow,
    menuContainer,
    actions,
  } = props;
  const menu = (parts: MenuParts) => <ChatRowActions parts={parts} {...props} />;
  return (
    <ContextMenu>
      <ContextMenuTrigger
        render={
          <SidebarMenuItem
            role="none"
            className={
              "cl-row" +
              (dragging || previewRow === "dragging" ? " cl-dragging" : "") +
              (dropBefore || previewRow === "before" ? " cl-drop-before" : "") +
              (dropAfter ? " cl-drop-after" : "")
            }
            draggable
            data-id={id}
            data-preview={previewRow}
            onDragStart={(e) => actions.dragStart(e, id)}
            onDragEnd={actions.dragEnd}
            onDragOver={(e) => actions.dragOver(e, id)}
            onDrop={(e) => actions.drop(e, id, folderId, next)}
          />
        }
      >
        <SidebarMenuButton
          role="treeitem"
          aria-level={level}
          aria-selected={selected}
          data-tree-key={"chat:" + id}
          data-tree-parent={folderId ? "folder:" + folderId : undefined}
          tabIndex={tabStop ? 0 : -1}
          onFocus={() => actions.focus(id)}
          className={"ws-chat" + (selected ? " selected" : "")}
          data-chat={id}
          isActive={selected}
          onClick={() => actions.select(id)}
          title={status ? `${title}: ${attentionWord[status]}` : title}
        >
          <span className="cl-title" dir="auto">
            {title}
          </span>
          {status && <StatusDot kind={status} />}
        </SidebarMenuButton>
        <DropdownMenu
          open={menuOpen}
          modal={previewMenu ? false : undefined}
          onOpenChange={(value) => actions.setMenuOpen(id, value)}
        >
          <DropdownMenuTrigger
            render={<SidebarMenuAction className="cl-more" aria-label={"More for " + title} />}
          >
            <Ellipsis size={ROW_ICON} />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            className="cl-menu w-max"
            container={menuContainer}
            collisionAvoidance={previewMenu ? { side: "none" } : undefined}
            aria-label={"More for " + title}
          >
            {menu(dropdownParts)}
          </DropdownMenuContent>
        </DropdownMenu>
      </ContextMenuTrigger>
      <ContextMenuContent className="cl-menu w-max" aria-label={"More for " + title}>
        {menu(contextParts)}
      </ContextMenuContent>
    </ContextMenu>
  );
});

export function ChatSidebar({
  onToggleSidebar,
  defaultExpanded,
  onRename,
  onDelete,
  onAddToContext,
  mode,
  top,
  menu,
  store: given,
  onFolderWorkspace,
  onUndoable,
  onChatFolder,
  chatLogs,
  layoutKey = mode,
  persistExpansion = false,
  chats,
  active,
  onSelect,
  onNew,
  onPlugins,
  onSettings,
  statusFor,
  revision,
  creation,
  onCreationChange,
  creationContainer,
  creationFinalFocus,
  creationPreview,
  chooseFolder,
  previewMenu,
  previewRename,
  previewRenameError,
  previewSubmenu,
  previewRows,
  menuContainer,
}: Props) {
  if (typeof __JAI_BENCH__ !== "undefined" && __JAI_BENCH__) benchRender("ChatSidebar");
  const store = React.useMemo(() => given ?? localSidebarStore(layoutKey), [given, layoutKey]);
  const [chatAction, setChatAction] = React.useState<{ kind: "rename"; chat: Chat } | null>(null);
  const [chatName, setChatName] = React.useState("");
  const [actionError, setActionError] = React.useState("");
  const [pending, setPending] = React.useState(false);
  const renameRef = React.useRef<HTMLInputElement>(null);
  const [layout, setLayout] = React.useState<SidebarLayout>(emptyLayout);
  const [renaming, setRenaming] = React.useState<string | null>(null);
  const [name, setName] = React.useState("");
  const [error, setError] = React.useState("");
  // Kept apart from the errors of an action: a later load that works clears it.
  const [loadError, setLoadError] = React.useState("");
  // The boot recovery refuses a call made while it runs, and the app asks for the layout again when it ends: one such refusal is not said.
  const refused = React.useRef(false);
  const [savedExpansion] = React.useState(() => (persistExpansion ? readExpansion() : null));
  const [expanded, setExpanded] = React.useState<Set<string>>(
    () => new Set(savedExpansion ?? defaultExpanded ?? []),
  );
  const [layoutReady, setLayoutReady] = React.useState(false);
  const revealedPath = React.useRef<string | null>(null);
  const [treeFocus, setTreeFocus] = React.useState("");
  const [open, setOpen] = React.useState<string | null>(null);
  const [drag, setDrag] = React.useState<string | null>(null);
  const [dragFolder, setDragFolder] = React.useState<string | null>(null);
  const [drop, setDrop] = React.useState<string | null>(null);
  const asideRef = React.useRef<HTMLElement>(null);
  const inputRef = React.useRef<HTMLInputElement>(null);
  const leaving = React.useRef(false);
  const renamed = React.useRef<string | null>(null);
  const chatIds = chats.map((c) => c.id).join(" ");
  React.useEffect(() => {
    let live = true;
    store
      .load()
      .then((next) => {
        if (live) {
          refused.current = false;
          setLoadError("");
          setLayout(next);
          setLayoutReady(true);
          const held = previewRename && next.folders.find((f) => f.id === previewRename);
          if (held) {
            setName(held.name);
            setRenaming(held.id);
            setError(previewRenameError ?? "");
          }
        }
      })
      .catch((e) => {
        if (!live) return;
        const message = cleanIpcErrorMessage(e);
        if (message === "Connection interrupted. Refreshing chat." && !refused.current)
          refused.current = true;
        else setLoadError(message);
      });
    return () => {
      live = false;
    };
  }, [store, chatIds, revision, previewRename, previewRenameError]);
  React.useEffect(() => {
    if (renaming) {
      leaving.current = false;
      if (!previewRename) inputRef.current?.focus();
    }
  }, [renaming, previewRename]);
  React.useEffect(() => {
    if (renaming || !renamed.current) return;
    asideRef.current
      ?.querySelector<HTMLElement>(`[data-tree-key="folder:${CSS.escape(renamed.current)}"]`)
      ?.focus();
    renamed.current = null;
  }, [renaming]);
  const run = (op: Promise<SidebarLayout>) =>
    op.then(
      (next) => {
        setLayout(next);
        setError("");
        return true;
      },
      (e) => {
        setError(cleanIpcErrorMessage(e));
        return false;
      },
    );
  const nameOf = (folder: string) => layout.folders.find((f) => f.id === folder)?.name;
  const move = async (id: string, folder: string, before?: string) => {
    store.adopt?.(items);
    const from = layout.folders.find((f) => (items[f.id] ?? []).includes(id))?.id ?? "";
    const after = items[from]?.[(items[from] ?? []).indexOf(id) + 1];
    if (!(await run(store.moveChat(id, folder, before))) || from === folder) return;
    const to = nameOf(folder);
    // Moving a chat moves where it works, unless it has a folder of its own: that is said.
    const place = inheritedFolder(layout.folders, folder)?.path ?? null;
    const works =
      !byId.get(id)?.workspacePath &&
      place !== (inheritedFolder(layout.folders, from)?.path ?? null);
    onUndoable?.(
      (to ? `Moved to “${to}”` : "Moved to the top level") +
        (works ? `. Works in ${place ? folderName(place) : "its private folder"}.` : ""),
      async () =>
        setLayout(
          await store
            .moveChat(id, from, after)
            // The chat it stood before may have gone since.
            .catch(() => store.moveChat(id, from)),
        ),
    );
  };
  const moveFolder = async (id: string, before: string | undefined, parent: string | null) => {
    const moving = layout.folders.find((f) => f.id === id);
    if (!moving) return;
    const from = moving.parentId ?? null;
    const beside = layout.folders.filter((f) => (f.parentId ?? null) === from);
    const after = beside[beside.findIndex((f) => f.id === id) + 1]?.id;
    if (!(await run(store.moveFolder(id, before, parent))) || from === parent) return;
    const to = parent ? nameOf(parent) : undefined;
    onUndoable?.(
      to ? `Moved “${moving.name}” to “${to}”` : `Moved “${moving.name}” to the top level`,
      async () =>
        setLayout(
          await store
            .moveFolder(id, after, from)
            .catch(() => store.moveFolder(id, undefined, from)),
        ),
    );
  };
  // Once a removed folder's row is gone, and the focus its menu would give back with it, the list keeps the focus.
  const [removals, setRemovals] = React.useState(0);
  React.useEffect(() => {
    if (!removals) return;
    const timer = setTimeout(() => {
      if (document.activeElement === document.body)
        asideRef.current?.querySelector<HTMLElement>('[role="treeitem"][tabindex="0"]')?.focus();
    }, 0);
    return () => clearTimeout(timer);
  }, [removals]);
  const removeFolder = async (folder: SidebarFolder) => {
    const chatsIn = (items[folder.id] ?? []).length;
    const foldersIn = layout.folders.filter((g) => g.parentId === folder.id).length;
    if (!(await run(store.removeFolder(folder.id)))) return;
    setRemovals((value) => value + 1);
    const inside = chatsIn + foldersIn;
    const what =
      chatsIn && foldersIn
        ? "What was in it is"
        : chatsIn
          ? chatsIn === 1
            ? "Its chat is"
            : "Its chats are"
          : foldersIn === 1
            ? "Its folder is"
            : "Its folders are";
    const parent = folder.parentId ? nameOf(folder.parentId) : undefined;
    if (store.restoreFolder)
      onUndoable?.(
        `Removed “${folder.name}”.` +
          (inside ? ` ${what} ${parent ? `in “${parent}”` : "at the top level"}.` : ""),
        async () => setLayout(await store.restoreFolder!(folder.id)),
      );
  };
  /** Leaves the in-place rename. Focus goes back to the folder's row, as in Finder. */
  const closeForm = (focusRow = true) => {
    // Return and Escape go back to the row; a save on blur leaves focus where the person clicked.
    renamed.current = focusRow ? renaming : null;
    setRenaming(null);
    setName("");
    setError("");
  };
  const submit = async (event?: React.FormEvent, focusRow = true) => {
    event?.preventDefault();
    if (!renaming) return;
    const current = layout.folders.find((f) => f.id === renaming);
    if (current && current.name === name.trim()) {
      closeForm(focusRow);
      return;
    }
    if (await run(store.renameFolder(renaming, name))) closeForm(focusRow);
  };
  const copyId = async (id: string) => {
    try {
      await navigator.clipboard.writeText(id);
      setError("");
    } catch {
      setError("Couldn’t copy the ID.");
    }
  };
  const byId = new Map(chats.map((chat) => [chat.id, chat]));
  const items = visible(layout, chats);
  /** Whether a chat in this folder, or in one inside it, waits for the user. */
  const holdsNeedsYou = (folderId: string, seen = new Set<string>()): boolean => {
    if (seen.has(folderId)) return false;
    seen.add(folderId);
    return (
      (items[folderId] ?? []).some((id) => byId.has(id) && statusFor(id) === "question") ||
      layout.folders.some((f) => f.parentId === folderId && holdsNeedsYou(f.id, seen))
    );
  };
  // What the rows ask of the sidebar: functions that never change, and read the latest state and props when they run. A row that
  // was given this render's closures would be drawn again by every render of the sidebar, which is most of what a switch costs.
  const latest = React.useRef({
    onSelect,
    onAddToContext,
    onDelete,
    onChatFolder,
    chatLogs,
    move,
    copyId,
    drag,
    drop,
  });
  React.useLayoutEffect(() => {
    latest.current = {
      onSelect,
      onAddToContext,
      onDelete,
      onChatFolder,
      chatLogs,
      move,
      copyId,
      drag,
      drop,
    };
  });
  const rowActions = React.useMemo<RowActions>(
    () => ({
      select: (id) => latest.current.onSelect(id),
      addToContext: (id) => latest.current.onAddToContext?.(id),
      focus: (id) => setTreeFocus("chat:" + id),
      setMenuOpen: (id, value) => setOpen(value ? id : null),
      rename: (id, title) => {
        setChatName(title);
        setActionError("");
        setChatAction({ kind: "rename", chat: { id, title } });
      },
      move: (id, to) => void latest.current.move(id, to),
      workingFolder: (id) =>
        latest.current.onChatFolder?.(
          id,
          asideRef.current?.querySelector<HTMLElement>(`[data-chat="${CSS.escape(id)}"]`) ?? null,
        ),
      copyId: (id) => void latest.current.copyId(id),
      hasLogs: (id) => latest.current.chatLogs?.has(id) ?? Promise.resolve(false),
      showLogs: (id) => latest.current.chatLogs?.show(id),
      remove: (id) => {
        latest.current.onDelete(id).catch((e) => setError(cleanIpcErrorMessage(e)));
      },
      dragStart: (e, id) => {
        setOpen(null);
        setDrag(id);
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", id);
      },
      dragEnd: () => {
        setDrag(null);
        setDrop(null);
      },
      dragOver: (e, id) => {
        const { drag } = latest.current;
        if (!drag || drag === id) return;
        e.preventDefault();
        e.stopPropagation();
        const box = e.currentTarget.getBoundingClientRect();
        setDrop((e.clientY >= box.top + box.height / 2 ? "after:" : "before:") + id);
      },
      drop: (e, id, folderId, next) => {
        const { drag, drop, move } = latest.current;
        if (!drag) return;
        e.preventDefault();
        e.stopPropagation();
        if (drag !== id) move(drag, folderId, drop === "after:" + id ? next : id);
        setDrag(null);
        setDrop(null);
      },
    }),
    [],
  );
  const loose: SidebarFolder = { id: "", name: "" };
  const activeFolder = layout.folders.find((f) => (items[f.id] || []).includes(active));
  const activePath: string[] = [];
  for (
    let folder = activeFolder;
    folder && !activePath.includes(folder.id);
    folder = layout.folders.find((f) => f.id === folder?.parentId)
  )
    activePath.push(folder.id);
  const activePathKey = activePath.join("|");
  const selectionReady = layoutReady && !!active && chats.some((chat) => chat.id === active);
  React.useEffect(() => {
    if (!selectionReady) return;
    const path = JSON.stringify([active, activePathKey]);
    const initial = revealedPath.current === null;
    if (revealedPath.current !== path && (!initial || savedExpansion === null) && activePathKey)
      setExpanded((previous) => new Set([...previous, ...activePathKey.split("|")]));
    revealedPath.current = path;
  }, [active, activePathKey, selectionReady, savedExpansion]);
  React.useEffect(() => {
    if (persistExpansion && selectionReady && revealedPath.current !== null) {
      try {
        localStorage.setItem(expansionKey, JSON.stringify([...expanded]));
      } catch {
        /* storage is optional */
      }
    }
  }, [expanded, persistExpansion, selectionReady]);
  const toggle = (id: string) =>
    setExpanded((previous) => {
      const next = new Set(previous);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const depth = (folder: SidebarFolder) => {
    let n = 0,
      p = folder.parentId;
    while (p && n < layout.folders.length) {
      n++;
      p = layout.folders.find((f) => f.id === p)?.parentId;
    }
    return n;
  };
  // The list as it is drawn, one block after another: a folder's heading, the folders in it, then its chats. A folder with none
  // inside has its heading and its chats in one block.
  type Block = { folder: SidebarFolder; heading: boolean; chats: boolean };
  const blocks: Block[] = [];
  const append = (parent: string | null) => {
    for (const folder of layout.folders.filter((f) => (f.parentId ?? null) === parent)) {
      const shown = expanded.has(folder.id);
      const nested = shown && layout.folders.some((f) => f.parentId === folder.id);
      blocks.push({ folder, heading: true, chats: shown && !nested });
      if (nested) {
        append(folder.id);
        blocks.push({ folder, heading: false, chats: true });
      }
    }
  };
  append(null);
  blocks.push({ folder: loose, heading: false, chats: true });
  const treeKeys = blocks.flatMap(({ folder, heading, chats }) => [
    ...(heading && renaming !== folder.id ? ["folder:" + folder.id] : []),
    ...(chats ? (items[folder.id] || []).map((id) => "chat:" + id) : []),
  ]);
  const tabStop = treeKeys.includes(treeFocus) ? treeFocus : treeKeys[0];
  const preview = { held: !!previewSubmenu, container: menuContainer };
  const moreOf = (folder: SidebarFolder) =>
    asideRef.current?.querySelector<HTMLElement>(
      `[aria-label="More for folder ${CSS.escape(folder.name)}"]`,
    ) ?? null;
  const excludedParents = (id: string) => {
    const blocked = new Set([id]);
    const visit = (parent: string) => {
      for (const child of layout.folders.filter((f) => f.parentId === parent)) {
        if (!blocked.has(child.id)) {
          blocked.add(child.id);
          visit(child.id);
        }
      }
    };
    visit(id);
    return blocked;
  };
  /** Where a dragged folder would land: before or after a folder at the edges of its row, in it anywhere else. */
  const folderDrop = (e: React.DragEvent<HTMLElement>, folder: SidebarFolder): string | null => {
    if (!dragFolder || excludedParents(dragFolder).has(folder.id)) return null;
    const row = e.currentTarget.querySelector(".cl-heading-row")?.getBoundingClientRect();
    if (!folder.id) return "folder:";
    if (row && e.clientY <= row.bottom) {
      const edge = row.height * 0.25;
      if (e.clientY < row.top + edge) return "folder-before:" + folder.id;
      // Under an open folder's row is what it holds, so its lower edge is not after it.
      if (e.clientY >= row.bottom - edge && !expanded.has(folder.id))
        return "folder-after:" + folder.id;
    }
    return "folder:" + folder.id;
  };
  // The tree is rendered as a flat sequence with aria-level; each visible item has one roving tab stop.
  const treeKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const current = (event.target as HTMLElement).closest<HTMLElement>('[role="treeitem"]');
    if (!current || event.target !== current) return;
    const nodes = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>('[role="treeitem"]'),
    );
    const index = nodes.indexOf(current);
    const focus = (node?: HTMLElement) => {
      if (node) {
        setTreeFocus(node.dataset.treeKey || "");
        node.focus();
      }
    };
    const key = current.dataset.treeKey || "",
      parent = current.dataset.treeParent || "";
    const isFolder = key.startsWith("folder:"),
      id = key.slice(key.indexOf(":") + 1);
    const isOpen = isFolder && expanded.has(id);
    const setOpenState = (value: boolean) => {
      if (isFolder)
        setExpanded((previous) => {
          const next = new Set(previous);
          if (value) next.add(id);
          else next.delete(id);
          return next;
        });
    };
    if (event.key === "ArrowDown") focus(nodes[index + 1]);
    else if (event.key === "ArrowUp") focus(nodes[index - 1]);
    else if (event.key === "Home") focus(nodes[0]);
    else if (event.key === "End") focus(nodes[nodes.length - 1]);
    else if (event.key === "ArrowRight") {
      if (isFolder && !isOpen) setOpenState(true);
      else if (nodes[index + 1]?.dataset.treeParent === key) focus(nodes[index + 1]);
    } else if (event.key === "ArrowLeft") {
      if (isFolder && isOpen) setOpenState(false);
      else focus(nodes.find((node) => node.dataset.treeKey === parent));
    } else if ((event.key === "Enter" || event.key === " ") && isFolder) {
      setOpenState(!isOpen);
    } else return;
    event.preventDefault();
  };
  return (
    <aside ref={asideRef} className="ws-side" style={{ width: "100%", height: "100%" }}>
      <div className="ws-side-toolbar">
        <div className="ws-traffic" aria-hidden="true">
          <i />
          <i />
          <i />
        </div>
        {onToggleSidebar && <SidebarToggle open onToggle={onToggleSidebar} />}
        {menu ?? (
          <JaiMenu onCreate={onCreationChange} onPlugins={onPlugins} onSettings={onSettings} />
        )}
      </div>
      {top}
      <CreationDialog
        kind={creation}
        folders={layout.folders}
        onClose={() => onCreationChange(null)}
        chooseFolder={chooseFolder}
        onCreateFolder={async (name, parentId, path) => {
          setLayout(await store.createFolder(name, parentId, path));
        }}
        onCreateChat={async (title, folder, createFolder) => {
          // The engine makes the chat and its place in one transaction.
          if (!store.adopt) {
            await onNew(
              title,
              createFolder ? { folderName: folder } : folder ? { folderId: folder } : undefined,
            );
            return;
          }
          let next = layout;
          let folderId = folder;
          if (createFolder) {
            next = await store.createFolder(folder);
            const added = next.folders.find(
              (item) => !layout.folders.some((existing) => existing.id === item.id),
            );
            if (!added) throw new Error("Couldn’t find the new folder.");
            folderId = added.id;
            setLayout(next);
          }
          const id = await onNew(title);
          if (folderId) {
            store.adopt(visible(next, [...chats, { id, title }]));
            setLayout(await store.moveChat(id, folderId));
          }
        }}
        container={creationContainer}
        finalFocus={creationFinalFocus}
        preview={creationPreview}
      />
      <Dialog
        open={!!chatAction}
        onOpenChange={(open) => {
          if (!open && !pending) {
            setChatAction(null);
            setActionError("");
          }
        }}
      >
        <DialogContent
          className="gap-4 sm:max-w-sm"
          data-chat-action-dialog={chatAction?.kind}
          container={creationContainer}
          initialFocus={renameRef}
          showCloseButton={false}
        >
          <DialogHeader>
            <DialogTitle>Rename Chat</DialogTitle>
            <DialogDescription>Enter a new name for this chat.</DialogDescription>
          </DialogHeader>
          <form
            className="grid gap-4"
            onSubmit={async (event) => {
              event.preventDefault();
              if (!chatAction || pending) return;
              setPending(true);
              setActionError("");
              try {
                await onRename(chatAction.chat.id, chatName);
                setChatAction(null);
              } catch (e) {
                setActionError(cleanIpcErrorMessage(e));
              } finally {
                setPending(false);
              }
            }}
          >
            {chatAction && (
              <Input
                className="focus-visible:border-ring/80 focus-visible:ring-ring/12"
                ref={renameRef}
                aria-label="Chat name"
                dir="auto"
                value={chatName}
                onChange={(e) => setChatName(e.target.value)}
                required
              />
            )}
            {actionError && <p role="alert">{actionError}</p>}
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={pending}
                onClick={() => setChatAction(null)}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={pending}>
                Save
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      {!renaming && (error || loadError) && (
        <span className="cl-error cl-list-error" role="status">
          {error || loadError}
        </span>
      )}
      <div className="cl-list" role="tree" aria-label="Chats" onKeyDown={treeKeyDown}>
        {blocks.map(({ folder, heading: headed, chats: listed }) => {
          const folderDepth = depth(folder);
          const siblings = layout.folders.filter(
            (f) => (f.parentId ?? null) === (folder.parentId ?? null),
          );
          const folderIndex = siblings.findIndex((f) => f.id === folder.id);
          const blocked = excludedParents(folder.id);
          const folderActions = (parts: MenuParts) => {
            const { Item, Separator } = parts;
            return (
              <>
                <Item
                  onClick={() => {
                    Promise.resolve(onNew("", { folderId: folder.id })).catch((e) =>
                      setError(cleanIpcErrorMessage(e)),
                    );
                  }}
                >
                  New Chat
                </Item>
                <Separator />
                <Item
                  onClick={() => {
                    setName(folder.name);
                    setError("");
                    setRenaming(folder.id);
                  }}
                >
                  Rename
                </Item>
                {moveTo(
                  parts,
                  [
                    { id: "", label: "Top Level" },
                    ...layout.folders
                      .filter((target) => !blocked.has(target.id))
                      .map((f) => ({ id: f.id, label: folderPath(layout.folders, f) })),
                  ],
                  folder.parentId ?? "",
                  (to) => {
                    void moveFolder(folder.id, undefined, to || null);
                  },
                  { ...preview, open: previewSubmenu === "folder:" + folder.id },
                )}
                {onFolderWorkspace && (
                  <Item onClick={() => onFolderWorkspace(folder, moreOf(folder))}>
                    Working Folder…
                  </Item>
                )}
                <Item onClick={() => copyId(folder.id)}>Copy ID</Item>
                <Separator />
                <Item onClick={() => void removeFolder(folder)}>Remove Folder</Item>
              </>
            );
          };
          const heading = (
            <>
              <div
                className="cl-heading"
                role="treeitem"
                aria-level={depth(folder) + 1}
                aria-expanded={expanded.has(folder.id)}
                data-tree-key={"folder:" + folder.id}
                data-tree-parent={folder.parentId ? "folder:" + folder.parentId : undefined}
                tabIndex={tabStop === "folder:" + folder.id ? 0 : -1}
                onFocus={() => setTreeFocus("folder:" + folder.id)}
                onClick={(e) => {
                  setTreeFocus("folder:" + folder.id);
                  e.currentTarget.focus({ preventScroll: true });
                  toggle(folder.id);
                }}
                draggable={!!folder.id}
                onDragStart={(e) => {
                  if (!folder.id) return;
                  setOpen(null);
                  setDragFolder(folder.id);
                  e.dataTransfer.effectAllowed = "move";
                  e.dataTransfer.setData("text/plain", folder.name);
                }}
                onDragEnd={() => {
                  setDragFolder(null);
                  setDrop(null);
                }}
              >
                <ChevronRight
                  size={14}
                  className="cl-chevron"
                  data-open={expanded.has(folder.id) ? "" : undefined}
                  aria-hidden="true"
                />
                <span className="cl-title" dir="auto" title={folder.name}>
                  {folder.name}
                </span>
                {!expanded.has(folder.id) && holdsNeedsYou(folder.id) && (
                  <StatusDot kind="question" />
                )}
              </div>
              {folder.id && (
                <DropdownMenu
                  open={previewMenu === folder.id || undefined}
                  modal={previewMenu ? false : undefined}
                >
                  <DropdownMenuTrigger
                    render={
                      <Button
                        variant="ghost"
                        size="icon"
                        className="cl-folder-more"
                        aria-label={`More for folder ${folder.name}`}
                      />
                    }
                  >
                    <Ellipsis size={ROW_ICON} />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent
                    className="cl-menu w-max"
                    container={menuContainer}
                    collisionAvoidance={previewMenu ? { side: "none" } : undefined}
                    aria-label={`More for folder ${folder.name}`}
                  >
                    {folderActions(dropdownParts)}
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            </>
          );
          return (
            <section
              role="none"
              key={(headed ? "folder:" : "chats:") + folder.id}
              className={
                "cl-folder" +
                (headed || !folder.id ? "" : " cl-folder-chats") +
                ((drop === "folder:" + folder.id || previewRows?.[folder.id] === "target") &&
                (headed || !folder.id)
                  ? " cl-drop-target"
                  : "") +
                (headed && drop === "folder-before:" + folder.id ? " cl-drop-before" : "") +
                (headed && drop === "folder-after:" + folder.id ? " cl-drop-after" : "") +
                (dragFolder === folder.id || previewRows?.[folder.id] === "dragging"
                  ? " cl-dragging"
                  : "")
              }
              data-folder={folder.id}
              style={{ "--tree-depth": depth(folder) } as React.CSSProperties}
              onDragOver={(e) => {
                if (drag) {
                  e.preventDefault();
                  setDrop("folder:" + folder.id);
                } else if (dragFolder) {
                  const place = folderDrop(e, folder);
                  if (place) e.preventDefault();
                  setDrop(place);
                }
              }}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node)) setDrop(null);
              }}
              onDrop={(e) => {
                e.preventDefault();
                if (drag) {
                  void move(drag, folder.id);
                } else if (dragFolder) {
                  const place = folderDrop(e, folder);
                  if (place === "folder:" + folder.id)
                    void moveFolder(dragFolder, undefined, folder.id || null);
                  else if (place) {
                    // After a folder is before the one that follows it, or at the end.
                    const before = place.startsWith("folder-after:")
                      ? siblings[folderIndex + 1]?.id
                      : folder.id;
                    if (before !== dragFolder)
                      void moveFolder(dragFolder, before, folder.parentId ?? null);
                  }
                }
                setDrag(null);
                setDragFolder(null);
                setDrop(null);
              }}
            >
              {headed && renaming === folder.id ? (
                <form className="cl-rename-inline" onSubmit={submit}>
                  <Input
                    ref={inputRef}
                    aria-label="Folder name"
                    dir="auto"
                    data-preview={previewRename ? "focus" : undefined}
                    value={name}
                    required
                    onChange={(e) => {
                      setName(e.target.value);
                      setError("");
                    }}
                    onBlur={() => {
                      if (!leaving.current) submit(undefined, false);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        e.preventDefault();
                        leaving.current = true;
                        closeForm();
                      }
                    }}
                  />
                  {error && (
                    <span className="cl-error" role="status">
                      {error}
                    </span>
                  )}
                </form>
              ) : (
                headed && (
                  <ContextMenu>
                    <ContextMenuTrigger
                      render={
                        <div className="cl-heading-row" data-preview={previewRows?.[folder.id]} />
                      }
                    >
                      {heading}
                    </ContextMenuTrigger>
                    <ContextMenuContent
                      className="cl-menu w-max"
                      aria-label={`More for folder ${folder.name}`}
                    >
                      {folderActions(contextParts)}
                    </ContextMenuContent>
                  </ContextMenu>
                )
              )}
              {listed && (
                <SidebarMenu role="none" className="cl-drop-zone" data-folder={folder.id}>
                  {(items[folder.id] || []).map((id, index, ids) => {
                    const chat = byId.get(id);
                    if (!chat) return null;
                    return (
                      <ChatRow
                        key={id}
                        id={id}
                        title={chat.title}
                        status={statusFor(id)}
                        selected={active === id}
                        tabStop={tabStop === "chat:" + id}
                        folderId={folder.id}
                        level={folder.id ? folderDepth + 2 : 1}
                        next={ids[index + 1]}
                        dragging={drag === id}
                        dropBefore={drop === "before:" + id}
                        dropAfter={drop === "after:" + id}
                        menuOpen={previewMenu === "chat:" + id || open === id}
                        canWorkingFolder={!!onChatFolder}
                        canAddToContext={!!onAddToContext}
                        folders={layout.folders}
                        previewMenu={!!previewMenu}
                        previewRow={previewRows?.[id]}
                        previewSubmenu={previewSubmenu === "chat:" + id}
                        previewSubmenuHeld={!!previewSubmenu}
                        menuContainer={menuContainer}
                        actions={rowActions}
                      />
                    );
                  })}
                  {!folder.id && layoutReady && !chats.length && !layout.folders.length && (
                    <li className="cl-empty" role="none">
                      No chats yet. <span className="cl-nowrap">⌘N starts one.</span>
                    </li>
                  )}
                  {folder.id &&
                    !(items[folder.id] || []).length &&
                    !layout.folders.some((child) => child.parentId === folder.id) && (
                      <li className="cl-empty" role="none">
                        No chats yet
                      </li>
                    )}
                </SidebarMenu>
              )}
            </section>
          );
        })}
      </div>
    </aside>
  );
}
