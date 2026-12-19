import type { CoreClient } from "@tntfx/jai-core-client";
import { createCore as open } from "./runtime.ts";
import type { ProtectedKeyStore } from "./keychain.ts";
export type { ProtectedKeyStore } from "./keychain.ts";
export interface CoreOptions {
  profile: string;
  keyStore?: ProtectedKeyStore;
}
/** Open an independent profile using the host's protected key store. */
export function createCore(options: CoreOptions): Promise<CoreClient> {
  return open(options);
}
