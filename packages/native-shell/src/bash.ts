import { spawn } from "node:child_process";
import { prepareBashWorkspace } from "@jai/plugin-api/workspace";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  MAX_SPILL_BYTES,
  formatSpillPreview,
  maxResultChars,
  writeSpill,
} from "@jai/plugin-api/spill";
import type { SpillMeta } from "@jai/plugin-api/contracts";
import type { ToolResult } from "@jai/plugin-api/contracts";
import type { ApproveShellCommand, ToolCallContext } from "@jai/plugin-api/tools";

const STDERR_RESERVE_BYTES = 256 * 1024;
const SPILL_SEPARATOR_BYTES = 32;
export const TIMEOUT = 30_000;

/** Where a command's long output goes: the engine's folder for it, else one beside the chats' scratch folders. */
export const spillRootFor = (workspaceRoot: string, spillRoot?: string) =>
  spillRoot && path.isAbsolute(spillRoot) ? spillRoot : path.join(workspaceRoot, ".spills");

/**
 * What a command prints, kept in two streams up to MAX_SPILL_BYTES in all, and the result made of it: the output, errors in a section of
 * their own, and how it ended. Output longer than a result goes to a file, and the result shows its start and end.
 */
export function captureOutput() {
  const capture = (maxCaptureBytes: () => number) => {
    const decoder = new StringDecoder("utf8");
    let text = "";
    let capturedBytes = 0;
    let totalBytes = 0;
    let totalLines = 0;
    let lastByte = -1;
    let capped = false;
    const countNewlines = (buf: Buffer) => {
      for (let i = 0; i < buf.length; i++) if (buf[i] === 10) totalLines++;
    };
    return {
      get capturedBytes() {
        return capturedBytes;
      },
      write: (chunk: Buffer) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (buf.length > 0) lastByte = buf[buf.length - 1]!;
        totalBytes += buf.length;
        countNewlines(buf);
        if (capped) return;
        const available = maxCaptureBytes() - capturedBytes;
        if (buf.length > available) {
          capped = true;
          if (available > 0) {
            text += decoder.write(buf.subarray(0, available));
            capturedBytes += available;
          }
          if (text.length && /[\uD800-\uDBFF]/.test(text.at(-1)!)) text = text.slice(0, -1);
        } else {
          capturedBytes += buf.length;
          text += decoder.write(buf);
        }
      },
      finish: () => {
        if (!capped) {
          text += decoder.end().replace(/\uFFFD+$/g, "");
        }
        if (text.length && /[\uD800-\uDBFF]/.test(text.at(-1)!)) text = text.slice(0, -1);
        const lines = totalBytes === 0 ? 0 : lastByte === 10 ? totalLines : totalLines + 1;
        return { text, totalBytes, lines, capped };
      },
    };
  };
  const stdoutMax = MAX_SPILL_BYTES - STDERR_RESERVE_BYTES - SPILL_SEPARATOR_BYTES;
  const stdout = capture(() => stdoutMax);
  const stderr = capture(
    () => MAX_SPILL_BYTES - SPILL_SEPARATOR_BYTES - Math.min(stdout.capturedBytes, stdoutMax),
  );
  const whole = () => {
    const out = stdout.finish();
    const err = stderr.finish();
    const bytes = out.totalBytes + err.totalBytes;
    return {
      out,
      err,
      bytes,
      lines: out.lines + err.lines,
      capped: out.capped || err.capped || bytes > MAX_SPILL_BYTES,
    };
  };
  /** Writes both streams to one file, and gives null when it could not be written. */
  const toFile = async (
    { out, err, bytes, lines, capped }: ReturnType<typeof whole>,
    spillRoot: string,
    chatId?: string,
  ): Promise<SpillMeta | null> => {
    const text =
      out.text + (err.text ? (out.text ? `\n[stderr]\n${err.text}` : `[stderr]\n${err.text}`) : "");
    try {
      const meta = await writeSpill(spillRoot, chatId, "bash", text, { bytes, lines });
      return capped ? { ...meta, capped: true } : meta;
    } catch {
      return null;
    }
  };
  return {
    stdout: stdout.write,
    stderr: stderr.write,
    /** All of it in a file, for a command whose result was given before it ended. Called once, when nothing more comes. */
    file: ({ spillRoot, chatId }: { spillRoot: string; chatId?: string }) =>
      toFile(whole(), spillRoot, chatId),
    /**
     * `ending` is the last line, such as "[exit 0]"; `limit` is the longest result the turn keeps whole. Called once, when nothing
     * more comes.
     */
    async result({
      ending,
      failed,
      spillRoot,
      chatId,
      limit = maxResultChars,
    }: {
      ending: string;
      failed: boolean;
      spillRoot: string;
      chatId?: string;
      limit?: number;
    }): Promise<ToolResult> {
      // Reserve space for both streams, truncation notices, and the exit status when both streams are large.
      const streamLimit = (limit - 200) / 2;
      const suffix = `\n${ending}`;
      const all = whole();
      const { out, err } = all;
      const inline = out.text + (err.text ? `\n[stderr]\n${err.text}` : "") + suffix;
      if (!all.capped && inline.length <= limit)
        return { content: inline, ...(failed ? { isError: true } : {}) };
      const spillMeta = await toFile(all, spillRoot, chatId);
      let outPart = out.text;
      let errPart = err.text;
      if (!errPart) {
        outPart = formatSpillPreview("bash", out.text, spillMeta, limit - suffix.length);
      } else if (!outPart) {
        errPart = formatSpillPreview(
          "bash",
          err.text,
          spillMeta,
          limit - suffix.length - "\n[stderr]\n".length,
        );
      } else {
        const avail = limit - suffix.length - "\n[stderr]\n".length;
        if (err.text.length <= streamLimit) {
          outPart = formatSpillPreview("bash", out.text, spillMeta, avail - err.text.length);
        } else if (out.text.length <= streamLimit) {
          errPart = formatSpillPreview("bash", err.text, spillMeta, avail - out.text.length);
        } else {
          const half = Math.floor(avail / 2);
          outPart = formatSpillPreview("bash", out.text, spillMeta, half);
          errPart = formatSpillPreview("bash", err.text, spillMeta, avail - outPart.length);
        }
      }
      const content = outPart + (errPart ? `\n[stderr]\n${errPart}` : "") + suffix;
      return {
        content,
        ...(spillMeta ? { spill: spillMeta } : {}),
        ...(failed ? { isError: true } : {}),
      };
    },
  };
}

