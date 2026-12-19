// A fake of Electron's `session.cookies` that behaves as Chromium's store does where the cookie import depends on it, and nothing more:
//
// - A cookie is identified by its name, its domain as stored (`a.com` for a host-only cookie, `.a.com` for a domain cookie, which are two
//   cookies) and its path. Setting one that is already there replaces it.
// - `remove(url, name)` removes every cookie of that name the url would be sent: a host-only cookie of the url's host, a domain cookie of
//   it or of a parent, whose path the url's path is within. It reaches other sites' cookies too: that is how a removal of `www.a.com`'s
//   `sid` takes `.a.com`'s (seen in the real store, Electron 45.5).
// - `set` refuses a cookie over 4096 bytes of name and value, a domain that does not cover the url's host, and (with `strictHttpOnly`) a
//   cookie that is not HttpOnly over one that is, as the real store does from the API (EXCLUDE_OVERWRITE_HTTP_ONLY).
// - A path is stored the way the URL parser writes it, as the real store was seen to (`/a b` is `/a%20b`).
// - `get({domain})` answers the cookies of that domain and the subdomains under it, and `get({name})` those of that name, as Electron's
//   filters do (both together: both must hold).
// - `swallow(details)` makes a `set` resolve and keep nothing, as a store that took a cookie and did not show it would.
// - `flushStore` is counted, and every call is recorded in order, without a value.
//
// Values are the test's own sentinels and never appear in a call record.

export function fakeCookieJar(
  initial = [],
  {
    strictHttpOnly = true,
    reject = () => false,
    // A message for a refusal, or null to let the cookie through: for a test of what the import does with the message.
    rejectWith = () => null,
    failGet = false,
    // Fails only the reads for which this is true (a read of the cookies of one name, say), and lets the others through.
    failGetWhen = () => false,
    failRemove = () => false,
    // A set the store answers and does not keep: the call resolves, and a read does not find the cookie.
    swallow = () => false,
  } = {},
) {
  const state = { cookies: [], calls: [], flushes: 0 };
  const canonicalPath = (path) => {
    const url = new URL("https://h/");
    url.pathname = path ?? "/";
    return url.pathname;
  };
  const make = (c) => {
    const domain = c.domain ?? c.host;
    return {
      name: c.name,
      value: c.value ?? "SENTINEL_JAR_VALUE",
      domain,
      hostOnly: !domain.startsWith("."),
      // The store keeps a path as the URL parser writes it, whichever way a cookie came in.
      path: canonicalPath(c.path),
      secure: c.secure ?? true,
      httpOnly: c.httpOnly ?? false,
      session: c.expirationDate === undefined,
      expirationDate: c.expirationDate,
      sameSite: c.sameSite ?? "unspecified",
    };
  };
  state.cookies = initial.map(make);
  const same = (a, b) => a.name === b.name && a.domain === b.domain && a.path === b.path;
  const sentTo = (cookie, url) => {
    const { hostname, pathname } = new URL(url);
    const domain = cookie.domain.toLowerCase();
    const hostMatch = domain.startsWith(".")
      ? hostname === domain.slice(1) || hostname.endsWith(domain)
      : hostname === domain;
    const path = cookie.path;
    const pathMatch =
      pathname === path ||
      (pathname.startsWith(path) && (path.endsWith("/") || pathname[path.length] === "/"));
    return hostMatch && pathMatch;
  };
  const cookies = {
    async get(filter = {}) {
      state.calls.push(["get", filter.domain ?? null, filter.name ?? null]);
      if (failGet || failGetWhen(filter)) throw new Error("SENTINEL_GET_FAILED");
      // Electron's filter: the cookies of that domain and of the subdomains under it.
      const within = (cookie) => {
        if (!filter.domain) return true;
        const parent = `.${filter.domain.replace(/^\./, "")}`;
        let child = `.${cookie.domain.replace(/^\./, "")}`;
        while (child.length >= parent.length) {
          if (child === parent) return true;
          const dot = child.indexOf(".", 1);
          if (dot < 0) return false;
          child = child.slice(dot);
        }
        return false;
      };
      return state.cookies
        .filter((cookie) => within(cookie) && (!filter.name || cookie.name === filter.name))
        .map((cookie) => ({ ...cookie }));
    },
    async set(details) {
      state.calls.push([
        "set",
        details.url,
        details.name,
        details.domain ?? null,
        details.path ?? null,
        details.httpOnly === true,
      ]);
      if (reject(details)) throw new Error("SENTINEL_SET_REJECTED");
      if (swallow(details)) return;
      const message = rejectWith(details);
      if (message) throw new Error(message);
      const { hostname } = new URL(details.url);
      if (`${details.name}${details.value}`.length > 4096) throw new Error("SENTINEL_SET_TOO_BIG");
      let domain = hostname;
      if (details.domain) {
        domain = details.domain.startsWith(".") ? details.domain : `.${details.domain}`;
        const bare = domain.slice(1);
        if (hostname !== bare && !hostname.endsWith(domain))
          throw new Error("SENTINEL_SET_BAD_DOMAIN");
      }
      const incoming = make({
        name: details.name,
        value: details.value,
        domain,
        path: canonicalPath(details.path),
        secure: details.secure,
        httpOnly: details.httpOnly,
        expirationDate: details.expirationDate,
        sameSite: details.sameSite,
      });
      const existing = state.cookies.find((cookie) => same(cookie, incoming));
      if (strictHttpOnly && existing?.httpOnly && !incoming.httpOnly)
        throw new Error("SENTINEL_SET_OVERWRITE_HTTP_ONLY");
      state.cookies = state.cookies.filter((cookie) => !same(cookie, incoming));
      state.cookies.push(incoming);
    },
    async remove(url, name) {
      state.calls.push(["remove", url, name]);
      if (failRemove(url, name)) throw new Error("SENTINEL_REMOVE_FAILED");
      state.cookies = state.cookies.filter(
        (cookie) => !(cookie.name === name && sentTo(cookie, url)),
      );
    },
    async flushStore() {
      state.calls.push(["flush"]);
      state.flushes += 1;
    },
  };
  /** "domain path name" for every cookie, sorted: what is in the store without its value. */
  const names = () =>
    state.cookies.map((cookie) => `${cookie.domain}${cookie.path} ${cookie.name}`).sort();
  return {
    cookies,
    state,
    names,
    of: (kind) => state.calls.filter((call) => call[0] === kind),
    find: (domain, name, path = "/") =>
      state.cookies.find(
        (cookie) => cookie.domain === domain && cookie.name === name && cookie.path === path,
      ),
  };
}
