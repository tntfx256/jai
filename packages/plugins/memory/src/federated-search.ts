import { federatedSearch } from "memory-retrieval";
import type { ToolImplementation } from "@jai/plugin-api/tools";

/** Opt-in memory_search implementation. The host owns grants, dispatch and scope. */
export const federatedMemorySearch: ToolImplementation = {
  id: "federated-memory-search",
  version: "1",
  async execute({ query }, execution) {
    const { noSources: _noSources, ...result } = await federatedSearch(query, execution);
    return result;
  },
};
