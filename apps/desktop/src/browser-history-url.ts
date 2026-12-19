/**
 * What the address list keeps of a page, and how it shows it. Nothing here reads or writes a file.
 *
 * An entry is an http or https address with its user name and password and its fragment taken away, and its path parameters that look secret
 * (`;jsessionid=…`), and (when it could hold a secret) its whole query. A query goes when any name in it looks secret (see `SECRET_NAME`: it
 * errs towards dropping), when any value is 32 characters or more, or when it is over 200 characters; it is read as a browser and a server
 * read it (parts end at `&` and `;`, names and values may be encoded twice, and a value that is itself a query is read too). An address is not
 * kept at all when a part of its path is the word reset, verify, confirm, activate, invite or magic and another part is a random-looking
 * string (a link that is a login). Whatever is kept is what a page showed in its address, and it is also what a row is opened with, so it is
 * never rewritten into something else. A secret in a page's title is not looked for.
 */

/** The longest address the Browser takes (`maxAddressLength` in browser.ts); a longer one is not kept. */
const MAX_URL = 2048;
/** The longest title kept, in characters. */
const MAX_TITLE = 200;
const MAX_QUERY = 200;
const MAX_VALUE = 32;

/**
 * A name that says a value is a secret: one of these words anywhere in it (`accesstoken`, `mycredentials`, `password1`), or one of the others
 * as the end of a word of it, with a number after it or not (`access_token`, `authkey`, `PHPSESSID`, `otpcode`, `userpass`, `oauth`, `code1`). It
 * also takes `monkey` and `zipcode`: over-dropping a query is cheap.
 */
const SECRET_NAME =
  /token|secret|passw|apikey|credential|signature|bearer|(?:key|code|pass|pwd?|auth(?:n|z|orization)?|otp|sess(?:ion)?(?:id)?|sid|hmac|sig|jwt|nonce|ticket|csrf|xsrf|cookie|pin)s?\d*$/;
/** The words of a path that say it is a link that logs in or changes an account. */
const LINK_WORDS = new Set(["reset", "verify", "confirm", "activate", "invite", "magic"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Direction controls: they can make a page's own text read as another (a title, a path) and are never kept. Zero-width joiners are kept: Persian needs them. */
const DIRECTION = /[؜‎‏‪-‮⁦-⁩]/gu;

const decode = (text: string): string => {
  try {
    return decodeURIComponent(text.replace(/\+/g, " "));
  } catch {
    return text;
  }
};
/** What a server that decodes twice would read. */
const decoded = (text: string) => decode(decode(text));

function looksSecret(name: string): boolean {
  const words = decoded(name)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u);
  return SECRET_NAME.test(words.join("")) || words.some((word) => SECRET_NAME.test(word));
}

/** One `name=value` of a query: risky when the name looks secret, either is long, or the value is a query whose own names are. */
function partIsRisky(part: string, depth: number): boolean {
  const at = part.indexOf("=");
  const name = at < 0 ? part : part.slice(0, at);
  const value = at < 0 ? "" : part.slice(at + 1);
  if (name.length >= MAX_VALUE || value.length >= MAX_VALUE) return true;
  const inside = decoded(value);
  if (decoded(name).length >= MAX_VALUE || inside.length >= MAX_VALUE) return true;
  if (looksSecret(name)) return true;
  return (
    depth < 3 &&
    inside.includes("=") &&
    inside.split(/[?&;]/).some((nested) => partIsRisky(nested, depth + 1))
  );
}

/** Whether a query could hold a secret, or is too long to be anything a person typed. */
function queryIsRisky(search: string): boolean {
  const query = search.slice(1);
  return query.length > MAX_QUERY || query.split(/[&;]/).some((part) => partIsRisky(part, 0));
}

/** A part of a path that looks drawn at random: a long string with digits among its letters, or with capitals among small letters, or a UUID. A slug (words joined by - or _) is not. */
function looksRandom(part: string): boolean {
  if (!/^[A-Za-z0-9_-]{16,}$/.test(part)) return false;
  if (UUID.test(part)) return true;
  if (part.split(/[-_]/).length >= 3) return false;
  return (/\d/.test(part) && /[A-Za-z]/.test(part)) || (/[a-z]/.test(part) && /[A-Z]/.test(part));
}

/** An address whose path is a link that logs in or changes an account: a part that is one of the words, and another that is random. */
function isLoginLink(pathname: string): boolean {
  const parts = pathname.split("/").filter(Boolean).map(decode);
  return parts.some(
    (part, at) =>
      part
        .toLowerCase()
        .split(/[-_]/)
        .some((word) => LINK_WORDS.has(word)) &&
      parts.some((other, to) => to !== at && looksRandom(other)),
  );
}

/**
 * The address an entry is kept under: the page's own, with what must not stay taken away. Null for anything that is not an http or https
 * page, or is too long to have been opened.
 */
export function cleanHistoryUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_URL) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  url.username = "";
  url.password = "";
  url.hash = "";
  // A path parameter (`;jsessionid=…`) is the server's, and often a session: the ones that look secret go, and a name that is only a name stays.
  if (url.pathname.includes(";"))
    url.pathname = url.pathname
      .split("/")
      .map((segment) =>
        segment
          .split(";")
          .filter((part, at) => at === 0 || !looksSecret(part.split("=")[0] as string))
          .join(";"),
      )
      .join("/");
  if (isLoginLink(url.pathname)) return null;
  if (url.search && queryIsRisky(url.search)) url.search = "";
  return url.href.length <= MAX_URL ? url.href : null;
}

/** A page's title as one line of text: no control or direction characters, runs of space as one, cut at 200 characters. */
export function cleanTitle(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const text = raw
    .replace(DIRECTION, "")
    .replace(/[\s\p{Cc}]+/gu, " ")
    .trim();
  return Array.from(text).slice(0, MAX_TITLE).join("");
}

/**
 * The address as a row draws it, and as the matcher reads it: the host (without `www.`) and the path and query, with the path read as a
 * person would (`%D8…` is the letters it spells). Nothing else is added: no scheme, and no slash for the site's own page.
 */
export function addressOf(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  let host = parsed.host;
  if (host.startsWith("www.")) host = host.slice(4);
  const path = parsed.pathname === "/" ? "" : parsed.pathname;
  const readable = (text: string) => {
    try {
      return decodeURIComponent(text);
    } catch {
      return text;
    }
  };
  return (host + readable(path + parsed.search)).replace(DIRECTION, "").replace(/\p{Cc}/gu, "");
}
