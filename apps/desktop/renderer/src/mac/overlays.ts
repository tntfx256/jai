import { visible } from "./visible";

/**
 * Whether something is open over the page, asked of the DOM. Each place that asks names the kinds that matter to it: they differ on
 * purpose.
 */
export const OVERLAY = {
  dialog: '[role="dialog"]',
  /** A dialog or popover that is open: one on its way out no longer counts. */
  openDialog: '[role="dialog"][data-open]',
  alert: '[role="alertdialog"]',
  menu: '[role="menu"]',
  listbox: '[role="listbox"]',
  /** A dialog of @jai/ui, and the shade behind it. */
  dialogContent: '[data-slot="dialog-content"]',
  dialogShade: '[data-slot="dialog-overlay"]',
  /** An AlertDialog of @jai/ui (a confirm, a message that waits for OK), and the shade behind it. */
  alertContent: '[data-slot="alert-dialog-content"]',
  alertShade: '[data-slot="alert-dialog-overlay"]',
  popover: '[data-slot="popover-content"]',
  dropdownMenu: '[data-slot="dropdown-menu-content"]',
  dropdownSubMenu: '[data-slot="dropdown-menu-sub-content"]',
  contextMenu: '[data-slot="context-menu-content"]',
  contextSubMenu: '[data-slot="context-menu-sub-content"]',
  chatActionDialog: "[data-chat-action-dialog]",
  sidebarDialog: "[data-sidebar-dialog]",
  /** JAI's card for a web page's dialog (BrowserPageDialog): in the page area only. */
  pageDialog: "[data-page-dialog]",
} as const;

export const anyOf = (...selectors: string[]) => selectors.join(",");

export const isOpen = (...selectors: string[]) => visible(anyOf(...selectors)) !== null;

/** A menu or a dialog that has the key, so Escape is not the page's to use. */
export const keyIsTaken = () => isOpen(OVERLAY.dropdownMenu, OVERLAY.openDialog, OVERLAY.alert);
