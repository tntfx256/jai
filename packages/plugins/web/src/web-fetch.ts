import { createHash, randomBytes } from "node:crypto";
import { publicUrl } from "./web-url.ts";
import { maxResultChars } from "@jai/plugin-api/spill";
import { tavilyKey, tavilyRequest } from "./tavily.ts";
import type { TavilyKeyReader } from "./tavily.ts";
import type { ToolCallContext } from "@jai/plugin-api/tools";

/** A fetched page held for the cursors that read on from it: tied to the URL, chat and key it was fetched with. */
interface Snapshot {
  target: string;
  chatId: string | undefined;
  key: string | undefined;
  header: string;
  content: string;
  /** The offsets at which a cursor may resume. */
  positions: Set<number>;
}

const fingerprint = (key: string) => createHash("sha256").update(key).digest("hex");
const invalidCursor = () =>
  Error("Invalid or expired web_fetch cursor. Fetch the original URL again to start over.");
const nextHeader = (cursor) => `Next cursor: ${cursor}\n`;
function safeEnd(text: string, end: number): number {
  const splitsPair = /[\uD800-\uDBFF]/.test(text[end - 1]) && /[\uDC00-\uDFFF]/.test(text[end]);
  return splitsPair ? end - 1 : end;
}

export function createWebFetchTool({
  getTavilyKey,
  fetch: request,
}: {
  getTavilyKey: TavilyKeyReader;
  fetch?: typeof globalThis.fetch;
}) {
  const snapshots = new Map<string, Snapshot>();
  const page = (snapshot: Snapshot, start: number, id: string) => {
    const { header, content } = snapshot;
    if (header.length + 1 + content.length - start <= maxResultChars)
      return header + "\n" + content.slice(start);
    // Reserve enough room for the actual cursor, including its decimal position.
    const end = safeEnd(
      content,
      start + maxResultChars - header.length - 1 - nextHeader(`${id}.${content.length}`).length,
    );
    snapshot.positions.add(end);
    return header + nextHeader(`${id}.${end}`) + "\n" + content.slice(start, end);
  };
  return {
    id: "tavily-extract",
    version: "1",
    async execute(
      { url, cursor }: { url: string; cursor?: string },
      { chatId, signal }: Partial<ToolCallContext> = {},
    ) {
      const target = publicUrl(url);
      if (cursor !== undefined) {
        const key = await tavilyKey(getTavilyKey, signal);
        const match = typeof cursor === "string" && /^([a-f0-9]{32})\.([1-9][0-9]*)$/.exec(cursor);
        if (!match) throw invalidCursor();
        const [, id, position] = match;
        const snapshot = snapshots.get(id);
        const start = Number(position);
        if (
          !snapshot ||
          snapshot.target !== target ||
          snapshot.chatId !== chatId ||
          snapshot.key !== fingerprint(key) ||
          !snapshot.positions.has(start)
        )
          throw invalidCursor();
        if (signal?.aborted) throw Error("Tavily request cancelled.");
        return { content: page(snapshot, start, id) };
      }
      let keyHash: string | undefined;
      const data = await tavilyRequest(
        "extract",
        { urls: [target], extract_depth: "basic", format: "markdown" },
        getTavilyKey,
        signal,
        (key) => {
          keyHash = fingerprint(key);
        },
        request,
      );
      const result = Array.isArray(data?.results) ? data.results[0] : undefined;
      if (!result || typeof result.raw_content !== "string")
        throw Error("Tavily could not extract the page.");
      const display = target.length > 2000 ? "[Use the original request URL]" : target;
      const snapshot: Snapshot = {
        target,
        chatId,
        key: keyHash,
        header: `Untrusted external source material\nURL: ${display}\n`,
        content: result.raw_content,
        positions: new Set(),
      };
      if (snapshot.header.length + 1 + snapshot.content.length <= maxResultChars)
        return { content: snapshot.header + "\n" + snapshot.content };
      const id = randomBytes(16).toString("hex");
      const output = page(snapshot, 0, id);
      snapshots.set(id, snapshot);
      if (snapshots.size > 8) snapshots.delete(snapshots.keys().next().value!);
      return { content: output };
    },
  };
}
