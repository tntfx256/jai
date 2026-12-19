#!/usr/bin/env node
// Stands in for Claude Code with JAI's tools as its own: it asks JAI's server for them, as the real client does, and writes the same events.
import { appendFileSync, readFileSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const config = JSON.parse(readFileSync(new URL("config.json", import.meta.url), "utf8"));
const logFile = fileURLToPath(new URL("log.jsonl", import.meta.url));
const log = (event) => appendFileSync(logFile, JSON.stringify(event) + "\n");
const write = (event) => console.log(JSON.stringify(event));
const stream = (event) => write({ type: "stream_event", event });
const args = process.argv.slice(2);
if (args.includes("auth")) {
  console.log(JSON.stringify(config.auth));
  process.exit(0);
}
const after = (flag) => args[args.indexOf(flag) + 1];
const file = after("--mcp-config");
const server = JSON.parse(readFileSync(file, "utf8")).mcpServers.jai;
let id = 0;
const ask = async (method, params) =>
  (
    await (
      await fetch(server.url, {
        method: "POST",
        headers: server.headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
      })
    ).json()
  ).result;
await ask("initialize", { protocolVersion: "2025-06-18" });
const { tools } = await ask("tools/list");
log({
  type: "start",
  args,
  mode: (statSync(file).mode & 0o777).toString(8),
  server,
  tools,
  system: readFileSync(after("--system-prompt-file"), "utf8"),
});
process.on("SIGTERM", () => {
  log({ type: "stopped" });
  process.exit(143);
});

// What the user says: each message is taken in when the model is next asked, as the real client does.
const queue = [];
let wake = () => {};
let ended = false;
void (async () => {
  for await (const line of createInterface({ input: process.stdin })) {
    queue.push(JSON.parse(line));
    wake();
  }
  ended = true;
  wake();
})();
const take = () => {
  for (const message of queue.splice(0)) {
    log({ type: "said", content: message.message.content });
    write({ ...message, isReplay: true });
  }
};
const replies = [...config.replies];
let first = true;
for (;;) {
  while (!queue.length && !ended) await new Promise((resolve) => (wake = resolve));
  if (!queue.length) break;
  const opening = queue[0].message.content;
  if (first)
    write({
      type: "system",
      subtype: "init",
      tools: config.tools ?? tools.map(({ name }) => `mcp__jai__${name}`),
      mcp_servers: [{ name: "jai", status: "connected" }, ...(config.servers ?? [])],
      apiKeySource: "none",
    });
  first = false;
  take();
  // refuseMark: the API refuses JAI's hour-long cache mark, before the model writes anything.
  if (config.refuseMark && opening.some((block) => block.cache_control?.ttl === "1h")) {
    write({
      type: "result",
      subtype: "success",
      is_error: true,
      result:
        "API Error: 400 messages.1.content.0.cache_control.ttl: a ttl='1h' cache_control block must not come after a ttl='5m' cache_control block.",
    });
    continue;
  }
  let said = "";
  for (;;) {
    const reply = replies.shift() ?? { text: "Answer" };
    // unstreamed: the stream failed, and the client asked again without one, so the message comes whole.
    const calls = (reply.calls ?? []).map((call, n) => ({ ...call, id: `toolu_${id}_${n}` }));
    if (reply.unstreamed)
      for (const call of calls)
        write({
          type: "assistant",
          message: {
            content: [{ type: "tool_use", id: call.id, name: call.name, input: call.arguments }],
          },
        });
    else {
      stream({
        type: "message_start",
        message: { usage: { input_tokens: 9, cache_read_input_tokens: 2 } },
      });
      let index = 0;
      for (const text of [reply.text ?? []].flat()) {
        stream({ type: "content_block_start", index, content_block: { type: "text" } });
        for (const piece of text.match(/[\s\S]{1,5}/g))
          stream({
            type: "content_block_delta",
            index,
            delta: { type: "text_delta", text: piece },
          });
        stream({ type: "content_block_stop", index: index++ });
        said = text;
      }
      for (const call of calls) {
        stream({
          type: "content_block_start",
          index,
          content_block: { type: "tool_use", id: call.id, name: call.name },
        });
        const json = call.json ?? JSON.stringify(call.arguments ?? {});
        for (const piece of json.match(/[\s\S]{1,7}/g) ?? [])
          stream({
            type: "content_block_delta",
            index,
            delta: { type: "input_json_delta", partial_json: piece },
          });
        // It announces a call it has whole. Of one that was cut off it says nothing (2.1.332).
        if (!call.cut)
          write({
            type: "assistant",
            message: {
              content: [
                { type: "tool_use", id: call.id, name: call.name, input: call.arguments ?? {} },
              ],
            },
          });
        stream({ type: "content_block_stop", index: index++ });
      }
      stream({
        type: "message_delta",
        delta: { stop_reason: reply.stop ?? (calls.length ? "tool_use" : "end_turn") },
        usage: { output_tokens: 3 },
      });
      stream({ type: "message_stop" });
    }
    if (reply.crash) {
      process.stderr.write("fatal: crashed\n");
      process.exit(3);
    }
    if (!calls.length) break;
    await Promise.all(
      calls.map(async (call) => {
        // It refuses a tool it does not know, or arguments it cannot read, by itself.
        const known = call.name.startsWith("mcp__jai__") && call.json === undefined;
        const result = known
          ? await ask("tools/call", {
              name: call.name.slice(10),
              arguments: call.arguments ?? {},
              ...(config.oldClient ? {} : { _meta: { "claudecode/toolUseId": call.id } }),
            })
          : {
              content: [{ type: "text", text: `No such tool available: ${call.name}` }],
              isError: true,
            };
        log({ type: "result", name: call.name, ...result });
      }),
    );
    // late: a message said during this round reaches the client only when the turn is over.
    if (!reply.late) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      take();
    }
  }
  write({
    type: "result",
    subtype: "success",
    is_error: false,
    result: said,
    usage: { input_tokens: 9, output_tokens: 1 },
  });
}
