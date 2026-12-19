import type { ToolDiscoveryService, ToolSearchReply, ToolReadReply } from "@jai/plugin-api/tools";

function throughWire<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** This consumer depends on the plugin API alone, and all requests and results cross a JSON boundary. */
export async function searchEnabled(
  service: ToolDiscoveryService,
  query: string,
): Promise<{ searches: ToolSearchReply[]; reads: ToolReadReply[] }> {
  const discovery = throughWire(await service.discoverTools(throughWire("search" as const)));
  if (discovery.status !== "ok") throw Error("Discovery failed.");
  const searches: ToolSearchReply[] = [];
  const reads: ToolReadReply[] = [];
  for (const tool of discovery.tools) {
    const request = throughWire({ handle: tool.handle, query });
    const reply = throughWire(await service.search(request.handle, { query: request.query }));
    searches.push(reply);
    if (reply.status !== "ok") continue;
    for (const item of reply.hits) {
      if (!item.readRef) continue;
      const ref = throughWire(item.readRef);
      reads.push(throughWire(await service.read(ref.readerHandle, ref.itemRef)));
    }
  }
  return { searches, reads };
}
