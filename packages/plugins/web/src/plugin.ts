import { createWebSearchTool } from "./web-search.ts";
import { createWebFetchTool } from "./web-fetch.ts";
import type { ToolPlugin } from "@jai/plugin-api/tools";

export const tavilyPlugin: ToolPlugin = {
  family: "web",
  where: "both",
  id: "tavily",
  version: "1",
  label: "Tavily",
  line: "Searches and reads pages",
  // The id names the stored key (tool-keys/tavily.json) and the old JAI's Keychain entry: it stays.
  settings: [{ id: "tavily", kind: "secret", label: "Tavily key" }],
  create({ secret, fetch }) {
    const getTavilyKey = () => secret("tavily");
    return {
      web_search: createWebSearchTool({ getTavilyKey, fetch }),
      web_fetch: createWebFetchTool({ getTavilyKey, fetch }),
    };
  },
};
