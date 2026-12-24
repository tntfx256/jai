import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LOG_DEFAULTS } from "@jai/plugin-api/logger";
import { buildPlugin, inspectPlugin } from "../../plugin-store/src/archive.ts";
import { loggerMethods, loggerProxy } from "../src/logger-proxy.ts";
import { nodeLauncher } from "../src/node-launcher.ts";
import { settingsService } from "../src/plugin-settings.ts";
import { unservedReason } from "../src/served-claims.ts";
import { PluginSupervisor } from "../src/supervisor.ts";
import { stageVerifiedFixture } from "./signed-fixture.mjs";

const admission = { apiVersion: "1.1.0" };
const bootstrap = fileURLToPath(new URL("../src/node-bootstrap.ts", import.meta.url));
const docs = new URL("../../../docs/public/developers/", import.meta.url);
const block = (page, language, holding) => {
  const found = [...page.matchAll(/```(\w+)\n([\s\S]*?)```/g)].filter(
    ([, name, text]) => name === language && text.includes(holding),
  );
  assert.equal(found.length, 1);
  return found[0][2];
};

test("the Logger in the docs has every method and logs a reply", async (t) => {
  const page = await readFile(new URL("logger-plugin.md", docs), "utf8");
  for (const name of loggerMethods.keys()) assert.match(page, new RegExp(`\\| \`${name}\` +\\|`));

  // The tutorial's manifest, changed as the Logger page says.
  const manifest = JSON.parse(
    block(await readFile(new URL("write-a-plugin.md", docs), "utf8"), "json", '"$schema"'),
  );
  Object.assign(manifest.extensions["io.tntfx.jai"], {
    apiVersion: "^1.1.0",
    kinds: ["logs"],
    choices: [{ kind: "logs", tag: "file@1" }],
    ...JSON.parse(`{${block(page, "json", '"settings"')}}`),
  });
  const files = new Map([
    ["plugin.json", Buffer.from(JSON.stringify(manifest))],
    ["io.tntfx.jai/entry.mjs", Buffer.from(block(page, "js", "logger.open"))],
  ]);
  const bytes = await buildPlugin(files, admission);
  const inspected = await inspectPlugin(bytes, admission);
  assert.equal(unservedReason(inspected.manifest), null);

  const dir = await realpath(await mkdtemp(join(tmpdir(), "jai-logger-docs-")));
  const binding = await stageVerifiedFixture({ bytes, inspected }, admission, dir);
  const supervisor = new PluginSupervisor(nodeLauncher(bootstrap), {
    current: () => true,
    outbound: () => loggerMethods,
    services: () => new Map(),
    base: () => new Map([["settings.get", settingsService(() => ({ team: "Red" }))]]),
    onStatus: () => {},
  });
  t.after(async () => {
    await supervisor.close();
    await rm(dir, { recursive: true, force: true });
  });
  await supervisor.activate(binding);
  const authority = { chatId: "chat-1", ownerChatId: "chat-1", turnId: "turn-1" };
  const logger = loggerProxy({
    supervisor,
    binding,
    hostAuthority: { ...authority, permissions: new Set() },
    authorityFor: (chatId) => ({ ...authority, chatId, permissions: new Set() }),
  });
  const reply = await logger.open(
    { chatId: "chat-1", replyId: "reply-1", title: "Example" },
    { root: "/not-used", caps: LOG_DEFAULTS },
  );
  await Promise.all([reply.write("start", { text: "Hello" }), reply.write("end", {})]);
  assert.equal(reply.paths.length, 1);
  const read = async () =>
    (await readFile(reply.paths[0], "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  assert.deepEqual(
    (await read()).map(({ team, replyId, kind }) => [team, replyId, kind]),
    [
      ["Red", "reply-1", "start"],
      ["Red", "reply-1", "end"],
    ],
  );
  assert.deepEqual(await logger.usage("/not-used"), { bytes: 0, days: 0 });
  assert.deepEqual(await logger.prune("/not-used", LOG_DEFAULTS), { files: 0, bytes: 0 });
  assert.deepEqual(await logger.overCaps("/not-used", LOG_DEFAULTS), {
    files: 0,
    bytes: 0,
    days: 0,
  });
  assert.equal(await logger.writeError(), null);
  // An agent's reply is also told in the chat that started it, under the same ID.
  const open = (chatId) =>
    logger.open(
      { chatId, replyId: "reply-2", title: "" },
      { root: "/not-used", caps: LOG_DEFAULTS },
    );
  const agent = await open("chat-2");
  const starter = await open("chat-1");
  await starter.write("agent_turn", {});
  await starter.close();
  await agent.write("end", {});
  await agent.close();
  assert.deepEqual(
    supervisor.failure(binding.id) ?? [starter, agent].map(({ paths }) => paths.length),
    [1, 1],
  );
  await logger.removeChat("/not-used", "chat-1");
  await reply.write("steer", {});
  await reply.close();
  await assert.rejects(read(), { code: "ENOENT" });
});
