// What the page gives the screens: the bridge client (`window.jaiPhone`, made in app/main.ts) and the host's start-up state.
import type { createBridgeClient } from "../host/relay.ts";

export type PhoneClient = ReturnType<typeof createBridgeClient>;
import type { PhoneBoot } from "../app/boot-state.ts";

declare global {
  interface Window {
    jaiPhone: PhoneClient;
    jaiPhoneBoot: PhoneBoot;
  }
}
