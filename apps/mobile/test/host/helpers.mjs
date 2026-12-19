// What the host's tests share: a keychain in a Map, a scripted provider, accounts seeded the way a sign-in leaves them, and a `fetch`
// that answers Google's token endpoint and the pretend Google and Microsoft (apps/desktop/test/fixtures/planner-provider.mjs).
// These tests run on every alias the phone has (test/fixtures/phone-node.mjs), so nothing here reads a file.
import { encode } from "@jai/accounts/account-session";
import { createPhoneHost } from "../../src/host/host.ts";
import { createSubtleVerifier } from "../../src/host/subtle-verify.ts";
import { fsCalls } from "../../src/node/fs.ts";
import { provider as pretend, G } from "../../../desktop/test/fixtures/planner-provider.mjs";

export { G };

export function memorySecrets() {
  const map = new Map();
  const log = [];
  return {
    map,
    log,
    get: async (name) => map.get(name) ?? null,
    set: async (name, value) => {
      log.push(["set", name]);
      map.set(name, value);
    },
    delete: async (name) => {
      log.push(["delete", name]);
      map.delete(name);
    },
  };
}

export const route = {
  id: "fake:model",
  provider: "fake",
  model: "model",
  identity: "fake",
  contextWindow: 100_000,
  supportsImages: true,
};

/**
 * A provider that answers each turn with `script(request, n)`: it returns the text, and may call tools first with
 * `request.tools.call({ id, name, arguments })`. `seen` keeps every request.
 */
export function scripted(script) {
  const seen = [];
  return {
    seen,
    entry: {
      ids: ["fake"],
      label: "Fake",
      routes: async () => [route],
      run: async (request) => {
        seen.push(request);
        return script(request, seen.length - 1);
      },
    },
  };
}

/** A Google account as a sign-in leaves it in the token store: the token, and its place in the index. */
export function seedGoogle(
  secrets,
  address = G,
  scope = ["calendar.readonly", "calendar.events", "tasks"],
) {
  const id = `google:${address}`;
  secrets.map.set(
    `account:${id}`,
    encode({ refreshToken: "refresh-secret", email: address, scope }),
  );
  const index = JSON.parse(secrets.map.get("account-index") ?? "[]");
  secrets.map.set("account-index", JSON.stringify([...index, id]));
  return id;
}

/** Every request that left through `fetch`, as `{ method, url }`; the pretend Google answers, and the token endpoint gives a token. */
export function pretendWorld(options = {}) {
  const world = pretend({ memory: true, ...options });
  const sent = [];
  const fetch = async (url, init = {}) => {
    const address = String(url);
    sent.push({ method: init.method ?? "GET", url: address, body: init.body });
    if (address === "https://oauth2.googleapis.com/token")
      return new Response(JSON.stringify({ access_token: "access-secret", expires_in: 3600 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    return world.fetch(address, init);
  };
  return { ...world, fetch, sent };
}

export async function makeHost(parts = {}) {
  const secrets = parts.secrets ?? memorySecrets();
  const closed = [];
  const host = await createPhoneHost({
    dbPath: parts.dbPath ?? `/host-${Math.random().toString(36).slice(2)}.sqlite`,
    fetch: parts.fetch ?? (async () => new Response("{}", { status: 404 })),
    secrets,
    openExternal: () => {},
    closeExternal: () => void closed.push(1),
    googleClient: () => ({ clientId: "client", clientSecret: "client-secret" }),
    microsoftClient: () => ({ clientId: "client" }),
    systemFacts: () => ({ os: "iOS 27.2", locale: "en-US" }),
    coalesceMs: 1,
    // What a device passes: so the host's tests run ChatGPT's identity check through the web view's kind of verifier.
    verifySignature: createSubtleVerifier(),
    ...parts,
  });
  return { host, bridge: host.bridge, secrets, closed };
}

export const until = async (check, ms = 5000) => {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

export { fsCalls };
