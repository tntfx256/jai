import * as React from "react";
import { Button } from "@jai/ui/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@jai/ui/components/ui/dialog";
import { Input } from "@jai/ui/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@jai/ui/components/ui/native-select";
import type { CreationKind } from "./JaiMenu";
import { WorkingFolderField } from "./WorkingFolder";
import { folderPath, inheritedFolder, type PlacedFolder } from "./folderPaths";
import { cleanIpcErrorMessage } from "./attachmentHelpers";

type Props = {
  kind: CreationKind | null;
  /** Lets New Folder choose where its chats work. Without it a folder is made with none. */
  chooseFolder?: () => Promise<string | null>;
  /** Preview only: the state the dialog opens in. */
  initialName?: string;
  initialPlace?: string;
  initialPath?: string | null;
  initialError?: string;
  initialPending?: boolean;
  folders: PlacedFolder[];
  onClose: () => void;
  onCreateFolder: (
    name: string,
    parentId: string | null,
    path: string | null,
  ) => Promise<void> | void;
  onCreateChat: (title: string, folder: string, createFolder: boolean) => Promise<void>;
  container?: HTMLElement | null;
  finalFocus?: React.RefObject<HTMLElement | null>;
  preview?: boolean;
};

/** New Chat and New Folder. */
export function CreationDialog({
  kind,
  chooseFolder,
  initialName = "",
  initialPlace = "",
  initialPath = null,
  initialError = "",
  initialPending = false,
  folders,
  onClose,
  onCreateFolder,
  onCreateChat,
  container,
  finalFocus,
  preview = false,
}: Props) {
  const lastKind = React.useRef<CreationKind>("chat");
  if (kind) lastKind.current = kind;
  const open = kind !== null;
  const isChat = lastKind.current === "chat";
  const [name, setName] = React.useState("");
  const [place, setPlace] = React.useState("");
  const [newFolder, setNewFolder] = React.useState("");
  const [path, setPath] = React.useState<string | null>(null);
  const [pending, setPending] = React.useState(initialPending);
  const [error, setError] = React.useState("");
  const nameInput = React.useRef<HTMLInputElement>(null);
  const folderInput = React.useRef<HTMLInputElement>(null);
  const id = React.useId();
  const addingFolder = isChat && place === "new";

  React.useEffect(() => {
    if (!open) return;
    setName(initialName);
    setPlace(initialPlace);
    setNewFolder("");
    setPath(initialPath);
    setError(initialError);
  }, [open, kind, initialName, initialPlace, initialPath, initialError]);

  React.useEffect(() => {
    if (addingFolder) folderInput.current?.focus();
  }, [addingFolder]);

  async function choose() {
    try {
      const folder = await chooseFolder?.();
      if (folder) setPath(folder);
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    }
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (pending) return;
    const title = name.trim();
    const folder = isChat
      ? addingFolder
        ? newFolder.trim()
        : place.slice("folder:".length)
      : title;
    if (!isChat || addingFolder) {
      if (!folder) {
        setError("Enter a folder name.");
        return;
      }
      if (folders.some((existing) => existing.name.toLowerCase() === folder.toLowerCase())) {
        setError(`A folder named “${folder}” already exists. Choose another name.`);
        return;
      }
    }
    setPending(true);
    setError("");
    try {
      if (isChat) await onCreateChat(title, folder, addingFolder);
      else await onCreateFolder(folder, place || null, path);
      onClose();
    } catch (error) {
      const message = error instanceof Error ? cleanIpcErrorMessage(error) : "";
      setError(
        message ||
          (isChat
            ? "Couldn’t create the chat. Try again."
            : "Couldn’t create the folder. Try again."),
      );
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
      modal={!preview}
    >
      <DialogContent
        container={container}
        initialFocus={preview ? false : nameInput}
        finalFocus={preview ? false : finalFocus}
        showCloseButton={false}
        className="gap-4 sm:max-w-sm"
        aria-describedby={error ? `${id}-error` : undefined}
      >
        <DialogHeader>
          <DialogTitle>{isChat ? "New Chat" : "New Folder"}</DialogTitle>
        </DialogHeader>
        <form className="grid gap-4" onSubmit={submit}>
          <label className="grid gap-1.5">
            Name
            <Input
              ref={nameInput}
              value={name}
              readOnly={pending}
              required={!isChat}
              placeholder={isChat ? "Automatic title" : undefined}
              onChange={(event) => {
                setName(event.target.value);
                setError("");
              }}
            />
          </label>
          <label className="grid gap-1.5">
            {isChat ? "Folder" : "Place"}
            <NativeSelect
              className="w-full"
              disabled={pending}
              value={place}
              onChange={(event) => {
                setPlace(event.target.value);
                setError("");
              }}
            >
              <NativeSelectOption value="">Top Level</NativeSelectOption>
              {folders.map((folder) => (
                <NativeSelectOption
                  key={folder.id}
                  value={isChat ? `folder:${folder.id}` : folder.id}
                >
                  {folderPath(folders, folder)}
                </NativeSelectOption>
              ))}
              {isChat && <NativeSelectOption value="new">New Folder…</NativeSelectOption>}
            </NativeSelect>
          </label>
          {addingFolder && (
            <label className="grid gap-1.5">
              Folder name
              <Input
                ref={folderInput}
                value={newFolder}
                readOnly={pending}
                required
                onChange={(event) => {
                  setNewFolder(event.target.value);
                  setError("");
                }}
              />
            </label>
          )}
          {!isChat && chooseFolder && (
            <WorkingFolderField
              path={path}
              inherited={inheritedFolder(folders, place)}
              note={
                !path && inheritedFolder(folders, place)
                  ? "Choose another to change it."
                  : "Optional. Chats in this folder work here."
              }
              disabled={pending}
              onChoose={() => void choose()}
              onClear={() => setPath(null)}
            />
          )}
          {error && (
            <p id={`${id}-error`} role="alert" className="text-(--t-red)">
              {error}
            </p>
          )}
          <DialogFooter>
            <DialogClose render={<Button type="button" variant="ghost" disabled={pending} />}>
              Cancel
            </DialogClose>
            <Button type="submit" disabled={pending}>
              {pending ? "Creating…" : isChat ? "Create Chat" : "Create Folder"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
