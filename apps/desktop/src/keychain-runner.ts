import type { RunBuffer } from "./chrome-cookies.ts";

/**
 * Runs the macOS `security` command for `readChromePassword` (chrome-cookies.ts), which makes macOS ask the person to allow
 * Chrome's "Chrome Safe Storage" key. It is `spawn`, not `execFile`, so that JAI holds what the command printed only as chunks it can
 * zero: the password is on stdout, and a buffer that `execFile` collects is out of reach.
 *
 * - The child's stdin and stderr are ignored. Its stdout is counted; past `KEYCHAIN_MAX_BYTES` the child is killed and what is held is
 *   zeroed (a Chrome key is 16 to 24 characters: more is not a key).
 * - Its environment is a handful of variables, not JAI's. No timeout: the person may take as long as they like over the prompt, and
 *   the import's Cancel ends it by aborting the signal.
 * - Aborting the signal kills the child (SIGTERM) and rejects at once. Whether killing it takes the macOS prompt off the screen is
 *   not checked; a late Allow reads nothing, because the child is gone.
 * - A rejection carries a numeric `code` only for a non-zero exit, which is what `readChromePassword` reads. Nothing the child printed
 *   is ever in an error.
 *
 * Zeroing is best effort: a chunk is zeroed once it is no longer needed, but the Buffer the caller gets is a copy, and the JavaScript
 * runtime may have copied bytes in ways this code cannot see.
 */

export const KEYCHAIN_MAX_BYTES = 4096;

/** What of a child process the runner uses: `spawn`'s result. */
export type ChildLike = {
  stdout: { on(event: "data", listener: (chunk: Buffer) => void): unknown } | null;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "close", listener: (code: number | null, signal: string | null) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
};
export type SpawnLike = (
  file: string,
  args: string[],
  options: { stdio: ["ignore", "pipe", "ignore"]; env: Record<string, string> },
) => ChildLike;

/** The variables the command gets: where the user's keychain is (the home and the user) and a fixed path. */
export function minimalEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const kept: Record<string, string> = { PATH: "/usr/bin:/bin" };
  for (const name of ["HOME", "USER", "LOGNAME", "TMPDIR"]) {
    const value = env[name];
    if (typeof value === "string" && value.length > 0) kept[name] = value;
  }
  return kept;
}

const failure = (message: string, code?: number): Error =>
  code === undefined ? new Error(message) : Object.assign(new Error(message), { code });

/**
 * `(signal) => RunBuffer`: the function `readChromePassword` takes, bound to one import's abort signal. `readChromePassword` calls it once.
 */
export function createSecurityRunner(
  spawn: SpawnLike,
  env: NodeJS.ProcessEnv,
): (signal: AbortSignal) => RunBuffer {
  return (signal) => (file, args) =>
    new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(failure("cancelled"));
        return;
      }
      const chunks: Buffer[] = [];
      let held = 0;
      let done = false;
      let child: ChildLike;
      const zero = () => {
        for (const chunk of chunks) chunk.fill(0);
        chunks.length = 0;
        held = 0;
      };
      const finish = (settle: () => void) => {
        if (done) return;
        done = true;
        signal.removeEventListener("abort", onAbort);
        settle();
      };
      const onAbort = () =>
        finish(() => {
          zero();
          try {
            child.kill("SIGTERM");
          } catch {
            // Already gone.
          }
          reject(failure("cancelled"));
        });
      try {
        child = spawn(file, args, { stdio: ["ignore", "pipe", "ignore"], env: minimalEnv(env) });
      } catch {
        reject(failure("The security command could not start"));
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      child.stdout?.on("data", (chunk) => {
        // After the command is settled (cancelled, too long, failed) what still arrives is zeroed on the spot.
        if (done) {
          chunk.fill(0);
          return;
        }
        held += chunk.length;
        chunks.push(chunk);
        if (held > KEYCHAIN_MAX_BYTES)
          finish(() => {
            zero();
            try {
              child.kill("SIGTERM");
            } catch {
              // Already gone.
            }
            reject(failure("The security command printed too much"));
          });
      });
      child.on("error", () =>
        finish(() => {
          zero();
          reject(failure("The security command could not run"));
        }),
      );
      child.on("close", (code, exitSignal) =>
        finish(() => {
          if (code === 0) {
            const stdout = Buffer.concat(chunks);
            zero();
            resolve({ stdout });
            return;
          }
          zero();
          // A signal exit has no code: it is a failure with no exit code, as a spawn failure is.
          reject(
            typeof code === "number"
              ? failure("The security command failed", code)
              : failure(`The security command was stopped${exitSignal ? " by a signal" : ""}`),
          );
        }),
      );
    });
}
