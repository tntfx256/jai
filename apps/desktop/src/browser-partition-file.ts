import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";

/**
 * A small JSON file in the user-data folder that holds the Browser's entries by partition: `browser-history.json` (the addresses visited).
 * A run from source and the installed app share the folder and use two partitions (`browserPartition`), each with its own cookies and its
 * own pages, so each partition has its own entries and a write touches only its own.
 *
 * Reading never writes. A file that is missing reads as empty. A file that is corrupt (not JSON, not the shape, or over 16 MB) reads as empty
 * too, and the next write replaces it. A file that could not be read (an error that is not "missing", or another version's) is **not** empty:
 * it is `failed`, a write is refused over it (it may hold what the person has, and a newer app's too), and the caller is told, so it tries
 * again. Every fault is told once as a short code (`corrupt`, `version`, an errno such as `EACCES`), never as a message: a parse error quotes
 * the text it choked on. The file is written whole, on one line, through a temporary file made with `wx` and a rename, mode 0600, one write
 * at a time, and each write re-reads the file as the one before left it, so another partition's entries are kept as they are. The temporary
 * files a crash left, over a minute old, are deleted the first time the file is read.
 */

/** What of the file system the file needs. */
export type PartitionFileFs = {
  readFile(file: string): Promise<string>;
  /** Creates the file and fails if it exists, with the given mode (`flag: "wx"`). */
  writeFile(file: string, data: string, options: { mode: number; flag: "wx" }): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  rm(file: string, options: { force: true }): Promise<void>;
  /**
   * The file's size, so one too large is not read, and when it was last written (`mtimeMs`), so a temporary file that is not old is left.
   * Left out, the text that was read is measured, and no temporary file is deleted.
   */
  stat?(file: string): Promise<{ size: number; mtimeMs?: number }>;
  /** The folder's names, to find the temporary files a crash left. Left out, none are looked for. */
  readdir?(dir: string): Promise<string[]>;
};

export type PartitionFileDeps<E> = {
  fs: PartitionFileFs;
  file: string;
  /** A file that could not be read or written: a short code, never a message. Told once, until a write has put the file right. */
  onError?: (code: string) => void;
  /** Names the temporary file; unique per write. */
  newId?: () => string;
  /** The entries of one partition as the file holds them, with whatever does not look like an entry left out. */
  entriesOf(value: unknown): Map<string, E>;
};

export type PartitionFile<E> = {
  /** This partition's entries, and whether the file could not be read (`failed`: then the entries are empty, and not the file's). Never writes, never rejects. */
  read(partition: string): Promise<{ entries: Map<string, E>; failed: boolean }>;
  /**
   * Reads the file as it is now, lets `edit` change this partition's entries, and writes it. False when it could not be read (`edit` is not
   * run, and nothing is written) or could not be written. Never rejects.
   */
  change(partition: string, edit: (mine: Map<string, E>) => void): Promise<boolean>;
};

const VERSION = 1;
/** A file over this is not one this app wrote. */
const MAX_BYTES = 16 * 1024 * 1024;

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const codeOf = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Za-z0-9_]{1,40}$/.test(code) ? code : "unknown";
};

type Partitions<E> = Map<string, Map<string, E>>;

export function createPartitionFile<E>(deps: PartitionFileDeps<E>): PartitionFile<E> {
  const { fs, file } = deps;
  const newId = deps.newId ?? randomUUID;
  // The same fault is told once, not at every read, until a write has put the file right.
  let lastReported = "";
  const report = (code: string) => {
    if (code === lastReported) return;
    lastReported = code;
    try {
      deps.onError?.(code);
    } catch {
      // A logger that throws does not matter more than the data.
    }
  };

  // The temporary files a crash left, once, before anything is read or written: those over a minute old, so that a file that another process is
  // writing now (a run from source and the installed app share the folder) is not taken from under it. Every read and write waits for it.
  let sweeping: Promise<void> | null = null;
  async function sweep() {
    if (!fs.readdir || !fs.stat) return;
    try {
      const dir = dirname(file);
      const prefix = `${basename(file)}.`;
      for (const name of await fs.readdir(dir)) {
        if (!name.startsWith(prefix) || !name.endsWith(".tmp")) continue;
        const { mtimeMs } = await fs.stat(join(dir, name));
        if (typeof mtimeMs === "number" && Date.now() - mtimeMs > 60_000)
          await fs.rm(join(dir, name), { force: true }).catch(() => {});
      }
    } catch {
      // A folder that cannot be listed has nothing to be told about.
    }
  }

  /**
   * Every partition's entries. A missing file, and one that is corrupt, are empty; one that could not be read (another error, or another
   * version) is `failed`.
   */
  async function load(): Promise<{ partitions: Partitions<E>; failed: boolean }> {
    await (sweeping ??= sweep());
    const partitions: Partitions<E> = new Map();
    const empty = { partitions, failed: false };
    try {
      if (fs.stat && (await fs.stat(file)).size > MAX_BYTES) {
        report("corrupt");
        return empty;
      }
    } catch {
      // No size to go by: the read says what is wrong with it.
    }
    let text: string;
    try {
      text = await fs.readFile(file);
    } catch (error) {
      const code = codeOf(error);
      if (code === "ENOENT") return empty;
      report(code);
      return { partitions, failed: true };
    }
    if (text.length > MAX_BYTES) {
      report("corrupt");
      return empty;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      // No cause: a parse error quotes the text it choked on.
      report("corrupt");
      return empty;
    }
    if (!isRecord(parsed) || !isRecord(parsed.partitions)) {
      report("corrupt");
      return empty;
    }
    if (parsed.version !== VERSION) {
      report("version");
      return { partitions, failed: true };
    }
    for (const [name, value] of Object.entries(parsed.partitions))
      partitions.set(name, deps.entriesOf(value));
    return empty;
  }

  async function save(partitions: Partitions<E>): Promise<boolean> {
    const body = {
      version: VERSION,
      partitions: Object.fromEntries(
        [...partitions]
          .filter(([, entries]) => entries.size > 0)
          .map(([name, entries]) => [name, Object.fromEntries(entries)]),
      ),
    };
    const temporary = `${file}.${newId()}.tmp`;
    try {
      await fs.writeFile(temporary, JSON.stringify(body) + "\n", {
        mode: 0o600,
        flag: "wx",
      });
      await fs.rename(temporary, file);
      lastReported = "";
      return true;
    } catch (error) {
      report(codeOf(error));
      await fs.rm(temporary, { force: true }).catch(() => {});
      return false;
    }
  }

  // One write at a time, in the order they were asked: each reads the file as the one before left it.
  let queue: Promise<unknown> = Promise.resolve();
  return {
    async read(partition) {
      try {
        const { partitions, failed } = await load();
        return { entries: partitions.get(partition) ?? new Map(), failed };
      } catch {
        return { entries: new Map(), failed: true };
      }
    },
    change(partition, edit) {
      const run = queue.then(async () => {
        const { partitions, failed } = await load();
        if (failed) return false;
        const mine = partitions.get(partition) ?? new Map<string, E>();
        edit(mine);
        partitions.set(partition, mine);
        return save(partitions);
      });
      queue = run.catch(() => {});
      return run.catch(() => false);
    },
  };
}
