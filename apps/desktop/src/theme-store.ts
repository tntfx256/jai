import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fsyncSync,
  fstatSync,
  openSync,
  readSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  emptyThemeStore,
  parseThemeStore,
  serializeThemeStore,
  THEME_STORE_MAX_BYTES,
  type ThemeStore,
  type ThemeStoreSnapshot,
} from "@tntfx/jai-theme";

const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** The profile owner writes one themes.json document, never the source import or a per-theme copy. */
export function createThemeStore(profileDirectory: string, replace = renameSync) {
  const file = join(profileDirectory, "themes.json");
  // Only the profile-owning process constructs this store. A prior process may have died between
  // writing its private temporary file and replacing themes.json; discard only our temp names.
  try {
    for (const name of readdirSync(profileDirectory)) {
      if (/^\.jai-themes-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\.tmp$/i.test(name)) {
        try {
          unlinkSync(join(profileDirectory, name));
        } catch {
          /* A temp cleanup is best effort. */
        }
      }
    }
  } catch {
    // A missing or inaccessible profile is handled by read/write.
  }

  function read(): ThemeStoreSnapshot {
    let fd: number;
    try {
      fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        return { store: emptyThemeStore(), recovered: false, revision: "missing" };
      throw new Error("Could not read installed themes.");
    }
    try {
      const stats = fstatSync(fd);
      if (!stats.isFile()) throw new Error("Theme storage is not a file.");
      if (stats.size > THEME_STORE_MAX_BYTES) {
        return {
          store: emptyThemeStore(),
          recovered: true,
          revision: `oversized:${stats.ino}:${stats.mtimeMs}:${stats.size}`,
        };
      }
      const bytes = Buffer.alloc(Math.min(stats.size + 1, THEME_STORE_MAX_BYTES + 1));
      let used = 0;
      while (used < bytes.byteLength) {
        const count = readSync(fd, bytes, used, bytes.byteLength - used, null);
        if (!count) break;
        used += count;
      }
      // A file changed outside the owning application while we read it. Retry on the next user action.
      if (used !== stats.size)
        throw new Error("Theme storage changed. Read it again before saving.");
      const data = bytes.subarray(0, used);
      const revision = digest(data);
      try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
        return { ...parseThemeStore(text), revision };
      } catch {
        return { store: emptyThemeStore(), recovered: true, revision };
      }
    } finally {
      closeSync(fd);
    }
  }

  function write(next: ThemeStore, expectedRevision: string): ThemeStoreSnapshot {
    const document = serializeThemeStore(next);
    if (typeof expectedRevision !== "string" || expectedRevision !== read().revision)
      throw new Error("Installed themes changed. Refresh Appearance and try again.");
    const temp = join(profileDirectory, `.jai-themes-${randomUUID()}.tmp`);
    let fd: number | undefined;
    let created = false;
    try {
      fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
      created = true;
      writeFileSync(fd, document, "utf8");
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      replace(temp, file);
      created = false;
    } catch {
      throw new Error("Could not save installed themes. The previous selection is unchanged.");
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          /* Preserve the original write failure. */
        }
      }
      if (created) {
        try {
          unlinkSync(temp);
        } catch {
          // A failed temporary-file cleanup cannot change themes.json.
        }
      }
    }
    // Where supported, flush the directory entry as well. Rename is already the commit point;
    // a platform without directory fsync must still report the newly committed selection.
    let dir: number | undefined;
    try {
      dir = openSync(profileDirectory, constants.O_RDONLY);
      fsyncSync(dir);
    } catch {
      // File contents were flushed before the atomic replacement.
    } finally {
      if (dir !== undefined) {
        try {
          closeSync(dir);
        } catch {
          /* The replacement is already committed. */
        }
      }
    }
    return { ...parseThemeStore(document), revision: digest(Buffer.from(document, "utf8")) };
  }

  return { read, write };
}
