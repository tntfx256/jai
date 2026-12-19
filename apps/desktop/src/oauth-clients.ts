// The OAuth clients the accounts sign in with, read from the environment or from the JSON in the installing user’s profile (Mac only: the phone
// has its own way to hold them, docs/adr/0002-mobile-app.md). The sign-ins themselves are in @jai/accounts, which takes a client as a function.
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import type { GoogleClient } from "@jai/accounts/google";
import type { MicrosoftClient } from "@jai/accounts/microsoft";

const text = (value: unknown) => (typeof value === "string" ? value : "");

/** Do not follow symlinks or read client credentials accessible to other local users. */
function readLocalClient(file: string) {
  const descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const metadata = fstatSync(descriptor);
    if (!metadata.isFile() || (metadata.mode & 0o077) !== 0 || metadata.size > 64 * 1024)
      throw new Error("OAuth configuration must be a private regular file (chmod 600).");
    return JSON.parse(readFileSync(descriptor, "utf8"));
  } finally {
    closeSync(descriptor);
  }
}

/**
 * The OAuth client: the environment first, then the installing user’s local configuration. A missing or unreadable one is a sentence saying what to set, never a throw.
 */
export function googleClient(
  env: Record<string, string | undefined> = process.env,
  file?: string,
): GoogleClient | { missing: string } {
  const clientId = env.JAI_GOOGLE_CLIENT_ID?.trim(),
    clientSecret = env.JAI_GOOGLE_CLIENT_SECRET?.trim();
  if (clientId && clientSecret) return { clientId, clientSecret };
  if (file) {
    try {
      const saved = readLocalClient(file);
      const id = text(saved?.clientId).trim(),
        secret = text(saved?.clientSecret).trim();
      if (id && secret) return { clientId: id, clientSecret: secret };
    } catch {}
  }
  return {
    missing:
      "Google needs an OAuth client. Set JAI_GOOGLE_CLIENT_ID and JAI_GOOGLE_CLIENT_SECRET or configure google-oauth.json in your JAI profile.",
  };
}

/** The app registration's client id: the environment first, then the installing user’s private local JSON configuration. */
export function microsoftClient(
  env: Record<string, string | undefined> = process.env,
  file?: string,
): MicrosoftClient | { missing: string } {
  const clientId = env.JAI_MICROSOFT_CLIENT_ID?.trim();
  if (clientId) return { clientId };
  if (file) {
    try {
      const id = text(readLocalClient(file)?.clientId).trim();
      if (id) return { clientId: id };
    } catch {}
  }
  return {
    missing:
      "Outlook needs a Microsoft app registration. Set JAI_MICROSOFT_CLIENT_ID or configure microsoft-oauth.json in your JAI profile.",
  };
}
