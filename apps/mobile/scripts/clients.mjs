// The OAuth clients a phone build signs in to Google and Microsoft with, from `clients` in mobile.config.local.json (not committed):
//   "clients": { "google": { "clientId": "…", "clientSecret": "…" }, "microsoft": { "clientId": "…" } }
// They go into the Worker's bundle and nowhere else (scripts/bundle.mjs); without them the accounts say "not set up in this build".
// Google's Desktop-type client has a secret that Google does not treat as one, but it is not published either: it stays in the build.
const text = (value) => (typeof value === "string" && value.trim() ? value.trim() : "");

/** The clients that are set, or null when none is. A half-set client (an id with no secret, for Google) is not set. */
export function readClients(config) {
  const clients = config && typeof config === "object" ? config.clients : undefined;
  if (!clients || typeof clients !== "object") return null;
  const found = {};
  const googleId = text(clients.google?.clientId),
    googleSecret = text(clients.google?.clientSecret);
  if (googleId && googleSecret) found.google = { clientId: googleId, clientSecret: googleSecret };
  const microsoftId = text(clients.microsoft?.clientId);
  if (microsoftId) found.microsoft = { clientId: microsoftId };
  return Object.keys(found).length ? found : null;
}
