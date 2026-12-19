import { useLayoutEffect, useRef } from "react";

/** Stop goes when the agent ends. If it had focus, focus goes to `fallback` and is not lost, so Escape keeps working. */
export function useStopFocus(
  canStop: boolean | undefined,
  fallback: () => HTMLElement | null | undefined,
) {
  const button = useRef<HTMLButtonElement>(null);
  // Read while the button is still there: after the commit it is gone, and focus with it.
  const held = button.current !== null && document.activeElement === button.current;
  useLayoutEffect(() => {
    if (!canStop && held) fallback()?.focus({ preventScroll: true });
  }, [canStop]);
  return button;
}
