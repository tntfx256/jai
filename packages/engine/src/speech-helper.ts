import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { spawn as nodeSpawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { arch as hostArch } from "node:os";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { Runner } from "./retrieval.ts";

const COMPILE_TIMEOUT_MS = 300_000;
const ONE_SHOT_TIMEOUT_MS = 15_000;
const INSTALL_TIMEOUT_MS = 10 * 60_000;

/** One JSON line from `speech-helper.swift`. `text` carries the whole text so far: what is final, then what may still change. */
export type SpeechMessage =
  | { type: "ready" }
  | { type: "text"; final: string; partial: string }
  | { type: "progress"; fraction: number }
  | { type: "done" }
  | { type: "ok" }
  | { type: "installed" }
  | { type: "asset-needed" }
  | { type: "unsupported" }
  | { type: "unavailable" }
  | { type: "error"; message: string };

const SIMPLE_TYPES = new Set([
  "ready",
  "done",
  "ok",
  "installed",
  "asset-needed",
  "unsupported",
  "unavailable",
]);

/** Parses one line of the helper's output; anything malformed is null. */
export function parseSpeechLine(line: string): SpeechMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const message = value as Record<string, unknown>;
  if (message.type === "text")
    return typeof message.final === "string" && typeof message.partial === "string"
      ? { type: "text", final: message.final, partial: message.partial }
      : null;
  if (message.type === "progress")
    return typeof message.fraction === "number" && Number.isFinite(message.fraction)
      ? { type: "progress", fraction: Math.min(1, Math.max(0, message.fraction)) }
      : null;
  if (message.type === "error")
    return {
      type: "error",
      message: typeof message.message === "string" ? message.message : "Dictation failed.",
    };
  return typeof message.type === "string" && SIMPLE_TYPES.has(message.type)
    ? ({ type: message.type } as SpeechMessage)
    : null;
}

/** Splits a byte stream into lines and hands each parsed message on. */
export function speechLineReader(onMessage: (message: SpeechMessage) => void) {
  let pending = "";
  // One decoder for the stream: a character whose bytes are split across two chunks is joined, not replaced.
  const decoder = new StringDecoder("utf8");
  return (chunk: Buffer | string) => {
    pending += typeof chunk === "string" ? chunk : decoder.write(chunk);
    let index = pending.indexOf("\n");
    while (index >= 0) {
      const line = pending.slice(0, index).trim();
      pending = pending.slice(index + 1);
      if (line) {
        const message = parseSpeechLine(line);
        if (message) onMessage(message);
      }
      index = pending.indexOf("\n");
    }
  };
}

/** A running `listen`: PCM in (16 kHz mono 16-bit little-endian), messages out. */
export interface SpeechListener {
  write(chunk: Uint8Array): void;
  /** Closes the audio; the helper finalizes what it heard, sends `done` and exits. */
  end(): void;
  kill(): void;
  onMessage(listener: (message: SpeechMessage) => void): void;
  onExit(listener: (code: number | null) => void): void;
}

export interface SpawnedProcess {
  stdin: {
    write(chunk: Uint8Array): unknown;
    end(): unknown;
    on(event: "error", listener: () => void): unknown;
  };
  stdout: { on(event: "data", listener: (chunk: Buffer | string) => void): unknown };
  on(event: "exit", listener: (code: number | null) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  kill(): unknown;
}
export type SpawnProcess = (command: string, args: string[]) => SpawnedProcess;

const defaultRun: Runner = (command, args, input, timeout) =>
  new Promise((resolve) => {
    const child = nodeSpawn(command, args, { stdio: ["pipe", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => child.kill(), timeout);
    child.stdout.on("data", (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ status: 1, output: "" });
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, output: Buffer.concat(chunks).toString("utf8") });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input ?? undefined);
  });

const defaultSpawn: SpawnProcess = (command, args) =>
  nodeSpawn(command, args, { stdio: ["pipe", "pipe", "ignore"] });

/** The helper's Swift source, which the build compiles (`compileSpeechHelper`). A function: a bundle without `import.meta.url` may load this module. */
export const speechHelperSource = () =>
  fileURLToPath(new URL("./speech-helper.swift", import.meta.url));
/** SpeechAnalyzer, which the helper uses, is in macOS 26 and later. */
export const SPEECH_HELPER_MIN_MACOS = "26.0";

/**
 * Compiles the helper to `output`, optimized, for this Mac's architecture and macOS 26 or later: to a temp file, then an atomic rename.
 * The desktop build and the Mac package do this (apps/desktop/scripts/build-speech-helper.mjs); the app never compiles at run time.
 * False without `/usr/bin/swiftc` or when the compile fails (an SDK without SpeechAnalyzer fails it).
 */
