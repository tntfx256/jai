import { isTrustedSender } from "./browser-ipc.ts";
import { assertValidId } from "./attachment-ipc.ts";
import {
  screenFileName,
  type DisplayLike,
  type ScreenCapture,
  type ScreenOutcome,
} from "./screen-capture.ts";
import type { AttachmentSummary } from "@jai/plugin-api/contracts";

/**
 * Taking a picture of the screen, from the composer's Attach screen button and from the menu bar icon's Ask About This Screen
 * (docs/design/fullscreen-overlay.md). The window's own page is the only caller of the channels (as in permissions-ipc.ts); a page that is
 * not the main window's top frame is refused. Nothing is sent to a model here: the picture becomes a draft attachment, which goes with the
 * message when the person presses Send.
 *
 * - Composer path (`jai:screen-attach`): JAI's window steps aside for the moment the picture takes, on the display it is on, and the picture
 *   is added to the chat the button was pressed in. With Screen Recording off, macOS is asked (the first time), and the answer is a code.
 *   One at a time, bound to the chat of the press; `jai:screen-cancel` drops the one that waits, brings JAI's window back at once, and
 *   what arrives after it is dropped. The window is away for about a second at most (screen-capture.ts `slowMs`): a picture that macOS
 *   holds back does not keep the notice that says so, and its Cancel, out of sight.
 * - Menu path (`ask`): the picture of the display the pointer is on is taken BEFORE JAI is shown, so JAI is not in it (after a moment, so the
 *   icon's menu has faded out of the picture); if JAI is on screen it steps aside as on the composer path. The window is then shown and the
 *   page is told; it opens a new chat and takes the picture into it (`jai:screen-pending`, then `jai:screen-attach-pending`). If the picture has
 *   not come after about a second, JAI is shown anyway and the page is told "waiting" (a new chat with the waiting notice and its Cancel);
 *   the picture goes into that chat when it arrives, or is dropped if Cancel was pressed. Access off: nothing is taken and macOS is not asked; the page gets the
 *   code, opens a new chat and says how to turn it on. The picture is held here, in memory, until it is taken into a chat or replaced.
 * - Every answer is a plain code; no text of the system reaches the page.
 */
type Sender = { sender: unknown; senderFrame?: { url?: string } | null };
type MainContents = { mainFrame?: unknown; isDestroyed(): boolean } | null | undefined;

export type ScreenReply =
  | { kind: "ok"; attachment: AttachmentSummary }
  | { kind: "needs-access" | "needs-reopen" | "failed" | "cancelled" | "busy" };
/** What the menu path left for the page: the code only, never the picture. */
export type PendingScreen = {
  kind: "ok" | "needs-access" | "needs-reopen" | "failed" | "waiting";
} | null;

export type ScreenIpcDeps = {
  capture: Pick<ScreenCapture, "capture" | "requestAccess">;
  engine: {
    addDraftAttachment(
      chatId: string,
      input: { filename: string; bytes: Uint8Array; mimeTypeHint?: string },
    ): Promise<AttachmentSummary>;
  };
  mainContents: () => MainContents;
  /** The display JAI's window is on, and the one the pointer is on. */
  windowDisplay: () => DisplayLike;
  pointerDisplay: () => DisplayLike;
  windowVisible: () => boolean;
  /** JAI's window leaves the picture and, once it is gone from the screen, this returns what brings it back. */
  stepAside: () => Promise<() => void>;
  /** Shows JAI's window, in front, with the keyboard. */
  show: () => void;
  /** Tells the page there is something for it from the menu path. */
  poke: () => void;
  /** A pause, in milliseconds: the icon's menu fades out before the picture of the menu path is taken. Tests make it instant. */
  wait?: (ms: number) => Promise<void>;
};

/** How long the icon's menu takes to fade out of the picture. */
export const MENU_FADE_MS = 150;

