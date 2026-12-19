import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { keyIsTaken } from "./overlays";

/** Escape goes back one step, unless a menu or dialog has the key. */
export const escapeBack = (action: () => void) => (event: ReactKeyboardEvent) => {
  if (event.key !== "Escape" || event.defaultPrevented) return;
  if (keyIsTaken()) return;
  event.preventDefault();
  event.stopPropagation();
  action();
};
