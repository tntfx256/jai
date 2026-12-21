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
import { ClaimRegistry } from "../src/claims.ts";
import { chatGPTAccountServices } from "../src/chatgpt-account-services.ts";
import { PluginSupervisor } from "../src/supervisor.ts";
import { nodeLauncher } from "../src/node-launcher.ts";
import { providerMethods } from "../src/provider-wire.ts";
import { providerProxy } from "../src/provider-proxy.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const { build } = createRequire(join(root, "apps/desktop/package.json"))("esbuild");
const admission = { apiVersion: "1.0.0" };
const account = {
  id: "fixture-account",
  subject: "fixture-subject",
  revision: 1,
  email: null,
  label: "Fixture Account",
  connected: false,
  needsConsent: false,
  canSignOut: true,
  signInAvailable: true,
  inUse: true,
};
const identity = createHash("sha256")
  .update(JSON.stringify([account.id, account.subject]))
  .digest("hex");
const firstToken = "synthetic-token-a";
const secondToken = "synthetic-token-b";
const model = {
  slug: "gpt-fixture",
  display_name: "Fixture",
  visibility: "list",
  context_window: 65000,
  supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }],
  default_reasoning_level: "low",
};
const frame = (value) => `data: ${JSON.stringify(value)}\n\n`;
const complete = {
  type: "response.completed",
  response: { usage: { input_tokens: 12, output_tokens: 3 } },
};
const delta = { type: "response.output_text.delta", delta: "done" };
async function bundle(origin) {
  const manifest = await readFile(join(root, "plugins/jai/chatgpt/plugin.json"));
  const config = origin
    ? {
        stdin: {
          contents: `import { definePlugin } from './packages/plugin-api/src/runtime.ts'; import { chatGPTRuntime } from './plugins/jai/chatgpt/src/chatgpt.ts'; export const activate = definePlugin(chatGPTRuntime({ fetch: (url, init) => fetch(${JSON.stringify(origin)} + new URL(url).pathname, init) }));`,
          resolveDir: root,
          loader: "ts",
        },
      }
    : { entryPoints: [join(root, "plugins/jai/chatgpt/src/index.ts")] };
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
  assert.equal((await inspectPlugin(bytes, admission)).manifest.id, "jai/chatgpt");
  return bytes;
}