export async function compileSpeechHelper(
  output: string,
  {
    source = speechHelperSource(),
    arch = hostArch() === "x64" ? "x86_64" : "arm64",
    run = defaultRun,
  }: { source?: string; arch?: string; run?: Runner } = {},
): Promise<boolean> {
  if (!existsSync(source) || !existsSync("/usr/bin/swiftc")) return false;
  mkdirSync(dirname(output), { recursive: true });
  const temp = `${output}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const result = await run(
      "/usr/bin/swiftc",
      ["-O", "-target", `${arch}-apple-macos${SPEECH_HELPER_MIN_MACOS}`, source, "-o", temp],
      null,
      COMPILE_TIMEOUT_MS,
    );
    if (result.status !== 0 || !existsSync(temp)) return false;
    renameSync(temp, output);
    return true;
  } catch {
    return false;
  } finally {
    rmSync(temp, { force: true });
  }
}

/**
 * On-device dictation through Apple's SpeechAnalyzer (macOS 26+), by the Swift helper the build compiled and the app ships (`binary`).
 * `prepare` is false on other platforms and when the binary is missing (a build on a Mac without the Command Line Tools), so callers
 * show "dictation not available on this Mac"; an older macOS is the helper's own `unavailable` answer.
 */
export class SpeechHelper {
  declare binary: string | null;
  declare run: Runner;
  declare spawn: SpawnProcess;
  declare platform: string;

  constructor({
    binary,
    run = defaultRun,
    spawn = defaultSpawn,
    platform = process.platform,
  }: {
    binary: string | null;
    run?: Runner;
    spawn?: SpawnProcess;
    platform?: string;
  }) {
    this.binary = binary;
    this.run = run;
    this.spawn = spawn;
    this.platform = platform;
  }

  /** Whether the helper can run here: macOS, and the shipped binary is present. */
  async prepare(): Promise<boolean> {
    return this.platform === "darwin" && Boolean(this.binary) && existsSync(this.binary as string);
  }

  async oneShot(mode: "check", locale: string, timeout: number): Promise<SpeechMessage> {
    if (!(await this.prepare()) || !this.binary) return { type: "unavailable" };
    const result = await this.run(this.binary, [mode, locale], null, timeout);
    const lines = result.output.split("\n").filter((line) => line.trim());
    const message = lines.length ? parseSpeechLine(lines[lines.length - 1]) : null;
    return message ?? { type: "error", message: "The dictation helper gave no answer." };
  }

  /** Whether the locale's model is installed: `ok`, `asset-needed`, `unsupported` or `unavailable`. */
  check(locale: string): Promise<SpeechMessage> {
    return this.oneShot("check", locale, ONE_SHOT_TIMEOUT_MS);
  }

  /**
   * Downloads the locale's model through macOS (`AssetInventory`), reporting its share done. `signal` cancels it (the helper is
   * killed, which is `{ type: "error" }`).
   */
  async install(
    locale: string,
    { onProgress, signal }: { onProgress?: (fraction: number) => void; signal?: AbortSignal } = {},
  ): Promise<SpeechMessage> {
    if (!(await this.prepare()) || !this.binary) return { type: "unavailable" };
    const child = this.spawn(this.binary, ["install", locale]);
    let last: SpeechMessage | null = null;
    return new Promise((resolve) => {
      const timer = setTimeout(() => child.kill(), INSTALL_TIMEOUT_MS);
      const abort = () => child.kill();
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      child.stdout.on(
        "data",
        speechLineReader((message) => {
          if (message.type === "progress") onProgress?.(message.fraction);
          else last = message;
        }),
      );
      child.stdin.on("error", () => {});
      child.stdin.end();
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        resolve(last ?? { type: "error", message: "The download stopped." });
      };
      child.on("exit", done);
      child.on("error", done);
    });
  }

  /** Starts a `listen`. Call `prepare` first; this throws when there is no binary. */
  listen(locale: string): SpeechListener {
    if (!this.binary) throw new Error("The dictation helper is missing.");
    const child = this.spawn(this.binary, ["listen", locale]);
    const messageListeners: ((message: SpeechMessage) => void)[] = [];
    const exitListeners: ((code: number | null) => void)[] = [];
    let exited = false;
    const exit = (code: number | null) => {
      if (exited) return;
      exited = true;
      for (const listener of exitListeners) listener(code);
    };
    child.stdout.on(
      "data",
      speechLineReader((message) => {
        for (const listener of messageListeners) listener(message);
      }),
    );
    child.stdin.on("error", () => {});
    child.on("error", () => exit(null));
    child.on("exit", (code) => exit(code));
    let ended = false;
    return {
      write(chunk) {
        if (!ended && !exited) child.stdin.write(chunk);
      },
      end() {
        if (ended) return;
        ended = true;
        child.stdin.end();
      },
      kill() {
        ended = true;
        child.kill();
      },
      onMessage(listener) {
        messageListeners.push(listener);
      },
      onExit(listener) {
        exitListeners.push(listener);
      },
    };
  }
}
