import type { Readable } from "node:stream";

/** Receives one line that a plugin process printed. */
export type PluginOutput = (line: string) => void;
export interface DeveloperLogLine {
  at: number;
  text: string;
}
const MAX_LINES = 500;
const MAX_LINE_LENGTH = 4000;

/** Passes on whole lines. The rest of a very long line is dropped, so a plugin cannot fill the host's memory. */
export function readLines(stream: Readable | null, output: PluginOutput): void {
  if (!stream) return;
  let line = "";
  const flush = () => {
    if (line) output(line.length > MAX_LINE_LENGTH ? `${line.slice(0, MAX_LINE_LENGTH)}…` : line);
    line = "";
  };
  stream.setEncoding("utf8");
  stream.on("data", (text: string) => {
    const parts = text.split("\n");
    parts.forEach((part, index) => {
      if (index) flush();
      if (line.length <= MAX_LINE_LENGTH)
        line += part.slice(0, MAX_LINE_LENGTH + 1 - line.length).replace(/\r$/, "");
    });
  });
  stream.once("end", flush);
  // A broken pipe ends the log. It must not stop the host.
  stream.on("error", () => {});
}

/** What local plugins printed, for the person who writes them. In memory only: it can hold secrets, so it is never saved. */
export class DeveloperLog {
  readonly #lines = new Map<string, DeveloperLogLine[]>();
  readonly #now: () => number;
  #kept?: ReadonlySet<string>;
  constructor(now: () => number = Date.now) {
    this.#now = now;
  }
  add(lineage: string, text: string): void {
    if (this.#kept && !this.#kept.has(lineage)) return;
    const lines = this.#lines.get(lineage) ?? [];
    lines.push({ at: this.#now(), text });
    if (lines.length > MAX_LINES) lines.splice(0, lines.length - MAX_LINES);
    this.#lines.set(lineage, lines);
  }
  read(lineage: string): DeveloperLogLine[] {
    return (this.#lines.get(lineage) ?? []).map((line) => ({ ...line }));
  }
  clear(lineage: string): void {
    this.#lines.delete(lineage);
  }
  /** Forgets every plugin that is not in the list, for good: a program it started can outlive it and still print. */
  keep(lineages: ReadonlySet<string>): void {
    this.#kept = lineages;
    for (const lineage of this.#lines.keys())
      if (!lineages.has(lineage)) this.#lines.delete(lineage);
  }
}
