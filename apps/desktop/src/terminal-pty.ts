import { execFile } from "node:child_process";
import { access, chmod, constants } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import type { PtyFactory } from "./terminal-ipc.ts";

/**
 * The real pty: node-pty, loaded when the first shell opens (it is a native module, so plain-Node tests never import this file).
 * node-pty 1.1.0 is N-API, one binary for Node and for Electron, with prebuilds for macOS. Its tarball ships `spawn-helper` without the
 * executable bit, and spawning fails ("posix_spawnp failed") until it has one: it is set here before the first shell, and a failure says so.
 */
export async function loadNodePty(): Promise<PtyFactory> {
  const require = createRequire(import.meta.url);
  await ensureSpawnHelper(path.dirname(require.resolve("node-pty/package.json")));
  const pty = (await import("node-pty")) as unknown as {
    spawn?: typeof import("node-pty").spawn;
    default?: { spawn: typeof import("node-pty").spawn };
  };
  const spawn = pty.spawn ?? pty.default?.spawn;
  if (!spawn) throw new Error("node-pty has no spawn");
  return (file, args, options) => spawn(file, args, { ...options, encoding: "utf8" });
}

/** Makes `spawn-helper` executable when it is not; throws a sentence the tab can show when it cannot (a read-only install). */
export async function ensureSpawnHelper(
  packageDir: string,
  platform = process.platform,
  arch = process.arch,
) {
  if (platform !== "darwin") return;
  const helper = path.join(packageDir, "prebuilds", `${platform}-${arch}`, "spawn-helper");
  try {
    await access(helper, constants.X_OK);
    return;
  } catch {
    /* not executable: set it below */
  }
  try {
    await chmod(helper, 0o755);
  } catch (error) {
    throw new Error(
      `the terminal's helper (${helper}) is not executable and could not be made so: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** The processes on the tty of a shell (`ps -t`): what is still there after the shell was asked to hang up. */
export function ttyPids(pid: number): Promise<number[]> {
  const run = (args: string[]) =>
    new Promise<string>((resolve) =>
      execFile("/bin/ps", args, { timeout: 2000 }, (error, stdout) =>
        resolve(error ? "" : String(stdout)),
      ),
    );
  return (async () => {
    const tty = (await run(["-o", "tty=", "-p", String(pid)])).trim();
    if (!tty || tty === "??" || tty === "?") return [];
    return (await run(["-t", tty, "-o", "pid="]))
      .split("\n")
      .map((line) => Number(line.trim()))
      .filter((n) => Number.isInteger(n) && n > 1);
  })();
}
