import * as React from "react";
import { CircleAlert, FolderOpen, X } from "lucide-react";
import { Button } from "@jai/ui/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@jai/ui/components/ui/dialog";
import { folderName, shortPath } from "./folderPaths";
import { cleanIpcErrorMessage } from "./attachmentHelpers";

/** The folder it takes when it has none of its own, and whose that is. */
export type Inherited = { name: string; path: string } | null;

/** Where chats work: the folder chosen here, else the one it takes from a folder above it, with Choose, Change and Clear. */
export function WorkingFolderField({
  path,
  inherited = null,
  missing = false,
  none = "None",
  note,
  label = true,
  disabled = false,
  onChoose,
  onClear,
}: {
  path: string | null;
  inherited?: Inherited;
  missing?: boolean;
  /** What having no folder at all is called. */
  none?: string;
  note: string;
  /** Off where the dialog's title already says it. */
  label?: boolean;
  disabled?: boolean;
  onChoose: () => void;
  onClear: () => void;
}) {
  const id = React.useId();
  const choose = React.useRef<HTMLButtonElement>(null);
  const shown = path ?? inherited?.path ?? null;
  return (
    <div
      className="grid gap-1.5"
      role="group"
      aria-label={label ? undefined : "Working folder"}
      aria-labelledby={label ? id : undefined}
    >
      {label && <span id={id}>Working folder</span>}
      <div className="flex min-w-0 items-center gap-2 rounded-xl border border-border py-1 pr-1 pl-2.5">
        <FolderOpen aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        <span
          className={"min-w-0 flex-1 truncate " + (path ? "" : "text-muted-foreground")}
          title={shown ?? undefined}
        >
          {shown ? shortPath(shown) : none}
        </span>
        {path && (
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label="Clear working folder"
            title="Clear"
            disabled={disabled}
            onClick={() => {
              // Clear goes with the path: the button beside it takes focus.
              choose.current?.focus();
              onClear();
            }}
          >
            <X />
          </Button>
        )}
        <Button
          ref={choose}
          type="button"
          size="sm"
          variant="outline"
          disabled={disabled}
          onClick={onChoose}
        >
          {path ? "Change…" : "Choose…"}
        </Button>
      </div>
      {missing ? (
        <p className="text-xs text-(--t-red)" role="alert">
          This folder is gone. Choose another; until then, chats here can’t reply.
        </p>
      ) : (
        <p className="text-xs text-muted-foreground">
          {!path && inherited ? `From “${inherited.name}”. ${note}` : note}
        </p>
      )}
    </div>
  );
}

/** A folder, or a chat, whose working folder is being chosen. */
export type WorkingFolderTarget = {
  kind: "folder" | "chat";
  id: string;
  name: string;
  /** Its own, when it has one. */
  path: string | null;
  /** What it takes without its own. */
  inherited: Inherited;
  /** The folder it has now is gone. */
  missing?: boolean;
};

/** Working Folder… of a folder or a chat. Nothing changes until Save. */
export function WorkingFolderDialog({
  target,
  chooseFolder,
  onSave,
  onClose,
  container,
  finalFocus,
  preview = false,
}: {
  target: WorkingFolderTarget | null;
  chooseFolder: () => Promise<string | null>;
  onSave: (target: WorkingFolderTarget, path: string | null) => Promise<void>;
  onClose: () => void;
  container?: HTMLElement | null;
  finalFocus?: React.RefObject<HTMLElement | null>;
  preview?: boolean;
}) {
  // What it says while it closes: the target it was opened for.
  const last = React.useRef(target);
  if (target) last.current = target;
  const shown = last.current;
  const [path, setPath] = React.useState<string | null>(target?.path ?? null);
  const [pending, setPending] = React.useState(false);
  const [error, setError] = React.useState("");
  React.useEffect(() => {
    if (!target) return;
    setPath(target.path);
    setError("");
  }, [target]);
  if (!shown) return null;
  const changed = path !== shown.path;
  const attempt = async (step: () => Promise<void>) => {
    setPending(true);
    setError("");
    try {
      await step();
    } catch (e) {
      setError(cleanIpcErrorMessage(e));
    } finally {
      setPending(false);
    }
  };
  const chat = shown.kind === "chat";
  return (
    <Dialog
      open={target !== null}
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
      modal={!preview}
    >
      <DialogContent
        data-sidebar-dialog=""
        container={container}
        initialFocus={preview ? false : undefined}
        finalFocus={preview ? false : finalFocus}
        showCloseButton={false}
        className="gap-4 sm:max-w-sm"
      >
        <DialogHeader>
          <DialogTitle>Working Folder</DialogTitle>
          <DialogDescription>
            {chat
              ? `“${shown.name}” and its agents run commands here.`
              : `Chats in “${shown.name}” work here, unless a chat has its own.`}
          </DialogDescription>
        </DialogHeader>
        <WorkingFolderField
          label={false}
          path={path}
          inherited={shown.inherited}
          missing={Boolean(shown.missing) && !changed}
          none={chat ? "Private folder" : "None"}
          note={
            chat
              ? path
                ? shown.inherited
                  ? `Clear it to use ${shown.inherited.name}’s folder.`
                  : "Clear it to use a folder JAI keeps for this chat alone."
                : shown.inherited
                  ? "Choose another for this chat only."
                  : "Commands run in a folder JAI keeps for this chat alone."
              : "A chat at work finishes its reply where it is."
          }
          disabled={pending}
          onChoose={() =>
            void attempt(async () => {
              const folder = await chooseFolder();
              if (folder) setPath(folder);
            })
          }
          onClear={() => setPath(null)}
        />
        {error && (
          <p role="alert" className="text-(--t-red)">
            {error}
          </p>
        )}
        <DialogFooter>
          <DialogClose render={<Button type="button" variant="ghost" disabled={pending} />}>
            Cancel
          </DialogClose>
          <Button
            type="button"
            disabled={pending}
            onClick={() =>
              void attempt(async () => {
                if (changed) await onSave(shown, path);
                onClose();
              })
            }
          >
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Where the open chat works, beside its title: what its commands can touch is always in view. It opens Working Folder…. */
export function WorksIn({
  folder,
  missing = false,
  worktree,
  onOpen,
  preview,
}: {
  folder: string | null;
  missing?: boolean;
  /** Where the folder is a worktree the chat moved to: its project and branch, which say more than the worktree's folder name. */
  worktree?: { project: string; branch: string };
  onOpen: (trigger: HTMLElement) => void;
  /** Design preview only. */ preview?: "hover" | "focus";
}) {
  const name = worktree?.project ?? (folder ? folderName(folder) : "Private folder");
  const Icon = missing ? CircleAlert : FolderOpen;
  return (
    <button
      type="button"
      className="ws-works-in"
      data-state={missing ? "missing" : undefined}
      data-worktree={worktree ? "" : undefined}
      data-preview={preview}
      title={folder ?? undefined}
      aria-label={
        missing
          ? `Working folder ${name} not found. Change…`
          : folder
            ? `Working folder ${name}. Change…`
            : "Private folder. Change…"
      }
      onClick={(event) => onOpen(event.currentTarget)}
    >
      <Icon size={13} aria-hidden="true" />
      <span>{missing ? `${name} not found` : name}</span>
      {worktree && <span className="ws-works-branch">{worktree.branch}</span>}
    </button>
  );
}
