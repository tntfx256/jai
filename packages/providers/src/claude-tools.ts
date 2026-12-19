// JAI's tools as Claude Code's own: a local MCP server that serves one reply. Claude Code runs the model's loop and asks this server for
// each call; JAI's tool loop (rounds.ts) runs the tools, with its own rules and limits, and hands the results here. Claude Code waits
// meanwhile, so a round ends for both at the same moment.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { ToolDefinition } from "@jai/plugin-api/contracts";

const SERVER = "jai";
/** What Claude Code puts before a tool's name. */
export const TOOL_PREFIX = `mcp__${SERVER}__`;
/** Above JAI's own cut of a result, so Claude Code never replaces one with a file of its own. */
const MAX_RESULT_CHARS = 500_000;
/** Longer than any call: JAI bounds its tools itself. */
const CALL_TIMEOUT_MS = 24 * 3_600_000;
const MAX_REQUEST_BYTES = 8 * 1024 * 1024;

export type ResultBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };
export interface ServedResult {
  content: ResultBlock[];
  isError?: boolean;
}

interface Waiting {
  result: Promise<ServedResult>;
  settle: (result: ServedResult) => void;
}

/** Serves `definitions` until `close`. `config` is the file that tells Claude Code where; only this user can read it, since it holds the secret. */
export async function serveTools(definitions: readonly ToolDefinition[], config: string) {
  const secret = `Bearer ${randomBytes(32).toString("base64url")}`;
  const allowed = (given: string | undefined) => {
    const [a, b] = [Buffer.from(given ?? ""), Buffer.from(secret)];
    return a.length === b.length && timingSafeEqual(a, b);
  };
  const tools = definitions.map(({ name, description, inputSchema }) => ({
    name,
    description,
    inputSchema,
    // Read-only in Claude Code's sense: it may ask for all calls of a message at once. Which of them run side by side is JAI's to say.
    annotations: { readOnlyHint: true },
    _meta: { "anthropic/maxResultSizeChars": MAX_RESULT_CHARS },
  }));
  // Each call by the ID the model gave it. Claude Code may ask before JAI has the result, or after.
  const waiting = new Map<string, Waiting>();
  const callOf = (id: string) => {
    let entry = waiting.get(id);
    if (!entry) {
      let settle!: Waiting["settle"];
      const result = new Promise<ServedResult>((resolve) => (settle = resolve));
      waiting.set(id, (entry = { result, settle }));
    }
    return entry;
  };
  const answer = async (method: unknown, params: any): Promise<object> => {
    if (method === "initialize")
      return {
        protocolVersion: params?.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: SERVER, version: "1" },
      };
    if (method === "tools/list") return { tools };
    if (method === "tools/call") {
      const id = params?._meta?.["claudecode/toolUseId"];
      // Without it a result could reach the wrong call.
      if (typeof id !== "string")
        return {
          content: [
            { type: "text", text: "Update Claude Code: it did not say which call this is." },
          ],
          isError: true,
        };
      return callOf(id).result;
    }
    return {};
  };
  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    if (!allowed(request.headers.authorization)) return void response.writeHead(401).end();
    if (request.method !== "POST") return void response.writeHead(405).end();
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      if ((size += chunk.length) > MAX_REQUEST_BYTES) return void response.writeHead(413).end();
      chunks.push(chunk);
    }
    let message: { id?: unknown; method?: unknown; params?: unknown };
    try {
      message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      return void response.writeHead(400).end();
    }
    if (message?.id === undefined) return void response.writeHead(202).end();
    const result = await answer(message.method, message.params);
    if (response.destroyed) return;
    response
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  };
  const server = createServer((request, response) => {
    handle(request, response).catch(() => response.destroy());
  });
  // A call may take as long as its tool does.
  server.requestTimeout = 0;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  const close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  try {
    await writeFile(
      config,
      JSON.stringify({
        mcpServers: {
          [SERVER]: {
            type: "http",
            url: `http://127.0.0.1:${port}/mcp`,
            headers: { Authorization: secret },
            timeout: CALL_TIMEOUT_MS,
          },
        },
      }),
      { mode: 0o600, flag: "wx" },
    );
  } catch (error) {
    await close();
    throw error;
  }
  return {
    /** Gives Claude Code the result of a call, by the ID the model gave the call. */
    give: (id: string, result: ServedResult) => callOf(id).settle(result),
    close,
  };
}
export type ToolServer = Awaited<ReturnType<typeof serveTools>>;
