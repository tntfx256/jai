import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { join } from "node:path";

const [dir, ...args] = process.argv.slice(2);
assert.deepEqual(args.slice(0, 2), ["acp", "--sandbox"]);
// An account JAI added: its own --gemini-dir, with the file token store switched on.
const geminiDir = args[2] === "--gemini-dir" ? args[3] : undefined;
assert.equal(args.length, geminiDir ? 4 : 2);
// "ignores-switch": an agy that no longer honours the switch and keeps every sign-in in the Keychain.
const fileStore =
  geminiDir &&
  process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE === "1" &&
  !existsSync(join(dir, "ignores-switch"));
// Without the switch, any folder uses the Keychain sign-in (the fixture folder). "shared-store" makes the file store global.
const stateDir = !fileStore
  ? dir
  : existsSync(join(dir, "shared-store"))
    ? join(dir, "shared")
    : geminiDir;
mkdirSync(stateDir, { recursive: true });
const read = (name, fallback) =>
  existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8").trim() : fallback;
const log = (value) =>
  appendFileSync(
    join(dir, "rpc.jsonl"),
    JSON.stringify({ ...value, gemini: geminiDir ?? null }) + "\n",
  );
writeFileSync(join(dir, "env.json"), JSON.stringify(process.env));
const write = (value) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n");
const reply = (id, result) => write({ id, result });
const models = {
  configOptions: [
    {
      id: "model",
      category: "model",
      currentValue: "gemini-default",
      options: [
        { value: "gemini-default", name: "Gemini Default" },
        {
          name: "More",
          options: [{ value: "gemini/test", name: "Gemini Test" }],
        },
      ],
    },
  ],
};
let turn;
let finishTimer;
const promptReceived = ({ id, params }) => {
  const text = params.prompt.at(-1).text;
  // Per account: "limit" in its folder (or the fixture folder for the Terminal's) makes every prompt hit the plan's quota.
  if (existsSync(join(stateDir, "limit"))) {
    if (text === "tool then limit")
      write({
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "Read", kind: "read" },
        },
      });
    write({ id, error: { code: -32603, message: "RESOURCE_EXHAUSTED: quota exceeded" } });
    return;
  }
  if (existsSync(join(stateDir, "suspended-account"))) {
    write({
      method: "session/update",
      params: {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: "⚠ This service has been disabled in this account for violation of Terms of Service. Submit Appeal: https://antigravity.google.com/appeal\n",
          },
        },
      },
    });
    reply(id, { stopReason: "end_turn" });
    return;
  }
  if (text === "crash") process.exit(1);
  const update = (sessionId, value) =>
    write({
      method: "session/update",
      params: {
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: value } },
      },
    });
  if (["permission", "cancel", "incomplete", "missing edit target", "edit"].includes(text)) {
    turn = { id, sessionId: params.sessionId };
    const toolCallId = "tool-1";
    if (text === "edit") {
      write({
        method: "session/update",
        params: {
          sessionId: turn.sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId,
            title: "Edit example",
            kind: "edit",
            content: [{ type: "diff", path: "example.txt", oldText: "old", newText: "new" }],
          },
        },
      });
    }
    write({
      id: "permission",
      method: "session/request_permission",
      params: {
        sessionId: turn.sessionId,
        toolCall:
          text === "edit"
            ? { toolCallId }
            : text === "missing edit target"
              ? { title: "Edit", kind: "edit", rawInput: { content: "replacement" } }
              : {
                  title: "Print hello",
                  kind: "execute",
                  ...(text === "incomplete" ? {} : { rawInput: { command: "printf hello" } }),
                },
        options: [
          { kind: "allow_once", optionId: "allow" },
          { kind: "allow_always", optionId: "always" },
          { kind: "reject_once", optionId: "reject" },
        ],
      },
    });
    return;
  }
  if (text === "disabled since") {
    update(params.sessionId, "This service has been disabled since 2020, ");
    update(params.sessionId, "so use the new API instead.");
    reply(id, { stopReason: "end_turn" });
    return;
  }
  if (text === "almost notice") {
    update(params.sessionId, "\n⚠ This service has ");
    update(params.sessionId, "been disabled for maintenance until noon.");
    reply(id, { stopReason: "end_turn" });
    return;
  }
  if (text === "suspended") {
    update(
      params.sessionId,
      "\n⚠ This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.\n\n",
    );
    update(params.sessionId, "Submit Appeal: https://antigravity.google.com/appeal\n");
    reply(id, { stopReason: "end_turn" });
    return;
  }
  update("wrong-session", "wrong");
  update(params.sessionId, "ACP ");
  update(params.sessionId, "answer");
  reply(id, { stopReason: "end_turn" });
};

for await (const line of createInterface({ input: process.stdin })) {
  const rpc = JSON.parse(line);
  const { method, params, id } = rpc;
  log(rpc);
  switch (method) {
    case "initialize":
      assert.deepEqual(params.clientCapabilities, {});
      assert.equal(params.clientInfo.name, "jai");
      reply(id, {
        protocolVersion: 1,
        authMethods: [{ id: "oauth-personal" }],
        agentCapabilities: {
          sessionCapabilities: { resume: {} },
          promptCapabilities: { image: true, embeddedContext: true },
        },
      });
      break;
    case "authenticate":
      assert.deepEqual(params, { methodId: "oauth-personal" });
      if (existsSync(join(dir, "login-fails"))) {
        write({ id, error: { code: -32603, message: "Login failed" } });
        break;
      }
      writeFileSync(join(stateDir, "connected"), "");
      if (existsSync(join(dir, "login-touches-keychain")))
        writeFileSync(join(dir, "keychain-stamp"), randomUUID());
      reply(id, {});
      break;
    case "session/new":
      assert.deepEqual(params.mcpServers, []);
      assert.equal(realpathSync(params.cwd), realpathSync(process.cwd()));
      if (existsSync(join(stateDir, "connected")))
        reply(id, {
          sessionId: randomUUID(),
          ...models,
          _meta: { antigravity: { tier: { name: read("tier", "Google AI Pro") } } },
        });
      else write({ id, error: { code: -32000, message: "Authentication required" } });
      break;
    case "session/resume":
      if (params.sessionId === "missing") {
        write({ id, error: { code: -32002, message: "Unknown session" } });
        break;
      }
      reply(id, models);
      break;
    case "session/set_config_option":
      assert.equal(params.configId, "model");
      assert.equal(params.value, "gemini/test");
      reply(id, models);
      break;
    case "session/prompt":
      promptReceived(rpc);
      break;
    case "session/cancel":
      clearTimeout(finishTimer);
      finishTimer = setTimeout(() => {
        reply(turn.id, { stopReason: "cancelled" });
        turn = undefined;
      }, 100);
      break;
    default:
      if (id === "permission" && turn && rpc.result.outcome.outcome === "selected") {
        write({
          method: "session/update",
          params: {
            sessionId: turn.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: rpc.result.outcome.optionId },
            },
          },
        });
        reply(turn.id, { stopReason: "end_turn" });
        turn = undefined;
      }
  }
}
