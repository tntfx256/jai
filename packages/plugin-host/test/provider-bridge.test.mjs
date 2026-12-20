import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { buildPlugin, stagePlugin, inspectPlugin } from "../../plugin-store/src/archive.ts";
import { createTransport, providerPluginEntry } from "../../engine/src/provider-transport.ts";
import { ClaimRegistry, pickOnlyPolicy } from "../src/claims.ts";
import { PluginStorage } from "../src/storage.ts";
import { PluginSupervisor } from "../src/supervisor.ts";
import { nodeLauncher } from "../src/node-launcher.ts";
import { providerMethods } from "../src/provider-wire.ts";
import { providerProxy } from "../src/provider-proxy.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const require = createRequire(join(root, "apps/desktop/package.json"));
const { build } = require("esbuild");
const key = "synthetic-key-never-real";
const identity = createHash("sha256").update(key).digest("hex");
const admission = { apiVersion: "1.0.0" };
const model = {
  id: "example/model",
  name: "Fixture Model",
  context_length: 65536,
  architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
  supported_parameters: ["tools"],
  pricing: { prompt: "0.00001", completion: "0.00002" },
};
async function bundle(provider, origin) {
  const manifest = await readFile(join(root, `plugins/jai/${provider}/plugin.json`));
  const config = origin
    ? {
        stdin: {
          contents: `import { definePlugin } from './packages/plugin-api/src/runtime.ts'; import { keyedRuntime } from './plugins/jai/openrouter/src/keyed.ts'; export const activate = definePlugin(keyedRuntime(${JSON.stringify(provider)}, { fetch: (url, init) => fetch(${JSON.stringify(origin)} + new URL(url).pathname, init) }));`,
          resolveDir: root,
          loader: "ts",
        },
      }
    : { entryPoints: [join(root, `plugins/jai/${provider}/src/index.ts`)] };
  const { outputFiles } = await build({
    ...config,
    platform: "node",
    format: "esm",
    bundle: true,
    write: false,
    logLevel: "silent",
  });
  const bytes = await buildPlugin(
    new Map([
      ["plugin.json", manifest],
      ["io.tntfx.jai/entry.mjs", outputFiles[0].contents],
    ]),
    admission,
  );
  const inspected = await inspectPlugin(bytes, admission);
  assert.equal(inspected.manifest.id, `jai/${provider}`);
  return bytes;
}
const frame = (v) => `data: ${typeof v === "string" ? v : JSON.stringify(v)}\n\n`;
const delta = (content, finish_reason = null) => ({
  choices: [{ delta: content ? { content } : {}, finish_reason }],
});

