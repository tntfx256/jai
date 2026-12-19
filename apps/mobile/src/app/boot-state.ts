// The host's start-up state, which the page keeps on `window.jaiPhoneBoot` and the screens follow (src/ui/boot.ts).
/** `starting` until the Worker says `ready`, or `failed` with its reason. */
export type PhoneBoot = { state: "starting" | "ready" | "failed"; message?: string };
export const BOOT_EVENT = "jai:boot";
