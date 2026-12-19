// Fakes for the accounts' tests: a token store in memory (with the list the real one keeps), a fetch that answers by method and URL
// prefix and records every call, and a browser that finishes a sign-in by calling the loopback address.
import { Buffer } from "node:buffer";

export const b64 = (value) => Buffer.from(value).toString("base64url");
/** A saved account, as the sign-ins store it. */
export const savedValue = ({
  refreshToken = "refresh-1",
  email = "nick@example.com",
  scope,
} = {}) => b64(JSON.stringify({ refreshToken, email, ...(scope ? { scope } : {}) }));
export const decodeValue = (value) => JSON.parse(Buffer.from(value, "base64url").toString("utf8"));

export function memoryStore(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    failSetFor: null,
    async getKey(id) {
      return values.get(id) ?? null;
    },
    async setKey(id, value) {
      if (this.failSetFor === id) throw new Error("Unable to save the key.");
      values.set(id, value);
    },
    async removeKey(id) {
      values.delete(id);
    },
    async list() {
      return [...values.keys()].sort();
    },
  };
}

export const reply = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A fake fetch: routes by "METHOD url-prefix", and records every call. */
export function fakeFetch(routes) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const method = init.method ?? "GET";
    calls.push({ url: String(url), method, init });
    for (const [match, handle] of routes) {
      const [m, prefix] = match.split(" ");
      if (m === method && String(url).startsWith(prefix)) return handle(String(url), init);
    }
    return reply(404, { error: "no route" });
  };
  return { fetch, calls };
}

/** An id token as a token endpoint returns it: only its payload is read. */
export const idToken = (claims) => `e30.${b64(JSON.stringify(claims))}.sig`;

/**
 * The browser of a sign-in: `openExternal` reads the address JAI opened, lets `check` look at it, and answers on the redirect with
 * `answer` (extra query values, or {error}).
 */
export function browser({ check, answer = {} } = {}) {
  return async (url) => {
    const authorize = new URL(url);
    check?.(authorize);
    const back = new URL(authorize.searchParams.get("redirect_uri"));
    back.searchParams.set("state", answer.state ?? authorize.searchParams.get("state"));
    if (answer.error) back.searchParams.set("error", answer.error);
    else back.searchParams.set("code", answer.code ?? "the-code");
    if (answer.description) back.searchParams.set("error_description", answer.description);
    setTimeout(() => globalThis.fetch(back).then((r) => r.text()), 0);
  };
}