test("ChatGPT: real staged model package, host-scoped account auth, token refresh, and Core tool rounds", async (t) => {
  await bundle();
  let mode = "expired";
  const posts = [];
  const server = createServer(async (req, res) => {
    try {
      const authorization = req.headers.authorization;
      if (req.url.endsWith("/models")) {
        assert.ok([`Bearer ${firstToken}`, `Bearer ${secondToken}`].includes(authorization));
        res.end(JSON.stringify({ models: [model] }));
        return;
      }
      assert.ok(req.url.endsWith("/responses"));
      if (mode === "expired") {
        mode = "tool";
        assert.equal(authorization, `Bearer ${firstToken}`);
        res.writeHead(401);
        res.end();
        return;
      }
      assert.equal(authorization, `Bearer ${secondToken}`);
      let body = "";
      for await (const chunk of req) body += chunk;
      posts.push(JSON.parse(body));
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (mode === "tool") {
        mode = "normal";
        res.end(
          frame({
            type: "response.output_item.done",
            item: {
              type: "function_call",
              namespace: "jai",
              call_id: "c1",
              name: "example",
              arguments: '{"input":"fixture"}',
            },
          }) + frame(complete),
        );
      } else res.end(frame(delta) + frame(complete));
    } catch {
      res.writeHead(500);
      res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const dir = await mkdtemp(join(tmpdir(), "jai-chatgpt-bridge-"));
  const db = new DatabaseSync(":memory:");
  const staged = await stagePlugin(
    await bundle(`http://127.0.0.1:${server.address().port}`),
    admission,
    dir,
  );
  const binding = {
    id: "jai/chatgpt",
    principal: "verified-chatgpt-lineage",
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
  const policy = {
    provider: "codex",
    billing: "subscription",
    explicitOnly: false,
    sharesResults: true,
    background: "consent",
    quotaScope: "account",
    failoverTier: "frontier",
    managedSession: false,
    userTurnOnly: false,
  };
  const claims = new ClaimRegistry(db, live);
  claims.approve(binding, { declaredProviders: ["codex"], providers: [policy] });
  let connected = false;
  let token = firstToken;
  const refreshes = [];
  const backend = {
    async list(operation) {
      operation.check();
      return [
        { ...account, connected },
        {
          ...account,
          id: "other-account",
          subject: "other-subject",
          connected: true,
          inUse: false,
        },
      ];
    },
    async accessToken(id, expected, rejected, operation) {
      operation.check();
      assert.equal(id, account.id);
      assert.deepEqual(expected, { subject: account.subject, revision: account.revision });
      assert.equal(connected, true);
      if (rejected) {
        assert.equal(rejected, firstToken);
        refreshes.push(rejected);
        token = secondToken;
      }
      return token;
    },
    async useAccount(id, operation) {
      operation.check();
      assert.equal(id, account.id);
    },
    async signIn(id, operation) {
      operation.check();
      assert.equal(id, account.id);
      connected = true;
    },
    async signOut(id, operation) {
      operation.check();
      assert.equal(id, account.id);
      connected = false;
    },
  };
  const services = chatGPTAccountServices({
    backend: (b) => (live(b) ? backend : undefined),
    allowed: live,
  });
  const supervisor = new PluginSupervisor(
    nodeLauncher(join(root, "packages/plugin-host/src/node-bootstrap.ts")),
    { current: live, outbound: () => providerMethods, services: () => services, onStatus() {} },
  );
  t.after(async () => {
    await supervisor.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  await supervisor.activate(binding);
  let background = false;
  let backgroundConsent = false;
  let incomingEmail = false;
  let chosenAccount = account.id;
  const preferred = `codex:${model.slug}`;
  const proxy = providerProxy({
    supervisor,
    binding,
    claims,
    policy,
    label: "ChatGPT",
    accountManagement: true,
    reportsQuota: true,
    singleActiveAccount: true,
    scope: (purpose, _request, accountId) => ({
      chatId: "chat",
      ownerChatId: "chat",
      turnId: "turn",
      accountId: ["routes", "open", "send"].includes(purpose) ? chosenAccount : accountId,
      permissions: new Set(services.keys()),
    }),
    accountFor: () => account.id,
    reviewRoutes: (routes) => {
      for (const route of routes) {
        assert.equal(route.id, `codex:plan:${identity}:${model.slug}`);
        claims.approveRoute(binding, {
          id: route.id,
          provider: "codex",
          model: model.slug,
          accountId: account.id,
          aliases: [],
          free: false,
        });
      }
    },
    intent: () => ({
      selection: "picked",
      preferred,
      background,
      userTurn: !background,
      incomingEmail,
      billingConsent: false,
      backgroundConsent,
      automaticKeyBilling: false,
    }),
  });
  assert.deepEqual(await proxy.status(), [{ id: "codex", status: "signed-out" }]);
  await proxy.signIn(account.id);
  const accounts = await proxy.listAccounts();
  assert.equal(accounts.find((a) => a.id === account.id).connected, true);
  assert.ok(accounts.every((a) => !Object.hasOwn(a, "subject") && !Object.hasOwn(a, "revision")));
  await proxy.useAccount(account.id);
  claims.registerAccount(binding, "codex", { id: account.id, identity });
  const transport = createTransport({ providers: [providerPluginEntry(proxy)] });
  const [route] = await transport.routes({ preferred });
  assert.equal(route.profileId, account.id);
  const executed = [];
  const usage = [];
  const req = {
    route,
    messages: [{ role: "user", content: "test" }],
    onUsage: (u) => usage.push(u),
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
  };
  assert.equal(await transport.run(req), "done");
  assert.deepEqual(refreshes, [firstToken]);
  assert.equal(executed.length, 1);
  assert.equal(usage[0].inputTokens, 12);
  assert.ok(
    posts
      .at(-1)
      .input.some(
        (item) =>
          item.type === "function_call_output" &&
          JSON.stringify(item.output).includes("fixture tool result"),
      ),
  );
  assert.ok(
    posts.every(
      (body) =>
        !JSON.stringify(body).includes(firstToken) && !JSON.stringify(body).includes(secondToken),
    ),
  );
  background = true;
  await assert.rejects(transport.run(req), { code: "PERMISSION_DENIED" });
  backgroundConsent = true;
  incomingEmail = true;
  await assert.rejects(transport.run(req), { code: "PERMISSION_DENIED" });
  background = false;
  incomingEmail = false;
  chosenAccount = "other-account";
  await assert.rejects(transport.run(req), { code: "PERMISSION_DENIED" });
  chosenAccount = account.id;
  await proxy.signOut(account.id);
  claims.disconnectAccount(account.id);
  await assert.rejects(transport.run(req), { code: "PERMISSION_DENIED" });
  assert.deepEqual(await proxy.status(), [{ id: "codex", status: "signed-out" }]);
});

test("ChatGPT token service refuses cross-account, stale subject/revision, revoked and unverified lineage requests", async () => {
  const selected = { ...account, connected: true };
  const binding = { id: "jai/chatgpt", principal: "verified", sha256: "a".repeat(64) };
  let current = true;
  let release;
  let entered;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const backend = {
    list: async (operation) => {
      operation.check();
      return [selected, { ...selected, id: "foreign", inUse: false }];
    },
    accessToken: async (_id, _expected, _rejected, operation) => {
      operation.check();
      await new Promise((resolve) => {
        release = resolve;
        entered();
      });
      operation.check();
      return firstToken;
    },
    useAccount: async () => {},
    signIn: async () => {},
    signOut: async () => {},
  };
  const verified = (b) =>
    current &&
    b.id === binding.id &&
    b.principal === binding.principal &&
    b.sha256 === binding.sha256;
  const service = chatGPTAccountServices({
    backend: (b) => (verified(b) ? backend : undefined),
    allowed: verified,
  }).get("chatgpt.token");
  const authority = {
    chatId: "chat",
    ownerChatId: "chat",
    turnId: "turn",
    accountId: account.id,
    permissions: new Set(["chatgpt.token"]),
  };
  const args = { id: account.id, subject: account.subject, revision: account.revision };
  const invoke = {
    handle: "host",
    signal: new AbortController().signal,
    emit: async () => {},
    check() {
      if (!current) throw new Error("revoked");
    },
  };
  assert.equal(service.allowed(binding, authority, args), true);
  assert.equal(service.allowed(binding, authority, { ...args, id: "foreign" }), false);
  assert.equal(
    service.allowed({ ...binding, principal: "local-replacement" }, authority, args),
    false,
  );
  assert.equal(service.allowed(binding, { ...authority, permissions: new Set() }, args), false);
  await assert.rejects(service.run({ ...args, revision: 2 }, invoke, authority, binding), {
    code: "PERMISSION_DENIED",
  });
  await assert.rejects(
    service.run({ ...args, subject: "foreign-subject" }, invoke, authority, binding),
    { code: "PERMISSION_DENIED" },
  );
  const pending = service.run(args, invoke, authority, binding);
  await started;
  current = false;
  release();
  await assert.rejects(pending, (error) => !String(error).includes(firstToken));
});