for (const provider of ["openrouter", "orcarouter"])
  test(`${provider}: actual packaged adapter, local fake HTTP, protected key and Core rounds`, async (t) => {
    await bundle(provider); // Check the actual production source package without any fixture override.
    const requests = [];
    let mode = "normal";
    let reached;
    const server = createServer(async (req, res) => {
      try {
        assert.equal(req.headers.authorization, `Bearer ${key}`);
        if (req.url.endsWith("/key")) {
          res.end(JSON.stringify({ data: { is_management_key: false } }));
          return;
        }
        if (req.url.endsWith("/models") || req.url.endsWith("/models/user")) {
          res.end(JSON.stringify({ data: [model] }));
          return;
        }
        assert.ok(req.url.endsWith("/chat/completions"));
        let body = "";
        for await (const chunk of req) body += chunk;
        requests.push(JSON.parse(body));
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        if (mode === "abort") {
          reached?.();
          return;
        }
        if (mode === "tool") {
          mode = "normal";
          res.end(
            frame({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call-example",
                        function: { name: "example", arguments: '{"input":"fixture"}' },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            }) +
              frame(delta("", "tool_calls")) +
              frame("[DONE]"),
          );
        } else if (mode === "cap") {
          mode = "normal";
          res.end(
            frame(delta("partial")) +
              frame(delta("", "length")) +
              frame({ usage: { prompt_tokens: 22, completion_tokens: 3 }, choices: [] }) +
              frame("[DONE]"),
          );
        } else
          res.end(
            frame(delta("finished")) +
              frame(delta("", "stop")) +
              frame({ usage: { prompt_tokens: 24, completion_tokens: 2 }, choices: [] }) +
              frame("[DONE]"),
          );
      } catch {
        res.writeHead(500);
        res.end();
      }
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const dir = await mkdtemp(join(tmpdir(), `jai-${provider}-bridge-`));
    const db = new DatabaseSync(":memory:");
    const staged = await stagePlugin(
      await bundle(provider, `http://127.0.0.1:${server.address().port}`),
      admission,
      dir,
    );
    const binding = {
      id: `jai/${provider}`,
      principal: `lineage-${provider}`,
      sha256: staged.sha256,
      version: "1.0.0",
      entry: join(staged.directory, "io.tntfx.jai/entry.mjs"),
      cwd: dir,
      environment: { HOME: dir, TMPDIR: dir },
    };
    let current = true;
    const live = (candidate) =>
      current &&
      candidate.id === binding.id &&
      candidate.principal === binding.principal &&
      candidate.sha256 === binding.sha256;
    const policy = pickOnlyPolicy(provider, "api-key");
    const claims = new ClaimRegistry(db, live);
    claims.approve(binding, { declaredProviders: [provider], providers: [policy] });
    const values = new Map();
    const storage = new PluginStorage(
      db,
      { allowed: live, ownsChat: (chat, owner) => chat === owner },
      {
        async get(key, check) {
          check();
          return values.get(key) ?? null;
        },
        async set(key, secret, check) {
          check();
          values.set(key, secret);
        },
        async delete(key, check) {
          check();
          values.delete(key);
        },
      },
    );
    const supervisor = new PluginSupervisor(
      nodeLauncher(join(root, "packages/plugin-host/src/node-bootstrap.ts")),
      {
        current: live,
        outbound: () => providerMethods,
        services: () => storage.services(),
        onStatus() {},
      },
    );
    t.after(async () => {
      await supervisor.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      db.close();
      await rm(dir, { recursive: true, force: true });
    });
    await supervisor.activate(binding);
    claims.registerAccount(binding, provider, { id: `${provider}-key`, identity });
    let billingConsent = true;
    const preferred = `${provider}:${model.id}`;
    const proxy = providerProxy({
      supervisor,
      binding,
      claims,
      policy,
      label: provider,
      scope: () => ({
        chatId: "chat",
        ownerChatId: "chat",
        turnId: "turn",
        permissions: new Set(["secrets.get", "secrets.set", "secrets.delete"]),
      }),
      accountFor: () => `${provider}-key`,
      reviewRoutes: (routes) => {
        for (const route of routes) {
          assert.equal(route.id, `${provider}:default:${identity}:${model.id}`);
          claims.approveRoute(binding, {
            id: route.id,
            provider,
            model: model.id,
            accountId: `${provider}-key`,
            aliases: [],
            free: false,
          });
        }
      },
      intent: () => ({
        selection: "picked",
        preferred,
        background: false,
        userTurn: true,
        incomingEmail: false,
        billingConsent,
        backgroundConsent: false,
        automaticKeyBilling: false,
      }),
    });
    assert.deepEqual(await proxy.status(), [{ id: provider, status: "signed-out" }]);
    await proxy.saveKey(key);
    assert.deepEqual(await proxy.status(), [{ id: provider, status: "connected" }]);
    const transport = createTransport({ providers: [providerPluginEntry(proxy)] });
    const routes = await transport.routes({ preferred, includeKeys: true });
    assert.equal(routes.length, 1);
    const route = routes[0];
    assert.equal(route.model, model.id);
    assert.equal(route.billing, "key");
    assert.equal(route.chatPickOnly, true);
    assert.equal(route.supportsImages, true);
    const usage = [];
    const rounds = [];
    const text = [];
    const req = {
      route,
      messages: [{ role: "user", content: "test" }],
      onDelta: (s) => text.push(s),
      onUsage: (u) => usage.push(u),
      onRound: (r) => rounds.push(r),
    };
    const answer = await transport.run(req);
    assert.equal(answer, "finished");
    assert.equal(text.join(""), "finished");
    assert.equal(usage[0].inputTokens, 24);
    assert.equal(rounds[0].usage.outputTokens, 2);
    billingConsent = false;
    await assert.rejects(transport.run(req), { code: "PERMISSION_DENIED" });
    assert.equal(requests.length, 1);
    billingConsent = true;
    mode = "tool";
    const executed = [];
    const toolAnswer = await transport.run({
      ...req,
      tools: {
        definitions: [
          {
            name: "example",
            description: "fixture",
            inputSchema: { type: "object", properties: { input: { type: "string" } } },
          },
        ],
        call: async (call) => {
          executed.push(call);
          return { content: "fixture tool result", isError: false };
        },
      },
    });
    assert.equal(toolAnswer, "finished");
    assert.equal(executed.length, 1);
    assert.equal(executed[0].name, "example");
    assert.deepEqual(executed[0].arguments, { input: "fixture" });
    assert.ok(
      requests
        .at(-1)
        .messages.some((m) => m.role === "tool" && m.content === "fixture tool result"),
    );
    mode = "cap";
    const cap = await transport.run({
      ...req,
      tools: {
        definitions: [{ name: "example", description: "fixture", inputSchema: { type: "object" } }],
        call: async () => ({ content: "ok" }),
      },
    });
    assert.equal(typeof cap === "string" ? cap : cap.content, "partialfinished");
    assert.ok(
      requests.at(-1).messages.some((m) => m.role === "assistant" && m.content === "partial"),
    );
    mode = "abort";
    const controller = new AbortController();
    const entered = new Promise((resolve) => (reached = resolve));
    const interrupted = transport.run({ ...req, signal: controller.signal });
    await entered;
    controller.abort();
    await assert.rejects(interrupted);
    mode = "normal";
    assert.equal(await transport.run(req), "finished");
    await proxy.removeKey();
    assert.deepEqual(await proxy.status(), [{ id: provider, status: "signed-out" }]);
    current = false;
    await assert.rejects(proxy.routes());
    assert.equal(values.size, 0);
  });
