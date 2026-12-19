import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Runner } from "./retrieval.ts";

export const MAX_PDF_TEXT_CHARS = 200_000;
const DEFAULT_EXTRACT_TIMEOUT_MS = 10_000;
const COMPILE_TIMEOUT_MS = 60_000;

export interface PdfExtractResult {
  pageCount: number | null;
  text: string | null;
  invalid?: boolean;
  locked?: boolean;
  unavailable?: boolean;
}

const defaultRun: Runner = (command, args, input, timeout) =>
  new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "ignore"] });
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
    child.stdin.end(input);
  });

function parsePdfExtractResponse(result: {
  status: number | null;
  output: string;
}): PdfExtractResult {
  if (result.output) {
    try {
      const parsed = JSON.parse(result.output) as {
        pageCount?: unknown;
        text?: unknown;
        invalid?: unknown;
        locked?: unknown;
      };
      if (parsed && typeof parsed === "object") {
        if (parsed.locked === true || result.status === 3) {
          return { pageCount: null, text: null, locked: true };
        }
        if (parsed.invalid === true || result.status === 2) {
          return { pageCount: null, text: null, invalid: true };
        }
        if (result.status === 0) {
          const pageCount =
            typeof parsed.pageCount === "number" &&
            Number.isInteger(parsed.pageCount) &&
            parsed.pageCount >= 0
              ? parsed.pageCount
              : null;
          if (pageCount === null) return { pageCount: null, text: null, unavailable: true };
          const rawText = typeof parsed.text === "string" ? parsed.text : null;
          const text =
            rawText !== null && rawText.length > MAX_PDF_TEXT_CHARS
              ? rawText.slice(0, MAX_PDF_TEXT_CHARS)
              : rawText;
          return { pageCount, text };
        }
      }
    } catch {
      if (result.status === 2) return { pageCount: null, text: null, invalid: true };
      if (result.status === 3) return { pageCount: null, text: null, locked: true };
      return { pageCount: null, text: null, unavailable: true };
    }
  }
  if (result.status === 2) return { pageCount: null, text: null, invalid: true };
  if (result.status === 3) return { pageCount: null, text: null, locked: true };
  return { pageCount: null, text: null, unavailable: true };
}

/**
 * Local macOS PDFKit metadata & text extractor, compiled lazily on first use with atomic temp-file + rename.
 * Distinguishes corrupt (`invalid`) and password-protected (`locked`) PDFs, and returns `{ pageCount: null, text: null, unavailable: true }`
 * on non-macOS, missing `swiftc`, missing source, or timeout.
 */
export class PdfExtractor {
  declare binary: string | null;
  declare initializing: Promise<void> | undefined;
  declare runner: Runner;
  declare platform: string;
  declare cacheDir: string;
  declare sourcePath: string | null;
  declare timeoutMs: number;

  constructor({
    run: runner = defaultRun,
    platform = process.platform,
    cacheDir = join(tmpdir(), "jai-pdf"),
    sourcePath = null,
    timeoutMs = DEFAULT_EXTRACT_TIMEOUT_MS,
  }: {
    run?: Runner;
    platform?: string;
    cacheDir?: string;
    sourcePath?: string | null;
    timeoutMs?: number;
  } = {}) {
    this.binary = null;
    this.runner = runner;
    this.platform = platform;
    this.cacheDir = cacheDir;
    this.sourcePath = sourcePath;
    this.timeoutMs = timeoutMs;
  }

  async init(): Promise<void> {
    if (this.initializing) return this.initializing;
    this.initializing = this.initialize();
    return this.initializing;
  }

  async initialize(): Promise<void> {
    if (this.platform !== "darwin") return;
    const source =
      this.sourcePath ?? fileURLToPath(new URL("./pdf-extract.swift", import.meta.url));
    let sourceBytes: Buffer;
    try {
      if (!existsSync(source)) return;
      sourceBytes = readFileSync(source);
    } catch {
      return;
    }
    const hash = createHash("sha256").update(sourceBytes).digest("hex").slice(0, 16);
    mkdirSync(this.cacheDir, { recursive: true });
    const binary = join(this.cacheDir, `pdf-extract-${hash}`);
    if (!existsSync(binary)) {
      const tempBinary = `${binary}.${process.pid}.${randomUUID()}.tmp`;
      try {
        const result = await this.runner(
          "/usr/bin/swiftc",
          [source, "-o", tempBinary],
          null,
          COMPILE_TIMEOUT_MS,
        );
        if (result.status !== 0) return;
        if (existsSync(tempBinary)) renameSync(tempBinary, binary);
      } catch {
        return;
      } finally {
        rmSync(tempBinary, { force: true });
      }
    }
    this.binary = binary;
  }

  async extract(pdfPath: string, options?: { timeoutMs?: number }): Promise<PdfExtractResult> {
    try {
      await this.init();
      if (!this.binary) return { pageCount: null, text: null, unavailable: true };
      const result = await this.runner(
        this.binary,
        [pdfPath],
        null,
        options?.timeoutMs ?? this.timeoutMs,
      );
      return parsePdfExtractResponse(result);
    } catch {
      return { pageCount: null, text: null, unavailable: true };
    }
  }

  async extractPageRange(
    pdfPath: string,
    startPage: number,
    endPage: number,
    options?: { timeoutMs?: number },
  ): Promise<PdfExtractResult> {
    if (
      !Number.isInteger(startPage) ||
      startPage < 1 ||
      !Number.isInteger(endPage) ||
      endPage < startPage
    ) {
      throw new Error(`Invalid PDF page range: ${startPage}-${endPage}.`);
    }
    try {
      await this.init();
      if (!this.binary) return { pageCount: null, text: null, unavailable: true };
      const result = await this.runner(
        this.binary,
        [pdfPath, String(startPage), String(endPage)],
        null,
        options?.timeoutMs ?? this.timeoutMs,
      );
      return parsePdfExtractResponse(result);
    } catch {
      return { pageCount: null, text: null, unavailable: true };
    }
  }
}
