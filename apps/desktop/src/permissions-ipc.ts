import { isTrustedSender } from "./browser-ipc.ts";
import { isPermissionRow, type PermissionRow, type Permissions } from "./permissions.ts";

/**
 * The IPC surface of Settings > Permissions (permissions.ts). Every call checks who is asking, as the Browser's channels do: only the
 * main window's own page (its top frame, loaded from the app's file). Each one answers a plain code and never throws the system's text
 * at the window: a row id that is not one of the six is `failed` and never reaches the module, and anything the module throws is
 * `failed` too. Nothing here is given to the engine or to a tool an agent calls (permissions-ipc.test.mjs).
 */
type Sender = { sender: unknown; senderFrame?: { url?: string } | null };
type MainContents = { mainFrame?: unknown; isDestroyed(): boolean } | null | undefined;

export type PermissionsIpcDeps = {
  permissions: Permissions;
  mainContents: () => MainContents;
};

export function createPermissionsIpc(deps: PermissionsIpcDeps) {
  const { permissions } = deps;
  const guard = (event: Sender) => {
    if (!isTrustedSender(event, deps.mainContents())) throw new Error("Not allowed");
  };
  /** A call about one row: the id is checked first, and a throw is a code. */
  const about =
    <Answer extends string>(run: (row: PermissionRow) => Promise<Answer>) =>
    async (event: Sender, row: unknown): Promise<Answer | "failed"> => {
      guard(event);
      if (!isPermissionRow(row)) return "failed";
      try {
        return await run(row);
      } catch {
        return "failed";
      }
    };

  const handle = {
    "jai:permissions-status": async (event: Sender) => {
      guard(event);
      return permissions.status();
    },
    "jai:permissions-request": about((row) => permissions.request(row)),
    "jai:permissions-revoke": about((row) => permissions.revoke(row)),
    "jai:permissions-open": about((row) => permissions.open(row)),
    "jai:permissions-reopen": async (event: Sender) => {
      guard(event);
      return permissions.reopen();
    },
  };
  return { handle };
}

/** What of Electron's `ipcMain` the registration needs. */
type IpcMainLike = {
  handle(channel: string, listener: (event: any, ...args: any[]) => unknown): unknown;
};
/** Registers the channels on `ipcMain`: main.ts does it with the app's. */
export function registerPermissionsIpc(
  ipcMain: IpcMainLike,
  ipc: ReturnType<typeof createPermissionsIpc>,
) {
  for (const [channel, handler] of Object.entries(ipc.handle))
    ipcMain.handle(channel, (event, ...args) =>
      (handler as (...a: unknown[]) => unknown)(event, ...args),
    );
}
