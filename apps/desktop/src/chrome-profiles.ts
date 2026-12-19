import path from "node:path";

/**
 * Chrome's profiles and where each keeps its cookies. Reads one small JSON file (`Local State`). The home folder and the
 * file access are passed in, so nothing here reaches the real disk by itself.
 */
export type ChromeProfile = {
  /** The profile's folder name inside Chrome's folder: `Default`, `Profile 1`. */
  id: string;
  /** What Chrome shows for it. */
  name: string;
};

export type ChromeProfilesEnv = {
  home: string;
  readFile: (file: string) => Promise<string | Uint8Array>;
  /** False only when the file is not there; a lookup that is refused throws with its code (`createFileExists`). */
  exists: (file: string) => Promise<boolean>;
};

/** Whether a file is there. A lookup macOS refuses is not an absent file: it throws. */
export const createFileExists =
  (stat: (file: string) => Promise<unknown>) =>
  async (file: string): Promise<boolean> => {
    try {
      await stat(file);
      return true;
    } catch (error) {
      const code = codeOf(error);
      if (code === "ENOENT" || code === "ENOTDIR") return false;
      throw error;
    }
  };

export class ChromeProfilesError extends Error {
  /** `blocked`: macOS refused the file, which Full Disk Access lifts. */
  code: "unreadable" | "blocked" | "bad-profile";
  constructor(code: ChromeProfilesError["code"], message: string) {
    super(message);
    this.name = "ChromeProfilesError";
    this.code = code;
  }
}

const codeOf = (error: unknown) => (error as { code?: unknown } | null)?.code;
/** What a read or a lookup in Chrome's folder failed with. No cause: a parse error quotes the text it choked on. */
const failed = (error: unknown, what: string): ChromeProfilesError => {
  const code = codeOf(error);
  return code === "EPERM" || code === "EACCES"
    ? new ChromeProfilesError("blocked", `macOS blocked ${what}`)
    : new ChromeProfilesError("unreadable", `${what} could not be read`);
};

export const chromeFolder = (home: string): string =>
  path.join(home, "Library", "Application Support", "Google", "Chrome");

// A profile id becomes a path segment, and Local State is a file another program can write: no separators, no `..`.
const PROFILE_ID = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,63}$/;
const validId = (id: string): boolean => PROFILE_ID.test(id) && !id.includes("..");
/** Whether a string is a profile folder name this module will put in a path. */
export const validProfileId = (id: unknown): id is string => typeof id === "string" && validId(id);

const profileOrder = (a: ChromeProfile, b: ChromeProfile): number => {
  const rank = (id: string) => (id === "Default" ? 0 : /^Profile \d+$/.test(id) ? 1 : 2);
  const number = (id: string) => Number(/\d+$/.exec(id)?.[0] ?? 0);
  return rank(a.id) - rank(b.id) || number(a.id) - number(b.id) || a.id.localeCompare(b.id);
};

/** The profiles in Chrome's `Local State`, `Default` first. No Chrome, or no Local State yet, is an empty list. */
export async function listChromeProfiles(env: ChromeProfilesEnv): Promise<ChromeProfile[]> {
  const file = path.join(chromeFolder(env.home), "Local State");
  let state: unknown;
  try {
    if (!(await env.exists(file))) return [];
    state = JSON.parse(Buffer.from(await env.readFile(file)).toString("utf8"));
  } catch (error) {
    throw failed(error, "Chrome's Local State");
  }
  const cache = (state as { profile?: { info_cache?: unknown } } | null)?.profile?.info_cache;
  if (!cache || typeof cache !== "object" || Array.isArray(cache)) return [];
  const profiles: ChromeProfile[] = [];
  for (const [id, info] of Object.entries(cache)) {
    if (!validId(id)) continue;
    const name = (info as { name?: unknown } | null)?.name;
    profiles.push({
      id,
      name: typeof name === "string" && name.trim() ? name.trim().slice(0, 200) : id,
    });
  }
  return profiles.sort(profileOrder);
}

/** The profile's cookie file: `Network/Cookies` in current Chrome, `Cookies` in older. Null when it has neither. */
export async function chromeCookiesPath(
  env: ChromeProfilesEnv,
  profileId: string,
): Promise<string | null> {
  if (!validId(profileId))
    throw new ChromeProfilesError("bad-profile", "Not a Chrome profile folder name");
  const profile = path.join(chromeFolder(env.home), profileId);
  for (const candidate of [
    path.join(profile, "Network", "Cookies"),
    path.join(profile, "Cookies"),
  ]) {
    let found: boolean;
    try {
      found = await env.exists(candidate);
    } catch (error) {
      throw failed(error, "Chrome's cookie file");
    }
    if (found) return candidate;
  }
  return null;
}
