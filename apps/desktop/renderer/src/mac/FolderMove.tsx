import { CircleAlert, FolderOpen, FolderX } from "lucide-react";

/**
 * The line a chat leaves where it moved its working folder, or could not (docs/design/chat-folder.md). Its commands and file tools,
 * Files and Terminal use the folder from there on.
 */
export function FolderMove({
  kind,
  folder,
  branch,
}: {
  kind: "moved" | "back" | "gone" | "refused";
  folder: string;
  branch?: string;
}) {
  const Icon = kind === "gone" ? FolderX : kind === "refused" ? CircleAlert : FolderOpen;
  const name = <strong>{folder}</strong>;
  const on = branch ? ` on ${branch}` : "";
  return (
    <p className="ws-folder-move">
      <Icon size={14} aria-hidden="true" />
      <span>
        {kind === "moved" ? (
          <>
            Now working in {name}
            {on}
          </>
        ) : kind === "back" ? (
          <>
            Back in {name}
            {on}
          </>
        ) : kind === "gone" ? (
          <>The worktree was removed. Back in {name}.</>
        ) : (
          <>
            Could not move to {name}: it is not part of this project. Change the folder yourself in
            the title bar.
          </>
        )}
      </span>
    </p>
  );
}