export function createBashTool({
  workspaceRoot,
  approveShellCommand,
}: {
  workspaceRoot: string;
  approveShellCommand?: ApproveShellCommand;
}) {
  if (!path.isAbsolute(workspaceRoot || "")) throw new Error("workspaceRoot must be absolute");
  return {
    id: "mac-bash",
    version: "1",
    async execute(
      { command }: { command: string },
      { chatId, signal, workspaceFolder, spillRoot, resultChars }: Partial<ToolCallContext> = {},
    ) {
      if (typeof command !== "string" || command.length > 64 * 1024)
        throw new Error("Invalid command");
      const dir = await prepareBashWorkspace(workspaceRoot, chatId, signal, workspaceFolder);
      if (approveShellCommand) {
        const approval = await approveShellCommand({ command, cwd: dir, chatId, signal });
        signal = signal ? AbortSignal.any([signal, approval]) : approval;
      }
      signal?.throwIfAborted();
      return await new Promise<ToolResult>((resolve, reject) => {
        const child = spawn("/bin/bash", ["-c", command], {
          cwd: dir,
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
        const output = captureOutput();
        let reason: string | undefined;
        let pipeTimer: NodeJS.Timeout | undefined;

        const kill = () => {
          try {
            process.kill(-child.pid!, "SIGKILL");
          } catch {}
        };
        child.stdout.on("data", output.stdout);
        child.stderr.on("data", output.stderr);

        const stop = () => {
          kill();
          child.stdout.destroy();
          child.stderr.destroy();
        };
        const cancel = () => {
          reason = "Cancelled";
          stop();
        };
        signal?.addEventListener("abort", cancel, { once: true });
        if (signal?.aborted) cancel();
        const timer = setTimeout(() => {
          reason = "Timed out";
          stop();
        }, TIMEOUT);
        const cleanup = () => {
          clearTimeout(timer);
          clearTimeout(pipeTimer);
          signal?.removeEventListener("abort", cancel);
        };
        child.on("error", (error) => {
          cleanup();
          reject(error);
        });
        child.on("exit", () => {
          kill();
          pipeTimer = setTimeout(() => {
            child.stdout.destroy();
            child.stderr.destroy();
          }, 100);
        });
        child.on("close", (code, sig) => {
          cleanup();
          void (async () => {
            resolve(
              await output.result({
                ending: reason ? `[${reason}]` : `[exit ${code ?? sig}]`,
                failed: Boolean(reason) || code !== 0,
                spillRoot: spillRootFor(workspaceRoot, spillRoot),
                ...(chatId ? { chatId } : {}),
                limit: resultChars,
              }),
            );
          })();
        });
      });
    },
  };
}
