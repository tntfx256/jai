// The host's parts on a device: the native plugin's HTTP, keychain and browser sheet, the canvas converter, and what the device says of
// itself. The Worker builds these; a test builds the same from a fake `PhoneNative`.
import type { GoogleClient } from "@jai/accounts/google";
import type { MicrosoftClient } from "@jai/accounts/microsoft";
import { createCanvasConvert } from "../native/canvas-convert.ts";
import { removeSqliteDatabase } from "../node/sqlite.ts";
import { createNativeFetch } from "../native/fetch.ts";
import { createSubtleVerifier } from "./subtle-verify.ts";
import type { PhoneNative } from "../node/native.ts";
import type { PhoneHostParts } from "./host.ts";
import type { SecretStore } from "./secrets.ts";

export interface DeviceOptions {
  applicationName?: string;
  /** The engine's database file in the origin-private file system. */
  dbPath?: string;
  /** What the device says of itself, as `navigator` gives it: its system and its language. */
  system?: string;
  language?: string;
  /** The OAuth clients of the build (a later step puts the real ones in); without them an account says what is missing. */
  clients?: { google?: GoogleClient; microsoft?: MicrosoftClient };
}

/** The system as the model is told it, from the web view's user agent: "iOS 27.2", "Android 16"; nothing when it cannot be read. */
export function describeSystem(userAgent: string): string | undefined {
  const ios = /(?:iPhone|CPU) OS (\d+)[_.](\d+)/.exec(userAgent);
  if (ios) return `iOS ${ios[1]}.${ios[2]}`;
  const android = /Android (\d+(?:\.\d+)?)/.exec(userAgent);
  return android ? `Android ${android[1]}` : undefined;
}

export function nativeSecrets(native: PhoneNative): SecretStore {
  return {
    get: async (name) =>
      ((await native.call("secretGet", { name })).value as string | undefined) ?? null,
    set: async (name, value) => void (await native.call("secretSet", { name, value })),
    delete: async (name) => void (await native.call("secretDelete", { name })),
  };
}

export function deviceParts(native: PhoneNative, options: DeviceOptions = {}): PhoneHostParts {
  const { clients = {} } = options;
  return {
    dbPath: options.dbPath ?? "/jai.sqlite",
    ...(options.applicationName ? { applicationName: options.applicationName } : {}),
    fetch: createNativeFetch(native) as unknown as typeof globalThis.fetch,
    secrets: nativeSecrets(native),
    openExternal: (url) => native.call("openBrowser", { url }),
    closeExternal: () => native.call("closeBrowser"),
    eraseDatabase: (path) => removeSqliteDatabase(path),
    googleClient: () =>
      clients.google ?? { missing: "Google sign-in is not set up in this build." },
    microsoftClient: () =>
      clients.microsoft ?? { missing: "Outlook sign-in is not set up in this build." },
    systemFacts: () => ({
      ...(options.system ? { os: options.system } : {}),
      ...(options.language ? { locale: options.language } : {}),
    }),
    convert: createCanvasConvert(),
    verifySignature: createSubtleVerifier(),
  };
}
