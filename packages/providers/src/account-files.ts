import { randomUUID } from "node:crypto";
import type { Dirent, Stats } from "node:fs";
import * as fs from "node:fs/promises";
import { join } from "node:path";

/** One set of sign-in files that is imported together or not at all. */
export interface AccountFileGroup {
  id: string;
  files: string[];
}

type Log = (message: string) => void;

// The sign-in files JAI used to share with the previous JAI in ~/.jai, as import groups. openai-oauth.json and
// openai-host.json are a pair: accounts are bound to the host registration id, so they are only imported together.
export const accountFileGroups: AccountFileGroup[] = [
  { id: "chatgpt", files: ["openai-oauth.json", "openai-host.json"] },
];
/** Where JAI keeps a subscription provider's added accounts, one folder each: a mark that the Terminal's sign-in was removed. */
export const hiddenTerminal = ".terminal-removed";
export const accountFolder = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** What is in a provider's accounts folder: the account folders' names, and whether the Terminal's sign-in is hidden. */
export async function accountFolders(home: string) {
  let entries: Dirent[] = [];
  try {
    entries = await fs.readdir(home, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return {
    hidden: entries.some((entry) => entry.name === hiddenTerminal),
    names: entries
      .filter((entry) => entry.isDirectory() && accountFolder.test(entry.name))
      .map((entry) => entry.name),
  };
}

export const importedMarker = (group: string) => `.imported-${group}`;
const stagingDir = (to: string, group: string) => join(to, `.import-${group}`);
const journalName = "journal.json";

const statOrNull = async (path: string) => {
  try {
    return await fs.lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
};
const sameFile = (a: Stats | null, b: Stats | null) =>
  Boolean(a && b && a.dev === b.dev && a.ino === b.ino);

// Publish a staged group. Each final name is a hard link to its staged copy, so a destination file that shares the
// staged copy's inode was created by this import, and anything else was written by JAI itself. If JAI wrote any of
// the group's files, the import's own links are removed and the group stays open; files JAI wrote are never touched.
async function commit(
  to: string,
  group: string,
  staging: string,
  names: string[],
  log: Log,
): Promise<boolean> {
  const staged: Record<string, Stats | null> = Object.fromEntries(
    await Promise.all(names.map(async (name) => [name, await statOrNull(join(staging, name))])),
  );
  if (names.some((name) => !staged[name])) {
    // A staged copy is gone (a crash while a rolled-back import was being cleaned up): undo the links that can still
    // be identified as the import's own and discard the rest, so the group is staged afresh next time.
    for (const name of names)
      if (staged[name] && sameFile(await statOrNull(join(to, name)), staged[name]))
        await fs.rm(join(to, name), { force: true });
    return false;
  }
  for (const name of names) {
    const current = await statOrNull(join(to, name));
    if (current && !sameFile(current, staged[name])) {
      for (const own of names)
        if (sameFile(await statOrNull(join(to, own)), staged[own]))
          await fs.rm(join(to, own), { force: true });
      log(`Not importing ${names.join(" and ")}: JAI already has its own ${name}.`);
      return false;
    }
  }
  for (const name of names) {
    try {
      await fs.link(join(staging, name), join(to, name));
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== "EEXIST" ||
        !sameFile(await statOrNull(join(to, name)), staged[name])
      )
        throw error;
    }
  }
  await fs.writeFile(
    join(to, importedMarker(group)),
    JSON.stringify({ files: names, at: new Date().toISOString() }),
    { mode: 0o600, flag: "w" },
  );
  return true;
}

// Finish or discard an import a previous start left behind. A staging folder without a journal never published
// anything and is discarded; with a journal it is committed (or rolled back if JAI wrote its own files meanwhile).
async function recover(to: string, group: string, log: Log): Promise<boolean | null> {
  const staging = stagingDir(to, group);
  if (!(await statOrNull(staging))) return null;
  let names: string[] | null = null;
  try {
    names = JSON.parse(await fs.readFile(join(staging, journalName), "utf8")).files;
  } catch {}
  const done = Array.isArray(names) ? await commit(to, group, staging, names, log) : false;
  await fs.rm(staging, { recursive: true, force: true });
  return done;
}

async function importGroup(
  from: string,
  to: string,
  { id, files }: AccountFileGroup,
  log: Log,
): Promise<{ done: boolean; copied: string[] }> {
  if (await statOrNull(join(to, importedMarker(id)))) {
    // The marker is written only after a full commit, so a staging folder left next to it is just litter.
    await fs.rm(stagingDir(to, id), { recursive: true, force: true });
    return { done: true, copied: [] };
  }
  const recovered = await recover(to, id, log);
  if (recovered) return { done: true, copied: files };
  const present: string[] = [];
  for (const name of files) if (await statOrNull(join(to, name))) present.push(name);
  if (present.length === files.length) {
    // JAI already has the whole group (its own sign-in): nothing to import.
    await fs.writeFile(
      join(to, importedMarker(id)),
      JSON.stringify({ files: [], at: new Date().toISOString() }),
      { mode: 0o600, flag: "w" },
    );
    return { done: true, copied: [] };
  }
  if (present.length) {
    log(
      `Not importing ${files.join(" and ")}: JAI has only ${present.join(", ")}, and they belong together.`,
    );
    return { done: false, copied: [] };
  }
  for (const name of files)
    if (!(await statOrNull(join(from, name)))) return { done: false, copied: [] }; // incomplete or absent source: try again later
  const staging = stagingDir(to, id);
  await fs.mkdir(staging, { mode: 0o700 });
  for (const name of files) {
    await fs.copyFile(join(from, name), join(staging, name), fs.constants.COPYFILE_EXCL);
    await fs.chmod(join(staging, name), 0o600);
  }
  // Written last: only a fully staged group has a journal, so a restart never publishes half of it.
  const temp = join(staging, `${journalName}.${randomUUID()}.tmp`);
  await fs.writeFile(temp, JSON.stringify({ files }), { mode: 0o600 });
  await fs.rename(temp, join(staging, journalName));
  const done = await commit(to, id, staging, files, log);
  await fs.rm(staging, { recursive: true, force: true });
  return { done, copied: done ? files : [] };
}

export interface MigrateAccountFilesOptions {
  /** The previous JAI's folder (~/.jai). */
  from: string;
  /** JAI's own accounts folder. */
  to: string;
  groups?: AccountFileGroup[];
  log?: Log;
}

// Import the previous JAI's sign-in files from `from` (~/.jai) into `to` (JAI's own accounts folder), group by group.
// Never moves, deletes or overwrites a file in either folder that the import did not create, and never copies lock
// folders. A group is imported only when all its source files exist and JAI has none of them; it is then marked done
// and never imported again, so a sign-in removed later is not brought back. Incomplete groups are retried on a later
// start, and an interrupted import is finished or rolled back on the next one.
export async function migrateAccountFiles({
  from,
  to,
  groups = accountFileGroups,
  log = console.error,
}: MigrateAccountFilesOptions): Promise<{ done: string[]; copied: string[] }> {
  try {
    await fs.mkdir(to, { recursive: true, mode: 0o700 });
    await fs.chmod(to, 0o700);
  } catch (error) {
    log(`Could not prepare ${to} for the sign-in import: ${(error as Error).message}`);
    return { done: [], copied: [] };
  }
  const done: string[] = [],
    copied: string[] = [];
  for (const group of groups) {
    try {
      const result = await importGroup(from, to, group, log);
      if (result.done) done.push(group.id);
      copied.push(...result.copied);
    } catch (error) {
      // The staging folder stays: the next start finishes or discards it (see recover).
      log(
        `Could not import ${group.files.join(" and ")} from ${from}; will retry on the next start. ${(error as Error).message}`,
      );
    }
  }
  return { done, copied };
}
