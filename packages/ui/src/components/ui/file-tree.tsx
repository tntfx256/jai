import * as React from "react";
import { ChevronRight } from "lucide-react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@jai/ui/lib/utils";

/**
 * A file tree in the shadcn manner (data-slot, cva, cn, the app's tokens). It follows shadcn's file-tree recipe for the look (a ghost,
 * small button's row; a chevron that turns 90° when a folder is open) and the WAI-ARIA tree pattern for the semantics: the tree is flat,
 * and each row says its level, size and position, so a long folder can be windowed (docs/file-explorer-plan.md, decision 10).
 * State (open, selected, focus) belongs to the caller; the rows only draw it.
 */

export type GitStatus =
  | "added"
  | "modified"
  | "deleted"
  | "renamed"
  | "untracked"
  | "ignored"
  | "conflicted";

const fileTreeItemVariants = cva(
  "group/row relative flex h-[22px] w-full min-w-0 cursor-default items-center gap-1 rounded-md pr-1.5 text-[13px] leading-none outline-none select-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:ring-inset aria-selected:bg-[color-mix(in_srgb,var(--fg)_12%,transparent)] data-[preview=focus]:ring-2 data-[preview=focus]:ring-ring/40 data-[preview=focus]:ring-inset data-[preview=hover]:bg-muted",
  {
    variants: {
      git: {
        none: "text-foreground",
        added: "text-git-added",
        modified: "text-git-modified",
        deleted: "text-git-deleted",
        renamed: "text-git-renamed",
        untracked: "text-git-untracked",
        ignored: "text-git-ignored",
        conflicted: "text-git-conflicted",
      },
    },
    defaultVariants: { git: "none" },
  },
);

function FileTree({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      role="tree"
      data-slot="file-tree"
      className={cn("flex min-w-0 flex-col gap-px", className)}
      {...props}
    />
  );
}

type ItemProps = Omit<React.ComponentProps<"div">, "children"> &
  VariantProps<typeof fileTreeItemVariants> & {
    kind: "folder" | "file";
    name: string;
    /** Zero for a row of the folder itself. */ depth: number;
    open?: boolean;
    selected?: boolean;
    icon: React.ReactNode;
    /** The status spoken for a coloured row ("modified"); the colour is never the only cue. */ statusLabel?: string;
    /** Draws a state at rest: the design boards. */ preview?: "hover" | "focus";
    setSize?: number;
    position?: number;
    trailing?: React.ReactNode;
  };

/**
 * A name that is cut in the middle, not at the end (Apple's HIG for outline views): the stem gives way and the extension stays, so a long
 * name still says what kind of file it is. A folder's name is cut at the end.
 */
function FileTreeName({ name, kind }: { name: string; kind: "folder" | "file" }) {
  const dot = name.lastIndexOf(".");
  const split = kind === "file" && dot > 0 && name.length - dot <= 12;
  return (
    <span className="flex min-w-0 flex-1" title={name} data-slot="file-tree-name">
      <span className="min-w-0 truncate">{split ? name.slice(0, dot) : name}</span>
      {split && <span className="shrink-0">{name.slice(dot)}</span>}
    </span>
  );
}

function FileTreeItem({
  className,
  git,
  kind,
  name,
  depth,
  open,
  selected,
  icon,
  statusLabel,
  preview,
  setSize,
  position,
  trailing,
  style,
  ...props
}: ItemProps) {
  return (
    <div
      role="treeitem"
      data-slot="file-tree-item"
      data-kind={kind}
      data-preview={preview}
      aria-level={depth + 1}
      aria-setsize={setSize}
      aria-posinset={position}
      aria-expanded={kind === "folder" ? Boolean(open) : undefined}
      aria-selected={Boolean(selected)}
      className={cn(fileTreeItemVariants({ git }), className)}
      style={{ paddingLeft: 4 + depth * 8, ...style }}
      {...props}
    >
      {kind === "folder" ? (
        <ChevronRight
          aria-hidden="true"
          className={cn(
            "size-4 shrink-0 text-muted-foreground transition-transform",
            open && "rotate-90",
          )}
        />
      ) : (
        <span aria-hidden="true" className="size-4 shrink-0" />
      )}
      <span aria-hidden="true" className="flex size-4 shrink-0 items-center justify-center">
        {icon}
      </span>
      <FileTreeName name={name} kind={kind} />
      {statusLabel && <span className="sr-only">, {statusLabel}</span>}
      {trailing}
    </div>
  );
}

export { FileTree, FileTreeItem, fileTreeItemVariants };
