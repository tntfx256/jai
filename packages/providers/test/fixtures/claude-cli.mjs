#!/usr/bin/env node
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const config = JSON.parse(readFileSync(new URL("config.json", import.meta.url), "utf8"));
const log = (event) =>
  appendFileSync(
    fileURLToPath(new URL("log.jsonl", import.meta.url)),
    JSON.stringify(event) + "\n",
  );
const write = (event) => console.log(JSON.stringify(event));
const stream = (event) => write({ type: "stream_event", event });
const args = process.argv.slice(2);

// Like the real client, a CLAUDE_CONFIG_DIR has its own sign-in; without one, the Terminal's (config.auth) is used.
const configDir = process.env.CLAUDE_CONFIG_DIR;
const folderAuth = configDir && join(configDir, "fixture-auth.json");
if (args.includes("auth")) {
  const action = args[args.indexOf("auth") + 1];
  log({ type: "auth", action, args, configDir: configDir ?? null });
  if (action === "login") {
    if (config.loginFails) process.exitCode = 1;
    else if (folderAuth) writeFileSync(folderAuth, JSON.stringify(config.loginAs ?? config.auth));
    // holdLogin: the sign-in stays open until the test writes `release` (30 s at most, so a test that fails cannot leave it).
    const release = new URL("release", import.meta.url);
    for (const end = Date.now() + 30_000; config.holdLogin && !existsSync(release);) {
      if (Date.now() > end) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  } else if (action === "logout") {
    if (folderAuth) rmSync(folderAuth, { force: true });
  } else if (config.statusBroken) {
    console.log("not json");
    process.exitCode = 1;
  } else {
    // As the real client does, it ignores its own sign-in when a host claims to manage the provider.
    const auth = process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST
      ? { loggedIn: false }
      : folderAuth
        ? existsSync(folderAuth)
          ? JSON.parse(readFileSync(folderAuth, "utf8"))
          : { loggedIn: false, authMethod: "none" }
        : config.auth;
    console.log(JSON.stringify(auth));
    process.exitCode = auth.loggedIn ? 0 : 1;
  }
} else {
  const system = readFileSync(args[args.indexOf("--system-prompt-file") + 1], "utf8");
  const structured = args.includes("--json-schema");
  let count = 0;
  // One user message per line, each answered by one result, until the input ends.
  for await (const line of createInterface({ input: process.stdin })) {
    const prompt = JSON.parse(line);
    count++;
    log({
      type: "print",
      pid: process.pid,
      args,
      cwd: process.cwd(),
      system,
      prompt,
      keyInherited: Boolean(process.env.ANTHROPIC_API_KEY),
      configDir: configDir ?? null,
    });
    // Replies are taken in the order messages arrived, over every process of the test.
    const nth = readFileSync(new URL("log.jsonl", import.meta.url), "utf8")
      .split("\n")
      .filter((entry) => entry.includes('"type":"print"')).length;
    if (config.die === count) process.exit(1);
    write({
      type: "system",
      subtype: "init",
      tools: config.tools ?? (structured ? ["StructuredOutput"] : []),
      mcp_servers: [],
      apiKeySource: config.apiKeySource ?? "none",
    });
    // cacheTtl: the lifetime the client gives its own cache marks, by message over the test ("none" refuses any mark of JAI's).
    // Like the API, a mark of JAI's with another lifetime is refused before the model writes anything. "count" refuses any mark
    // of JAI's as one too many; "always" refuses every message, as if the client's own marks were wrong.
    const states = [config.cacheTtl ?? "any"].flat();
    const cacheState = states[Math.min(nth, states.length) - 1];
    const marks = (prompt.message?.content ?? [])
      .filter((block) => block.cache_control)
      .map((block) => block.cache_control.ttl ?? "5m");
    const refusal =
      cacheState === "always" || (cacheState !== "any" && marks.some((ttl) => ttl !== cacheState))
        ? cacheState === "count"
          ? "API Error: 400 A maximum of 4 blocks with cache_control may be provided. Found 5."
          : "API Error: 400 messages.1.content.0.cache_control.ttl: a ttl='1h' cache_control block must not come after a ttl='5m' cache_control block."
        : undefined;
    if (refusal) {
      write({ type: "result", subtype: "success", is_error: true, result: refusal });
      continue;
    }
    // quotaFirst: only the first message of the whole test hits the limit, on whichever account it went to, before any text.
    const limited = config.quotaFirst && nth === 1;
    const reply = structured ? (config.replies?.[nth - 1] ?? { text: "Answer" }) : undefined;
    stream({
      type: "message_start",
      message: { usage: { input_tokens: 9, cache_read_input_tokens: 2 } },
    });
    if (limited) {
      // Nothing is written before the limit is reported.
    } else if (structured && reply.plain) {
      // A final answer written as plain text. Like the real client, it then asks the model again for a StructuredOutput call.
      // An array is several text blocks, with a thinking block between each two.
      let index = 0;
      for (const [n, text] of [reply.plain].flat().entries()) {
        if (n) {
          stream({ type: "content_block_start", index, content_block: { type: "thinking" } });
          stream({
            type: "content_block_delta",
            index,
            delta: { type: "thinking_delta", thinking: "Hmm." },
          });
          stream({ type: "content_block_stop", index: index++ });
        }
        stream({ type: "content_block_start", index, content_block: { type: "text" } });
        stream({ type: "content_block_delta", index, delta: { type: "text_delta", text } });
        stream({ type: "content_block_stop", index: index++ });
      }
      stream({
        type: "message_delta",
        delta: { stop_reason: "end_turn" },
        usage: { output_tokens: 3 },
      });
      // Record the pending retry and install the stop handler before the parent
      // can act on message_stop.
      process.on("SIGTERM", () => {
        log({ type: "stopped" });
        process.exit(143);
      });
      log({ type: "enforce" });
      stream({ type: "message_stop" });
      stream({ type: "message_start", message: { usage: { input_tokens: 9 } } });
      await new Promise((resolve) => setTimeout(resolve, 3000));
      stream({ type: "content_block_start", content_block: { name: "StructuredOutput" } });
      stream({
        type: "content_block_delta",
        delta: { type: "input_json_delta", partial_json: JSON.stringify({ text: "Again" }) },
      });
    } else if (structured) {
      // Text the model writes before its call, in the same message, is not the reply.
      if (reply.narrate) {
        stream({ type: "content_block_start", index: 0, content_block: { type: "text" } });
        stream({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: reply.narrate },
        });
        stream({ type: "content_block_stop", index: 0 });
      }
      // A first attempt that did not fit the schema: its text is cut off, and a second request follows.
      if (config.retried) {
        stream({ type: "content_block_start", content_block: { name: "StructuredOutput" } });
        stream({
          type: "content_block_delta",
          delta: {
            type: "input_json_delta",
            partial_json: JSON.stringify({ text: config.retried }),
          },
        });
        stream({ type: "message_start", message: { usage: { input_tokens: 9 } } });
      }
      stream({
        type: "content_block_start",
        content_block: { type: "tool_use", name: "StructuredOutput" },
      });
      const { narrate, ...output } = reply;
      for (const piece of JSON.stringify(output).match(/[\s\S]{1,7}/g))
        stream({
          type: "content_block_delta",
          delta: { type: "input_json_delta", partial_json: piece },
        });
      if (narrate) {
        // end_turn, so only the call itself keeps the text from being taken for the reply.
        stream({ type: "message_delta", delta: { stop_reason: "end_turn" } });
        stream({ type: "message_stop" });
      }
    } else stream({ type: "content_block_delta", delta: { type: "text_delta", text: "Answer" } });
    stream({ type: "message_delta", usage: { output_tokens: 1 } });
    // helper: a process the client starts that keeps its error output open for this many seconds after the client leaves.
    if (config.helper)
      spawn("/bin/sleep", [String(config.helper)], {
        stdio: ["ignore", "ignore", "inherit"],
        detached: true,
      }).unref();
    if (config.wait) {
      process.on("SIGTERM", () => {
        log({ type: "stopped" });
        process.exit(143);
      });
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
    const quota = config.quota ?? (limited ? config.quotaFirst : undefined);
    const failure = config.failure ?? (limited ? "Request failed" : undefined);
    if (quota) write({ type: "rate_limit_event", rate_limit_info: quota });
    if (failure) {
      if (config.stderr) process.stderr.write(config.stderr);
      write({
        type: "result",
        subtype: config.failureSubtype ?? "error_during_execution",
        is_error: true,
        errors: [failure],
      });
      process.exitCode = 1;
      break;
    }
    write({
      type: "result",
      subtype: "success",
      is_error: false,
      result: structured ? "" : "Answer",
      structured_output: reply,
      usage: { input_tokens: 9, output_tokens: 1, cache_read_input_tokens: 2 },
    });
    // crashAfter: the client writes to its error output and leaves after answering this message, while JAI runs its tools.
    if (config.crashAfter === count) {
      process.stderr.write(config.crashStderr ?? "fatal: crashed\n");
      process.exit(3);
    }
  }
}
