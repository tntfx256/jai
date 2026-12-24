/**
 * The menu bar. The default menu of an Electron app reloads the app's own page with ⌘R and cannot reach the Browser, so the app builds its
 * own: the standard App, File, Edit and Window menus by role (so ⌘C, ⌘V, ⌘A, ⌘Q and the rest keep working everywhere), a View menu
 * whose ⌘R reloads the page in the pane and whose Browser, Files and Terminal items show or hide each pane of the inspector (⇧⌘L, ⇧⌘E, ⌃`),
 * New Tab in File (the Browser's or the Terminal's, whichever is on show), and a Go menu with Back, Forward and Open Location. Every control on
 * the pane is also here (HIG).
 */

import { deviceMenu, type DeviceChoice } from "./browser-devices.ts";

export type BrowserCommand =
  | "back"
  | "forward"
  | "reload"
  | "stop"
  | "location"
  | "new-tab"
  | "toggle-browser"
  | "toggle-files"
  | "toggle-terminal"
  | "notifications"
  | `device:${string}`;
export type MenuState = {
  paneVisible: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  loading: boolean;
  /** The device the tab on show is drawn as, for the Device Size menu's check. */
  device?: DeviceChoice;
};
/** What the menu bar needs to know of the pane: the tab on show (whoever's it is: the viewport says). */
export function menuState(
  browser:
    | {
        shown(): {
          canGoBack: boolean;
          canGoForward: boolean;
          loading: boolean;
          device?: DeviceChoice;
        } | null;
      }
    | undefined,
): MenuState {
  const shown = browser?.shown() ?? null;
  return {
    paneVisible: shown !== null,
    canGoBack: shown?.canGoBack ?? false,
    canGoForward: shown?.canGoForward ?? false,
    loading: shown?.loading ?? false,
    ...(shown?.device ? { device: shown.device } : {}),
  };
}
type Item = {
  id?: string;
  label?: string;
  role?: string;
  accelerator?: string;
  enabled?: boolean;
  click?: () => void;
  type?: "separator" | "checkbox" | "radio";
  checked?: boolean;
  submenu?: Item[];
};

function updateItems(updates: {
  enabled: boolean;
  available: string | null;
  open: () => void;
  toggle: () => void;
}): Item[] {
  return [
    { type: "separator" },
    ...(updates.available
      ? [
          {
            id: "update-available",
            label: `Update Available: ${updates.available}…`,
            click: updates.open,
          },
        ]
      : []),
    {
      id: "update-check-daily",
      label: "Check for Updates Daily",
      type: "checkbox",
      checked: updates.enabled,
      click: updates.toggle,
    },
  ];
}

export function buildMenuTemplate({
  send,
  state,
  ghost,
  revokeBash,
  chatGPTBackground,
  help,
}: {
  send: (command: BrowserCommand) => void;
  state: MenuState;
  /** Ghost mode (hidden from screenshots, screen sharing and recordings): whether it is on, and what the item does. */
  ghost?: { on: boolean; toggle: () => void };
  /** Only while there is Bash access to take back. */
  revokeBash?: () => void;
  /** Only with a plugin it is about. */
  chatGPTBackground?: { allowed: boolean; toggle: () => void } | false;
  help?: {
    show: () => void;
    copyDiagnostics: () => void;
    /** The update notice (update-check.ts): the official app only. */
    updates?: { enabled: boolean; available: string | null; open: () => void; toggle: () => void };
  };
}): Item[] {
  const item = (
    id: BrowserCommand,
    label: string,
    accelerator: string | undefined,
    enabled: boolean,
  ): Item => ({ id: `browser-${id}`, label, accelerator, enabled, click: () => send(id) });
  return [
    { role: "appMenu" },
    {
      role: "fileMenu",
      submenu: [
        item("new-tab", "New Tab", "CmdOrCtrl+T", true),
        { type: "separator" },
        // What Electron's own File menu is on a Mac.
        { role: "close" },
      ],
    },
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        item("reload", "Reload Page", "CmdOrCtrl+R", state.paneVisible),
        item("stop", "Stop Loading", "CmdOrCtrl+.", state.paneVisible && state.loading),
        {
          label: "Device Size",
          enabled: state.paneVisible,
          submenu: deviceMenu(state.device).map((row) => ({
            id: `browser-device:${row.name}`,
            label: row.label,
            type: "radio" as const,
            checked: row.checked,
            enabled: state.paneVisible,
            click: () => send(`device:${row.name}`),
          })),
        },
        { type: "separator" },
        item("toggle-browser", "Toggle Browser", "CmdOrCtrl+Shift+L", true),
        item("toggle-files", "Toggle Files", "CmdOrCtrl+Shift+E", true),
        item("toggle-terminal", "Toggle Terminal", "Ctrl+`", true),
        item("notifications", "Notifications", "Alt+CmdOrCtrl+N", true),
        { type: "separator" },
        ...(ghost
          ? [
              {
                id: "ghost-mode",
                label: "Ghost Mode",
                type: "checkbox" as const,
                checked: ghost.on,
                accelerator: "CmdOrCtrl+Shift+J",
                enabled: true,
                click: ghost.toggle,
              },
              { type: "separator" as const },
            ]
          : []),
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
        { type: "separator" },
        // Developer tools stay, as in the default menu; the default's ⌘R reload of the whole app does not.
        { role: "toggleDevTools" },
      ],
    },
    {
      label: "Go",
      submenu: [
        item("back", "Back", "CmdOrCtrl+[", state.paneVisible && state.canGoBack),
        item("forward", "Forward", "CmdOrCtrl+]", state.paneVisible && state.canGoForward),
        { type: "separator" },
        item("location", "Open Location…", "CmdOrCtrl+L", true),
      ],
    },
    ...(revokeBash
      ? [
          {
            label: "Tools",
            submenu: [{ id: "revoke-bash", label: "Revoke Bash Tool Access", click: revokeBash }],
          },
        ]
      : []),
    ...(chatGPTBackground
      ? [
          {
            label: "Providers",
            submenu: [
              {
                id: "chatgpt-background",
                label: "Allow ChatGPT Background Work",
                type: "checkbox" as const,
                checked: chatGPTBackground.allowed,
                click: chatGPTBackground.toggle,
              },
            ],
          },
        ]
      : []),
    { role: "windowMenu" },
    ...(help
      ? [
          {
            role: "help",
            submenu: [
              { label: "JAI Help", click: help.show },
              { label: "Copy Troubleshooting Information", click: help.copyDiagnostics },
              ...(help.updates ? updateItems(help.updates) : []),
            ],
          },
        ]
      : []),
  ];
}
