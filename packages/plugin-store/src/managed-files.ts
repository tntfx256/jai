import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, realpath, rename, rm, rmdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { digest } from "./json.ts";
import type { StagedVersion } from "./ledger.ts";
import { archivePath } from "./paths.ts";

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const HASH = /^[a-f0-9]{64}$/;
function token(value: string, expression: RegExp) {
  if (!expression.test(value)) throw new Error("Invalid managed path token");
  return value;
}

async function present(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function directory(path: string) {
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (await realpath(path)) !== path)
    throw new Error("Unsafe managed directory");
}

async function syncPath(path: string) {
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    await fd.sync();
  } finally {
    await fd.close();
  }
}

async function ensureDirectory(path: string) {
  if (!(await present(path))) {
    await mkdir(path, { mode: 0o700 });
    await syncPath(dirname(path));
  }
  await directory(path);
}

/** Only generated operation, lineage and hash tokens can identify files below these roots. */
export class ManagedFiles {
  readonly plugins: string;
  readonly incoming: string;
  readonly versions: string;

  constructor(profile: string) {
    this.plugins = join(profile, "plugins");
    this.incoming = join(this.plugins, ".incoming");
    this.versions = join(this.plugins, "versions");
  }

  async initialize() {
    await ensureDirectory(this.plugins);
    await ensureDirectory(this.incoming);
    await ensureDirectory(this.versions);
  }

  async operation(id: string): Promise<string> {
    const path = join(this.incoming, token(id, UUID));
    await ensureDirectory(path);
    return path;
  }

  version(lineage: string, sha256: string): string {
    return join(this.versions, token(lineage, UUID), token(sha256, HASH));
  }

  private stagePath(operation: string, incoming: string): string {
    if (!/^\.incoming-[a-zA-Z0-9]{6}$/.test(incoming)) throw new Error("Invalid staging directory");
    return join(this.incoming, token(operation, UUID), incoming);
  }

  async inspectTree(path: string) {
    await directory(path);
    const directories: string[] = [path];
    const files = new Map<string, string>();
    async function walk(relative: string) {
      for (const name of await readdir(join(path, relative))) {
        const child = relative ? relative + "/" + name : name;
        archivePath(child);
        const full = join(path, child);
        const info = await lstat(full);
        if (info.uid !== process.getuid?.() || (await realpath(full)) !== full)
          throw new Error("Managed tree contains a link");
        if (info.isDirectory()) {
          directories.push(full);
          if (directories.length > 2048) throw new Error("Too many managed directories");
          await walk(child);
        } else {
          if (!info.isFile() || info.nlink !== 1 || files.size >= 512)
            throw new Error("Managed tree contains unsafe file");
          files.set(child, full);
        }
      }
    }
    await walk("");
    return { directories, files };
  }

  async verify(path: string, staged: Pick<StagedVersion, "inventory">) {
    const tree = await this.inspectTree(path);
    if (
      tree.files.size !== staged.inventory.length ||
      new Set(staged.inventory.map((record) => record.path)).size !== staged.inventory.length ||
      staged.inventory.reduce((total, record) => total + record.size, 0) > 64 * 1024 * 1024
    )
      throw new Error("Managed inventory changed");
    for (const record of staged.inventory) {
      const full = tree.files.get(record.path);
      if (!full || record.size > 16 * 1024 * 1024) throw new Error("Managed inventory mismatch");
      const fd = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const info = await fd.stat();
        if (!info.isFile() || info.nlink !== 1 || info.size !== record.size)
          throw new Error("Managed inventory size mismatch");
        const bytes = Buffer.alloc(record.size);
        const { bytesRead } = await fd.read(bytes, 0, record.size, 0);
        const after = await fd.stat();
        if (
          bytesRead !== record.size ||
          after.size !== info.size ||
          after.mtimeMs !== info.mtimeMs ||
          after.ctimeMs !== info.ctimeMs ||
          digest(bytes) !== record.sha256
        )
          throw new Error("Managed inventory hash mismatch");
      } finally {
        await fd.close();
      }
    }
    return tree;
  }

  async hasVersion(lineage: string, sha256: string): Promise<boolean> {
    const path = this.version(lineage, sha256);
    if (!(await present(path))) return false;
    await directory(path);
    return true;
  }

  async finalize(operation: string, staged: StagedVersion) {
    const from = this.stagePath(operation, staged.incoming);
    const to = this.version(staged.lineage, staged.sha256);
    await ensureDirectory(dirname(to));
    if (await present(to)) {
      await this.verify(to, staged);
      return;
    }
    const tree = await this.verify(from, staged);
    for (const file of tree.files.values()) {
      await chmod(file, 0o444);
      await syncPath(file);
    }
    for (const directory of tree.directories.reverse()) {
      // APFS cross-parent directory rename requires a writable source root.
      if (directory !== from) await chmod(directory, 0o555);
      await syncPath(directory);
    }
    await rename(from, to);
    await chmod(to, 0o555);
    await syncPath(to);
    await syncPath(dirname(from));
    await syncPath(dirname(to));
    await this.verify(to, staged);
  }

  private async removeTree(path: string): Promise<void> {
    if (!(await present(path))) return;
    // Validate every descendant before changing any permissions. Never chmod a linked target.
    const tree = await this.inspectTree(path);
    for (const directory of tree.directories) await chmod(directory, 0o700);
    await rm(path, { recursive: true, force: false });
    await syncPath(dirname(path));
  }

  async discardOperation(id: string) {
    await this.removeTree(join(this.incoming, token(id, UUID)));
  }

  async removeVersion(lineage: string, sha256: string) {
    const path = this.version(lineage, sha256);
    if (!(await present(dirname(path)))) return;
    await directory(dirname(path));
    await this.removeTree(path);
    if (!(await readdir(dirname(path))).length) {
      await rmdir(dirname(path));
      await syncPath(this.versions);
    }
  }
}
