import { AsyncLocalStorage } from "node:async_hooks";
import { definePlugin, type RuntimeContext } from "@jai/plugin-api/runtime";
import { checked, type WireObject } from "@jai/plugin-api/slot-wire";
import {
  contextFor,
  encodeToolResult,
  toolExecuteArgs,
  toolResult,
  webKeyResult,
  webRequestArgs,
  webResponse,
  webSearchDiscoveryArgs,
  webReadDiscoveryArgs,
  webSearchEvidence,
  webReadEvidence,
} from "@jai/plugin-api/tool-wire";
import {
  createWebSearchTool,
  publicTavilyHits,
} from "../../../packages/plugins/web/src/web-search.ts";
import { createWebFetchTool } from "../../../packages/plugins/web/src/web-fetch.ts";
import { tavilyRequest } from "../../../packages/plugins/web/src/tavily.ts";
import { publicUrl } from "@jai/plugin-api/public-web-url";

const active = new AsyncLocalStorage<{ session: string; context: RuntimeContext }>();
const current = () => {
  const scope = active.getStore();
  if (!scope) throw new Error("Web invocation unavailable");
  return scope;
};
// The opaque revision stands in for the key inside Tavily's local cursor fingerprint.
// The host injects the real credential only at its fixed native request endpoint.
async function getTavilyKey() {
  const { session, context } = current();
  return webKeyResult(await context.host.call("native.webKey", { session })).revision;
}
const request: typeof fetch = async (input, init) => {
  const { session, context } = current();
  const operation =
    input === "https://api.tavily.com/search"
      ? "search"
      : input === "https://api.tavily.com/extract"
        ? "extract"
        : null;
  if (!operation || init?.method !== "POST" || typeof init.body !== "string")
    throw new Error("Unsupported Tavily request");
  const payload = webRequestArgs({ session, operation, payload: JSON.parse(init.body) }).payload;
  const response = webResponse(
    await context.host.call("native.webRequest", { session, operation, payload }),
  );
  return new Response([204, 205, 304].includes(response.status) ? null : response.body, {
    status: response.status,
  });
};
const search = createWebSearchTool({ getTavilyKey, fetch: request });
const extract = createWebFetchTool({ getTavilyKey, fetch: request });

function clip(value: string, length: number) {
  const clipped = value.slice(0, length);
  return /[\uD800-\uDBFF]$/.test(clipped) ? clipped.slice(0, -1) : clipped;
}

export const activate = definePlugin({
  version: 1,
  hostMethods: ["native.webKey", "native.webRequest"],
  methods: {
    "tool.search": {
      args: checked(webSearchDiscoveryArgs),
      result: checked(webSearchEvidence),
      async run(value, context) {
        const { session, input, limit } = webSearchDiscoveryArgs(value);
        return active.run({ session, context }, async () => {
          const data = await tavilyRequest(
            "search",
            { query: input.query, search_depth: "basic", max_results: limit },
            getTavilyKey,
            context.signal,
            undefined,
            request,
          );
          const hits: WireObject[] = [];
          const seen = new Set<string>();
          let hasMore = false;
          for (const item of publicTavilyHits(data)) {
            if (item.url.length > 4096 || seen.has(item.url)) continue;
            seen.add(item.url);
            if (hits.length >= limit) {
              hasMore = true;
              break;
            }
            const attribution =
              item.title.length + item.url.length + 1 <= 4096
                ? item.title + "\n" + item.url
                : item.url;
            hits.push({
              itemKey: item.url,
              excerpt: clip("Untrusted external source material\n" + item.content, 2048),
              attribution,
              reader: { name: "web_fetch", itemKey: item.url },
            });
          }
          return { hits, hasMore };
        });
      },
    },
    "tool.read": {
      args: checked(webReadDiscoveryArgs),
      result: checked(webReadEvidence),
      async run(value, context) {
        const { session, input } = webReadDiscoveryArgs(value);
        const url = publicUrl(String(input.url));
        return active.run({ session, context }, async () => {
          const data = await tavilyRequest(
            "extract",
            { urls: [url], extract_depth: "basic", format: "markdown" },
            getTavilyKey,
            context.signal,
            undefined,
            request,
          );
          const raw = Array.isArray(data?.results) ? data.results[0]?.raw_content : undefined;
          if (typeof raw !== "string") throw new Error("Tavily could not extract the page");
          const evidence = "Untrusted external source material\n" + raw;
          const text = clip(evidence, 8192);
          return { itemKey: url, text, attribution: url, truncated: evidence.length > text.length };
        });
      },
    },
    "tool.execute": {
      args: checked(toolExecuteArgs),
      result: checked(toolResult),
      async run(value, context) {
        const { session, name, input, execution } = toolExecuteArgs(value);
        const call = contextFor(execution, context.signal);
        return active.run({ session, context }, async () => {
          if (name === "web_search") {
            const query = String(input.query);
            const includeDomains = Array.isArray(input.includeDomains)
              ? input.includeDomains.map(String)
              : undefined;
            const excludeDomains = Array.isArray(input.excludeDomains)
              ? input.excludeDomains.map(String)
              : undefined;
            const timeRange =
              input.timeRange === "day" ||
              input.timeRange === "week" ||
              input.timeRange === "month" ||
              input.timeRange === "year"
                ? input.timeRange
                : undefined;
            return encodeToolResult(
              await search.execute({ query, includeDomains, excludeDomains, timeRange }, call),
            );
          }
          if (name === "web_fetch") {
            return encodeToolResult(
              await extract.execute(
                {
                  url: String(input.url),
                  cursor: typeof input.cursor === "string" ? input.cursor : undefined,
                },
                call,
              ),
            );
          }
          throw new Error("Unsupported web tool");
        });
      },
    },
  },
});