export function createScreenIpc(deps: ScreenIpcDeps) {
  const guard = (event: Sender) => {
    if (!isTrustedSender(event, deps.mainContents())) throw new Error("Not allowed");
  };
  /** The composer's request that is running, if one is. */
  let current: { cancelled: boolean; abort: AbortController } | null = null;
  /** The menu path's capture that is running, so Cancel can reach it too. */
  let menu: { cancelled: boolean; abort: AbortController } | null = null;
  const wait =
    deps.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  /** The menu path's: what was taken (the bytes stay here) or why not. */
  let held: ScreenOutcome | { kind: "waiting" } | null = null;
  /** The page has been told of `held` (it asks when it is poked and when it starts: the second ask finds nothing). */
  let told = false;

  const toAttachment = (chatId: string, picture: Extract<ScreenOutcome, { kind: "ok" }>) =>
    deps.engine.addDraftAttachment(chatId, {
      filename: screenFileName(picture.at),
      bytes: picture.png,
      mimeTypeHint: "image/png",
    });

  async function attach(chatId: string): Promise<ScreenReply> {
    if (current) return { kind: "busy" };
    const mine = (current = { cancelled: false, abort: new AbortController() });
    try {
      let outcome: ScreenOutcome = await deps.capture.capture(deps.windowDisplay(), {
        aside: deps.windowVisible() ? deps.stepAside : undefined,
        signal: mine.abort.signal,
      });
      // Off: macOS is asked, here, because the person pressed the button. It waits for the answer, within a time limit.
      if (outcome.kind === "needs-access") outcome = await deps.capture.requestAccess();
      if (mine.cancelled) return { kind: "cancelled" };
      if (outcome.kind !== "ok") return { kind: outcome.kind };
      try {
        const attachment = await toAttachment(chatId, outcome);
        // A picture is never added after Cancel, whatever the time it took.
        return mine.cancelled ? { kind: "cancelled" } : { kind: "ok", attachment };
      } catch {
        return { kind: "failed" };
      }
    } catch {
      return { kind: "failed" };
    } finally {
      if (current === mine) current = null;
    }
  }

  async function attachPending(chatId: string): Promise<ScreenReply> {
    const picture = held;
    held = null;
    if (!picture || picture.kind !== "ok") return { kind: "failed" };
    try {
      return { kind: "ok", attachment: await toAttachment(chatId, picture) };
    } catch {
      return { kind: "failed" };
    }
  }

  /** The menu item. */
  async function ask(): Promise<void> {
    if (menu) return;
    const mine = (menu = { cancelled: false, abort: new AbortController() });
    try {
      const visible = deps.windowVisible();
      // Not on screen: the menu that was clicked is still fading out, and would be in the picture. (On screen, the step-aside waits longer.)
      if (!visible) await wait(MENU_FADE_MS);
      if (mine.cancelled) return;
      let outcome: ScreenOutcome;
      try {
        outcome = await deps.capture.capture(deps.pointerDisplay(), {
          aside: visible ? deps.stepAside : undefined,
          signal: mine.abort.signal,
          // Not back yet: JAI is shown now, with a new chat that says macOS is asking, and the picture goes there when it comes.
          onSlow: () => {
            if (mine.cancelled) return;
            held = { kind: "waiting" };
            told = false;
            deps.show();
            deps.poke();
          },
        });
      } catch {
        outcome = { kind: "failed" };
      }
      if (mine.cancelled) return;
      held = outcome;
      told = false;
      deps.show();
      deps.poke();
    } finally {
      if (menu === mine) menu = null;
    }
  }

  const handle = {
    "jai:screen-attach": async (event: Sender, chatId: unknown): Promise<ScreenReply> => {
      guard(event);
      return attach(assertValidId(chatId, "chatId"));
    },
    "jai:screen-cancel": (event: Sender) => {
      guard(event);
      for (const running of [current, menu]) {
        if (!running) continue;
        running.cancelled = true;
        running.abort.abort();
      }
      current = null;
      menu = null;
      held = null;
    },
    /** What the menu path found, once: the code. The picture stays for `jai:screen-attach-pending`. */
    "jai:screen-pending": (event: Sender): PendingScreen => {
      guard(event);
      if (!held || told) return null;
      const { kind } = held;
      // A code that is not a picture is spent when it is read (waiting too: the page is told again when the picture, or why there is none,
      // is there); a picture waits for the chat that is made for it.
      if (kind === "ok") told = true;
      else held = null;
      return { kind };
    },
    "jai:screen-attach-pending": async (event: Sender, chatId: unknown): Promise<ScreenReply> => {
      guard(event);
      return attachPending(assertValidId(chatId, "chatId"));
    },
  };
  return { handle, ask, attach };
}
export type ScreenIpc = ReturnType<typeof createScreenIpc>;

/** What of Electron's `ipcMain` the registration needs. */
type IpcMainLike = {
  handle(channel: string, listener: (event: any, ...args: any[]) => unknown): unknown;
};
/** Registers the channels on `ipcMain`: main.ts does it with the app's. */
export function registerScreenIpc(ipcMain: IpcMainLike, ipc: ScreenIpc) {
  for (const [channel, handler] of Object.entries(ipc.handle))
    ipcMain.handle(channel, (event, ...args) =>
      (handler as (...a: unknown[]) => unknown)(event, ...args),
    );
}
