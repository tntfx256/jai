import * as React from "react";
import { BOOT_EVENT, type PhoneBoot } from "../app/boot-state.ts";

const subscribe = (callback: () => void) => {
  window.addEventListener(BOOT_EVENT, callback);
  return () => window.removeEventListener(BOOT_EVENT, callback);
};

/** Whether the engine is starting, up, or failed to start. Each change is a new object, so the snapshot is stable between changes. */
export function useBoot(): PhoneBoot {
  return React.useSyncExternalStore(subscribe, () => window.jaiPhoneBoot);
}
