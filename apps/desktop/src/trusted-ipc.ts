import type { IpcMain, IpcMainEvent, IpcMainInvokeEvent, WebContents } from "electron";
import { officialDesktopMethod } from "@jai/chat-state/desktop-session";
import type { createOrderedHost } from "@jai/chat-state/ordered-session";

/** Every renderer-originating handler must come from the main renderer's own top-level document. */
export function trustedRenderer(
  event: Pick<IpcMainInvokeEvent, "sender" | "senderFrame">,
  contents: WebContents | undefined,
  documentUrl: string,
): boolean {
  return Boolean(
    contents &&
    !contents.isDestroyed() &&
    event.sender === contents &&
    event.senderFrame &&
    event.senderFrame === contents.mainFrame &&
    event.senderFrame.url === documentUrl,
  );
}

/** Wrap registration once so an individual handler cannot forget the sender check. */
export function protectIpc(
  ipc: Pick<IpcMain, "handle" | "on" | "removeHandler">,
  contents: () => WebContents | undefined,
  documentUrl: string,
  host?: ReturnType<typeof createOrderedHost<{ channel: string; payload: unknown }>>,
) {
  const capabilities = new Set<string>();
  return {
    capabilities: () => [...capabilities],
    handle(channel: string, listener: (event: IpcMainInvokeEvent, ...args: any[]) => unknown) {
      const domain = Boolean(host && officialDesktopMethod(channel));
      if (domain) capabilities.add(channel);
      ipc.handle(channel, (event, ...args) => {
        if (!trustedRenderer(event, contents(), documentUrl)) throw new Error("Not allowed");
        if (!domain || !host) return listener(event, ...args);
        const [sessionId, ...parameters] = args;
        return host.dispatch(sessionId, () => listener(event, ...parameters));
      });
    },
    on(channel: string, listener: (event: IpcMainEvent, ...args: any[]) => void) {
      ipc.on(channel, (event, ...args) => {
        if (trustedRenderer(event, contents(), documentUrl)) listener(event, ...args);
      });
    },
    removeHandler(channel: string) {
      capabilities.delete(channel);
      ipc.removeHandler(channel);
    },
  };
}
