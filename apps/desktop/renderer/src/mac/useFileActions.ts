import { useLayoutEffect, useRef, useState } from "react";
import type { FileActionRequest } from "../../../src/file-action-types";

export type ActionTarget = { path: string; folder: boolean };
type Picked = { target: ActionTarget; identity: string; kind: "copy" | "move" };
type Confirmation = Omit<Picked, "kind">;
const name = (relative: string) => relative.split("/").at(-1)!;

export function useFileActions(
  chatId: string,
  folder: string | null,
  refresh: (removed?: string, destination?: string) => void,
) {
  const [clipboard, setClipboard] = useState<Picked | null>(null);
  const [confirm, setConfirm] = useState<Confirmation | null>(null);
  const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const scope = useRef<{ chatId: string; folder: string | null } | null>(null);
  const visible = useRef(false);
  const pending = useRef(false);
  const completed = useRef<{ removed?: string; destination?: string }[]>([]);
  const latest = useRef(refresh);
  useLayoutEffect(() => {
    latest.current = refresh;
  });
  useLayoutEffect(() => {
    if (scope.current?.chatId !== chatId || scope.current.folder !== folder) {
      scope.current = { chatId, folder };
      pending.current = false;
      completed.current = [];
      setBusy(false);
      setNotice(null);
    }
    setClipboard(null);
    setConfirm(null);
    visible.current = true;
    for (const result of completed.current) latest.current(result.removed, result.destination);
    completed.current = [];
    return () => {
      visible.current = false;
    };
  }, [chatId, folder]);
  const reconcile = (removed?: string, destination?: string) => {
    if (visible.current) latest.current(removed, destination);
    else completed.current.push({ removed, destination });
  };
  const clear = () => {
    setClipboard(null);
    setNotice(null);
  };
  const tell = (text: string, error = false) => setNotice({ text, error });
  const run = async (request: FileActionRequest) => {
    if (pending.current || !visible.current || !scope.current) return;
    const view = scope.current;
    pending.current = true;
    setBusy(true);
    try {
      const answer = await window.jai.fileAction(request);
      if (scope.current !== view) return;
      if (answer.ok) return answer;
      const item = name(request.source);
      if (answer.code === "changed") {
        if (clipboard?.target.path === request.source) clear();
        reconcile(undefined, "destination" in request ? request.destination : undefined);
        tell(`“${item}” or its folder changed. Try again from the file tree.`, true);
      } else if (answer.code === "partial") {
        reconcile(undefined, "destination" in request ? request.destination : undefined);
        tell(
          `Couldn’t finish copying “${item}”. The destination may contain a partial copy.`,
          true,
        );
      } else {
        const messages = {
          exists: `“${item}” already exists in the destination. Nothing was replaced.`,
          descendant: "You can’t paste a folder into itself.",
          unsafe:
            "This action isn’t available for links, Git metadata, or items outside the workspace.",
          failed: `Couldn’t ${request.kind === "trash" ? "move to Trash" : request.kind === "inspect" ? "open" : request.kind} “${item}”.`,
        };
        tell(messages[answer.code], true);
      }
    } catch {
      if (scope.current === view) tell("File action failed. Try again from the file tree.", true);
    } finally {
      if (scope.current === view) {
        pending.current = false;
        setBusy(false);
      }
    }
  };
  return {
    available: Boolean(folder && window.jai.fileAction),
    clipboard,
    confirm,
    notice,
    busy,
    clear,
    cancelTrash: () => setConfirm(null),
    async pick(kind: "copy" | "move" | "trash", target: ActionTarget) {
      if (!folder) return;
      const view = scope.current;
      const inspected = await run({ kind: "inspect", chatId, folder, source: target.path });
      if (!inspected?.identity || scope.current !== view || !visible.current) return;
      if (kind === "trash") setConfirm({ target, identity: inspected.identity });
      else {
        setClipboard({ kind, target, identity: inspected.identity });
        tell(
          kind === "move"
            ? `Cut “${name(target.path)}”. Choose a folder to move it to.`
            : `Copied “${name(target.path)}”. Choose a folder to paste it into.`,
        );
      }
    },
    async paste(destination: string) {
      if (!folder || !clipboard) return;
      const { kind, target, identity } = clipboard;
      const view = scope.current;
      const answer = await run({
        kind,
        chatId,
        folder,
        source: target.path,
        destination,
        identity,
      });
      if (!answer || scope.current !== view) return;
      if (kind === "move") setClipboard(null);
      reconcile(kind === "move" ? target.path : undefined, destination);
      tell(
        `${kind === "move" ? "Moved" : "Copied"} “${name(target.path)}” to ${name(destination || folder)}.`,
      );
    },
    async trash() {
      if (!folder || !confirm) return;
      const { target, identity } = confirm;
      setConfirm(null);
      const view = scope.current;
      const answer = await run({ kind: "trash", chatId, folder, source: target.path, identity });
      if (!answer || scope.current !== view) return;
      if (
        clipboard?.target.path === target.path ||
        clipboard?.target.path.startsWith(`${target.path}/`)
      )
        setClipboard(null);
      reconcile(target.path);
      tell(`Moved “${name(target.path)}” to Trash.`);
    },
  };
}
