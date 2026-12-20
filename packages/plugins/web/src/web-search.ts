import { tavilyRequest } from "./tavily.ts";
import { publicUrl } from "./web-url.ts";
import { maxResultChars } from "@jai/plugin-api/spill";
import type { TavilyKeyReader } from "./tavily.ts";
import type { ToolCallContext } from "@jai/plugin-api/tools";

/** The arguments web_search's contract validates. */
interface WebSearchArgs {
  query: string;
  includeDomains?: string[];
  excludeDomains?: string[];
  timeRange?: "day" | "week" | "month" | "year";
}

const prefix = "Untrusted external source material\n\n";
const clip = (value: string, length: number) => {
  let result = value.slice(0, length);
  if (/[\uD800-\uDBFF]/.test(result.at(-1)!)) result = result.slice(0, -1);
  return result;
};

/** Normalized public search rows shared by the ordinary tool and structured discovery. */
export function* publicTavilyHits(
  data: unknown,
): Iterable<{ title: string; url: string; content: string }> {
  if (!data || typeof data !== "object" || !("results" in data) || !Array.isArray(data.results))
    throw Error("Tavily returned an invalid response.");
  for (const item of data.results) {
    if (
      !item ||
      typeof item.title !== "string" ||
      !item.title.trim() ||
      typeof item.url !== "string" ||
      typeof item.content !== "string"
    )
      continue;
    let url;
    try {
      url = publicUrl(item.url);
    } catch {
      continue;
    }
    if (url.length > 8192) continue;
    yield { title: clip(item.title, 500), url, content: item.content };
  }
}

export function createWebSearchTool({
  getTavilyKey,
  fetch: request,
}: {
  getTavilyKey: TavilyKeyReader;
  fetch?: typeof globalThis.fetch;
}) {
  return {
    id: "tavily-search",
    version: "1",
    async execute(
      { query, includeDomains, excludeDomains, timeRange }: WebSearchArgs,
      { signal }: Partial<ToolCallContext> = {},
    ) {
      const body: Record<string, unknown> = { query, search_depth: "basic", max_results: 5 };
      if (includeDomains !== undefined) body.include_domains = includeDomains;
      if (excludeDomains !== undefined) body.exclude_domains = excludeDomains;
      if (timeRange !== undefined) body.time_range = timeRange;
      const data = await tavilyRequest("search", body, getTavilyKey, signal, undefined, request);
      const hits: { base: string; snippet: string }[] = [];
      let used = prefix.length;
      for (const item of publicTavilyHits(data)) {
        if (hits.length === 5) break;
        const { title, url } = item;
        const base = `${title}\n${url}\n`;
        const separator = hits.length ? 2 : 0;
        if (used + separator + base.length > maxResultChars) continue;
        used += separator + base.length;
        hits.push({ base, snippet: item.content });
      }
      let remaining = maxResultChars - used;
      const results = hits.map(({ base, snippet }, index) => {
        const share = Math.floor(remaining / (hits.length - index));
        const text = clip(snippet, Math.min(1000, share));
        remaining -= text.length;
        return base + text;
      });
      return { content: prefix + (results.join("\n\n") || "No results.") };
    },
  };
}
