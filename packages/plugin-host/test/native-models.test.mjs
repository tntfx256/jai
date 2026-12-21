import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { ChatEngine } from "@jai/engine";
import { TestContextSlot } from "../../engine/test/fixtures/test-context.mjs";
import { InstalledProviders } from "../src/installed-providers.ts";
import { PluginStorage } from "../src/storage.ts";
import { OperationPermissions } from "../src/operation-permissions.ts";
import { stageVerifiedFixture } from "./signed-fixture.mjs";
import test from "node:test";
import { buildNativeModel } from "../../../plugins/jai/build-native-models.mjs";
import { createTransport, providerPluginEntry } from "../../providers/src/index.ts";
import { ClaimRegistry, pickOnlyPolicy } from "../src/claims.ts";
import { PluginSupervisor } from "../src/supervisor.ts";
import { nodeLauncher } from "../src/node-launcher.ts";
import { providerMethods } from "../src/provider-wire.ts";
import { providerProxy } from "../src/provider-proxy.ts";
import { NativeModelServices } from "../src/native-model-services.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const admission = { apiVersion: "1.0.0" };
const cliFixture = String.raw`
import assert from "node:assert/strict";
import { readFileSync, appendFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
const key = !!(process.env.ANTHROPIC_API_KEY || process.env.GEMINI_API_KEY);
assert.equal(key, mode === "api-key");
assert.equal(process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, undefined);
assert.equal(process.env.OPENAI_API_KEY, undefined);
if (key) assert.notEqual(process.env.HOME, home);
else assert.equal(process.env.HOME, home);
if (name === "antigravity" && key)
  assert.equal(JSON.parse(readFileSync(join(process.env.HOME, ".gemini/antigravity-cli/settings.json"), "utf8")).modelProvider, "gemini");
appendFileSync(log, JSON.stringify({ args, key }) + "\n");
const send = (value) => console.log(JSON.stringify(value));
if (name === "claude" && args.includes("auth")) {
  send({ loggedIn: true, apiProvider: "firstParty", authMethod: key ? "api_key" : "claude.ai", subscriptionType: "pro" });
  process.exit(0);
}
if (name === "antigravity" && args[0] === "login") {
  assert.deepEqual(args, ["login", "--status"]);
  process.exit(0);
}
const input = createInterface({ input: process.stdin });
if (name === "claude") {
  assert.equal(args[args.indexOf("--tools") + 1], "");
  assert.equal(args[args.indexOf("--disallowedTools") + 1], "mcp__*");
  assert.ok(args.includes("--safe-mode"));
  assert.ok(args.includes("--no-session-persistence"));
  let turns = 0;
  for await (const line of input) {
    const user = JSON.parse(line);
    assert.equal(user.type, "user");
    appendFileSync(log,"model prompt\n");
    const structured = args.includes("--json-schema");
    if (++turns === 1) send({ type: "system", subtype: "init", tools: structured ? ["StructuredOutput"] : [] });
    const usage = { input_tokens: 24, output_tokens: 2 };
    if (structured && turns === 1)
      send({ type: "result", subtype: "success", is_error: false, structured_output: { text: "", tool_calls: [{ name: "example", arguments: { input: "fixture" } }] }, usage });
    else if (structured) {
      assert.match(JSON.stringify(user), /fixture tool result/);
      send({type:"result", subtype:"success", is_error:false, structured_output:{text:"native done"},usage});
    } else {
      send({type:"stream_event",event:{type:"content_block_delta",delta:{type:"text_delta",text:"native "}}});
      send({type:"result",subtype:"success",is_error:false,result:"native done",usage});
    }
  }
} else {
  assert.deepEqual(args, ["acp", "--sandbox", "--process-per-session", "--disable-telemetry"]);
  let promptId;
  let authed = !key;
  const response = (id, result) => send({jsonrpc:"2.0",id,result});
  const update = (payload) => send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"fixture",update:payload}});
  for await (const line of input) {
    const { id, method, params, result } = JSON.parse(line);
    if (method === "initialize") response(id, { protocolVersion: 1, authMethods:[{id:"gemini-api-key"}], agentCapabilities:{promptCapabilities:{image:true}} });
    else if (method === "session/new" && !authed) send({jsonrpc:"2.0",id,error:{code:-32000,message:"auth required"}});
    else if (method === "authenticate") { assert.equal(params.methodId,"gemini-api-key"); authed=true; response(id,{}); }
    else if (method === "session/new") {
      assert.equal(realpathSync(params.cwd),process.cwd()); assert.deepEqual(params.mcpServers,[]);
      response(id,{sessionId:"fixture",configOptions:[{id:"model-choice",category:"model",currentValue:"other",options:[{value:"test-model",name:"Test"}]}]});
    }
    else if (method === "session/set_config_option") {
      assert.equal(params.configId,"model-choice"); assert.equal(params.value,"test-model"); response(id,{});
    }
    else if (method === "session/prompt") {
      promptId=id;
      appendFileSync(log,"model prompt\n");
      if (params.prompt.some(p=>p.text==="cancel fixture")) { appendFileSync(log,"cancel prompt\n"); continue; }
      const toolCall={toolCallId:"call",kind:"execute",title:"Echo fixture",rawInput:{command:"echo synthetic"}};
      update({sessionUpdate:"tool_call",...toolCall});
      send({jsonrpc:"2.0",id:"permission",method:"session/request_permission",params:{sessionId:"fixture",toolCall,options:[{optionId:"once",kind:"allow_once",name:"Allow once"},{optionId:"no",kind:"reject_once",name:"Reject"},{optionId:"always",kind:"allow_always",name:"Always"}]}});
    }
    else if (id === "permission") {
      assert.ok(["once","no"].includes(result.outcome.optionId));
      update({sessionUpdate:"agent_message_chunk",content:{type:"text",text:result.outcome.optionId==="once"?"approved":"denied"}});
      response(promptId,{stopReason:"end_turn"});
    }
    else if (method === "session/cancel") { appendFileSync(log,"cancel\n"); response(promptId,{stopReason:"cancelled"}); }
    else throw Error("unrecognized fixture input");
  }
}
`;

for (const name of ["claude", "antigravity"])
  for (const mode of ["native-login", "api-key"]) {
    test(`${name}, ${mode}: staged adapter, host-owned CLI, explicit account and actual provider transport`, async (t) => {
      const dir = await mkdtemp(join(tmpdir(), `jai-native-fixture-`));
      const db = new DatabaseSync(":memory:");
      const log = join(dir, "log");
      const cli = join(dir, "fixture.mjs");
      await writeFile(
        cli,
        `#!/usr/bin/env node\nconst name=${JSON.stringify(name)},mode=${JSON.stringify(mode)},home=${JSON.stringify(dir)},log=${JSON.stringify(log)};\n${cliFixture}`,
      );
      await chmod(cli, 0o700);
      const built = await buildNativeModel(name);
      assert.deepEqual(built.bytes, (await buildNativeModel(name)).bytes);
      const binding = await stageVerifiedFixture(built, admission, dir);
      const policy = pickOnlyPolicy(name, mode === "api-key" ? "api-key" : "subscription");
      policy.managedSession = policy.userTurnOnly = name === "antigravity";
      const rawModel = name === "claude" ? "claude-sonnet-5-5" : "test-model";
      const model = name === "claude" ? rawModel : `agy/model/${rawModel}`;
      const accountId = `${name}-fixture`;
      const identity = `${name === "claude" ? "claude-code" : "agy"}:${accountId}:${mode}`;
      let billingConsent = true,
        permit = true,
        active = true,
        background = false,
        modelAllowed = true;
      const prompts = [];
      const config = {
        provider: name,
        mode,
        billing: policy.billing,
        accountId,
        command: await realpath(cli),
        home: dir,
        tmp: dir,
        path: [dirname(process.execPath), "/usr/bin", "/bin"],
        models: [rawModel],
        readKey: async () => "synthetic-key-only",
      };
      const live = (candidate) =>
        active &&
        candidate.id === binding.id &&
        candidate.principal === binding.principal &&
        candidate.sha256 === binding.sha256;
      const broker = new NativeModelServices({
        configuration: (candidate) => (live(candidate) ? config : undefined),
        allowed: (candidate, scope) => live(candidate) && scope.accountId === accountId,
        modelAllowed: (_candidate, scope, raw) =>
          modelAllowed && scope.turnId === "turn" && raw === rawModel,
        askPermission: async (_candidate, _scope, request) => {
          prompts.push(request);
          return permit;
        },
      });
      const services = broker.services();
      const claims = new ClaimRegistry(db, live);
      claims.approve(binding, { declaredProviders: [name], providers: [policy] });
      claims.registerAccount(binding, name, { id: accountId, identity });
      const supervisor = new PluginSupervisor(
        nodeLauncher(join(root, "packages/plugin-host/src/node-bootstrap.ts")),
        { current: live, outbound: () => providerMethods, services: () => services, onStatus() {} },
      );
      t.after(async () => {
        await supervisor.close();
        await broker.close();
        db.close();
        await rm(dir, { recursive: true, force: true });
      });
      await supervisor.activate(binding);
      const preferred = `${name}:${model}`;
      const scope = {
        chatId: "chat",
        ownerChatId: "chat",
        turnId: "turn",
        accountId,
        permissions: new Set(services.keys()),
      };
      const proxy = providerProxy({
        supervisor,
        binding,
        claims,
        policy,
        label: name,
        scope: () => scope,
        accountFor: () => accountId,
        reviewRoutes: (routes) => {
          for (const route of routes) {
            assert.equal(route.id, `${name}:${accountId}:${model}`);
            claims.approveRoute(binding, {
              id: route.id,
              provider: name,
              model,
              accountId,
              aliases: [],
              free: false,
            });
          }
        },
        intent: () => ({
          selection: "picked",
          preferred,
          background,
          userTurn: true,
          incomingEmail: false,
          billingConsent,
          backgroundConsent: false,
          automaticKeyBilling: false,
        }),
        accountManagement: "read-only",
        keyManagement: false,
      });
      assert.deepEqual(await proxy.status(), [{ id: name, status: "connected" }]);
      assert.equal((await proxy.listAccounts())[0].canSignOut, false);
      assert.equal(proxy.signIn, undefined);
      assert.equal(proxy.saveKey, undefined);
      const transport = createTransport({ providers: [providerPluginEntry(proxy)] });
      const routes = await transport.routes({ preferred, includeKeys: true });
      assert.equal(routes.length, 1);
      const route = routes[0];
      assert.equal(route.model, model);
      assert.equal(route.billing, mode === "api-key" ? "key" : undefined);
      assert.equal(route.chatPickOnly, true);
      const deltas = [],
        usage = [];
      const request = {
        route,
        messages: [{ role: "user", content: "hello" }],
        chatPick: true,
        userTurn: true,
        agentSession: { chatId: "chat", interactive: true },
        onDelta: (s) => deltas.push(s),
        onUsage: (u) => usage.push(u),
      };
      const answer = await transport.run(request);
      assert.equal(
        typeof answer === "string" ? answer : answer.content,
        name === "claude" ? "native done" : "approved",
      );
      assert.equal(deltas.join(""), name === "claude" ? "native done" : "approved");
      if (name === "claude") {
        assert.equal(usage[0].inputTokens, 24);
        const calls = [];
        const withTool = await transport.run({
          ...request,
          tools: {
            definitions: [
              {
                name: "example",
                description: "fixture",
                inputSchema: { type: "object", properties: { input: { type: "string" } } },
              },
            ],
            call: async (call) => {
              calls.push(call);
              return { content: "fixture tool result", isError: false };
            },
          },
        });
        assert.equal(typeof withTool === "string" ? withTool : withTool.content, "native done");
        assert.deepEqual(calls[0].arguments, { input: "fixture" });
      } else {
        assert.equal(prompts.length, 1);
        assert.match(prompts[0].detail, /echo synthetic/);
        permit = false;
        const denied = await transport.run({ ...request });
        assert.equal(denied.content, "denied");
        await assert.rejects(
          transport.run({ ...request, agentSession: { chatId: "foreign", interactive: true } }),
          { code: "PERMISSION_DENIED" },
        );
      }
      if (name === "antigravity" && mode === "native-login") {
        // An untrusted plugin can call reverse services directly. The host still owns selection and permission.
        const controller = new AbortController();
        const invoke = async (method, args, authority = scope) => {
          const service = services.get(`nativeModel.${method}`);
          if (!service.allowed(binding, authority, args))
            throw Object.assign(new Error("denied"), { code: "PERMISSION_DENIED" });
          return service.run(
            args,
            {
              signal: controller.signal,
              check() {
                controller.signal.throwIfAborted();
              },
            },
            authority,
            binding,
          );
        };
        // Read-only discovery cannot start a turn even when a plugin tries the raw reverse RPC.
        await assert.rejects(invoke("discover", { operation: "agy.acp" }), {
          code: "PERMISSION_DENIED",
        });
        await assert.rejects(
          invoke("discover", { operation: "claude.reply", model: rawModel, system: "" }),
          { code: "PERMISSION_DENIED" },
        );
        const discovery = await invoke("discover", { operation: "agy.discovery" });
        const discoveryRpc = (id, method, params) =>
          invoke("write", { job: discovery.job, message: { jsonrpc: "2.0", id, method, params } });
        const discoveryResponse = async (id) => {
          for (let i = 0; i < 8; i++) {
            const reply = await invoke("read", { job: discovery.job });
            const response = reply.lines.map(JSON.parse).find((frame) => frame.id === id);
            if (response) return response;
            if (reply.done) break;
          }
          throw new Error("No discovery response");
        };
        await discoveryRpc(1, "initialize", {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "fixture" },
        });
        assert.equal((await discoveryResponse(1)).result.protocolVersion, 1);
        await discoveryRpc(2, "session/new", { cwd: discovery.cwd, mcpServers: [] });
        assert.equal((await discoveryResponse(2)).result.configOptions[0].category, "model");
        await assert.rejects(
          discoveryRpc(3, "session/set_config_option", {
            sessionId: "fixture",
            configId: "model-choice",
            value: rawModel,
          }),
          { code: "PERMISSION_DENIED" },
        );
        await assert.rejects(
          discoveryRpc(4, "session/prompt", {
            sessionId: "fixture",
            prompt: [{ type: "text", text: "must not send" }],
          }),
          { code: "PERMISSION_DENIED" },
        );
        await assert.rejects(invoke("permission", { job: discovery.job, request: "permission" }), {
          code: "PERMISSION_DENIED",
        });
        await invoke("close", { job: discovery.job });
        const { job, cwd } = await invoke("start", { operation: "agy.acp" });
        const write = (message, authority) => invoke("write", { job, message }, authority);
        const sendRpc = (id, method, params) => write({ jsonrpc: "2.0", id, method, params });
        const buffer = [];
        const receive = async (predicate) => {
          for (let i = 0; i < 8; i++) {
            const found = buffer.findIndex(predicate);
            if (found >= 0) return buffer.splice(found, 1)[0];
            const data = await invoke("read", { job });
            buffer.push(...data.lines.map(JSON.parse));
            if (data.done) throw new Error("fixture exited early");
          }
          throw new Error("fixture did not respond");
        };
        await sendRpc(1, "initialize", {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "fixture" },
        });
        await receive((frame) => frame.id === 1);
        await sendRpc(2, "session/new", { cwd, mcpServers: [] });
        await receive((frame) => frame.id === 2);
        await assert.rejects(
          sendRpc(3, "session/set_config_option", {
            sessionId: "fixture",
            configId: "model-choice",
            value: "other",
          }),
          { code: "PERMISSION_DENIED" },
        );
        await sendRpc(3, "session/set_config_option", {
          sessionId: "fixture",
          configId: "model-choice",
          value: rawModel,
        });
        await receive((frame) => frame.id === 3);
        await sendRpc(4, "session/prompt", {
          sessionId: "fixture",
          prompt: [{ type: "text", text: "hello" }],
        });
        await receive((frame) => frame.id === "permission");
        const select = (optionId) => ({
          jsonrpc: "2.0",
          id: "permission",
          result: { outcome: { outcome: "selected", optionId } },
        });
        await assert.rejects(write(select("once")), { code: "PERMISSION_DENIED" });
        await assert.rejects(
          invoke("permission", { job, request: "permission" }, { ...scope, turnId: "foreign" }),
          { code: "PERMISSION_DENIED" },
        );
        permit = true;
        assert.equal(await invoke("permission", { job, request: "permission" }), true);
        await assert.rejects(write(select("always")), { code: "PERMISSION_DENIED" });
        await write(select("once"));
        assert.equal((await receive((frame) => frame.id === 4)).result.stopReason, "end_turn");
        await assert.rejects(write(select("once")), { code: "PERMISSION_DENIED" });
        await invoke("close", { job });
        // Exercise cancellation through the native transport and verify that no native job survives revocation.
        const cancel = new AbortController();
        const pending = transport.run({
          ...request,
          messages: [{ role: "user", content: "cancel fixture" }],
          signal: cancel.signal,
        });
        // Await the fake subprocess's prompt marker rather than timing-dependent cancellation.
        const logDeadline = Date.now() + 3000;
        while (!(await readFile(log, "utf8")).includes("cancel prompt")) {
          if (Date.now() > logDeadline) throw new Error("no cancellation fixture prompt");
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        cancel.abort();
        await assert.rejects(pending);
        await broker.stopBinding(binding);
        assert.match(await readFile(log, "utf8"), /\ncancel\n/);
      }
      modelAllowed = false;
      await assert.rejects(transport.run(request));
      modelAllowed = true;
      background = true;
      const n = (await readFile(log, "utf8")).length;
      await assert.rejects(transport.run(request), { code: "PERMISSION_DENIED" });
      background = false;
      if (mode === "api-key") {
        billingConsent = false;
        await assert.rejects(transport.run(request), { code: "PERMISSION_DENIED" });
      }
      assert.equal((await readFile(log, "utf8")).length, n);
      active = false;
      await broker.stopBinding(binding);
      assert.equal((await readdir(dir)).filter((x) => x.startsWith("jai-native-model-")).length, 0);
    });
  }

for (const name of ["claude", "antigravity"])
  for (const mode of ["native-login", "api-key"])
    test(`signed ${name} ${mode} completes a Core turn through D19 and installed account/model authority`, async (t) => {
      const dir = await mkdtemp(join(tmpdir(), "jai-installed-native-turn-"));
      const log = join(dir, "log"),
        cli = join(dir, "fixture.mjs");
      await writeFile(
        cli,
        `#!/usr/bin/env node\nconst name=${JSON.stringify(name)},mode=${JSON.stringify(mode)},home=${JSON.stringify(dir)},log=${JSON.stringify(log)};\n${cliFixture}`,
      );
      await chmod(cli, 0o700);
      const artifact = await buildNativeModel(name);
      const binding = await stageVerifiedFixture(artifact, admission, dir);
      const manifest = artifact.inspected.manifest;
      const transport = createTransport();
      const engine = new ChatEngine({
        dbPath: ":memory:",
        contextSlots: { "test-context@1": TestContextSlot },
        pluginInvocationStorage: new AsyncLocalStorage(),
        transport,
      });
      engine.setSetting("router", "none@1");
      const rawModel = name === "claude" ? "claude-sonnet-5-5" : "test-model";
      const model = name === "claude" ? rawModel : `agy/model/${rawModel}`;
      const accountId = `${name}-fixture`,
        preferred = `${name}:${model}`;
      const config = {
        provider: name,
        mode,
        billing: mode === "api-key" ? "api-key" : "subscription",
        accountId,
        command: await realpath(cli),
        home: dir,
        tmp: dir,
        path: [dirname(process.execPath), "/usr/bin", "/bin"],
        models: [rawModel],
        readKey: async () => "synthetic-key-only",
      };
      const exact = (candidate) =>
        candidate.id === binding.id &&
        candidate.principal === binding.principal &&
        candidate.sha256 === binding.sha256;
      let consent = true,
        billingConsent = true,
        askAllowed = true,
        nativeApproved = true;
      const asks = [],
        nativePrompts = [],
        streams = [];
      engine.on("change", (event) => {
        if (event.type === "delta") streams.push(event.delta);
      });
      const permissions = new OperationPermissions({
        profile: dir,
        manifest: (candidate) => {
          assert.ok(exact(candidate));
          return manifest;
        },
        prompt: async (request) => {
          asks.push(request.operation);
          return askAllowed;
        },
      });
      let composition;
      const claims = new ClaimRegistry(engine.db, exact);
      const storage = new PluginStorage(engine.db, {
        allowed: (candidate, authority, method) =>
          composition.allowed(candidate, authority, method),
        ownsChat: (chat, owner) =>
          composition.ownsHostScope(chat, owner) ||
          (chat === owner && !!engine.db.prepare("SELECT 1 FROM chats WHERE id=?").get(chat)),
      });
      const broker = new NativeModelServices({
        configuration: (candidate) => (exact(candidate) ? config : undefined),
        allowed: (candidate, scope, method) => composition.allowed(candidate, scope, method),
        modelAllowed: (candidate, scope, raw) => composition.modelAllowed(candidate, scope, raw),
        askPermission: async (_candidate, _scope, request) => {
          nativePrompts.push(request.detail);
          return nativeApproved;
        },
      });
      const supervisor = new PluginSupervisor(
        nodeLauncher(join(root, "packages/plugin-host/src/node-bootstrap.ts")),
        {
          current: exact,
          outbound: (candidate) => composition.outbound(candidate, manifest),
          services: (candidate) => composition.services(candidate, manifest),
          permissionContext: (authority) => ({
            chatId: engine.db.prepare("SELECT 1 FROM chats WHERE id=?").get(authority.chatId)
              ? authority.chatId
              : null,
            planner: false,
            present: authority.userPresent === true,
          }),
          authorizeOperation: (candidate, operation, context, signal) =>
            permissions.authorize(candidate, operation, context, signal),
          onStatus() {},
        },
      );
      composition = new InstalledProviders({
        engine,
        supervisor: () => supervisor,
        claims,
        storage,
        current: exact,
        review: () => ({ kind: "native", configuration: config }),
        native: broker,
        consent: () => ({
          allowed: consent,
          billingConsent,
          backgroundConsent: false,
          automaticKeyBilling: false,
          incomingEmail: false,
        }),
        settingsAllowed: () => true,
      });
      t.after(async () => {
        await composition.withdraw([binding]);
        await supervisor.close();
        await broker.close();
        await engine.shutdown();
        engine.close();
        permissions.close();
        await rm(dir, { recursive: true, force: true });
      });
      await supervisor.activate(binding);
      const { providers } = await composition.prepare(binding, manifest);
      transport.replaceProviders(providers);
      const all = await transport.routes({ preferred, includeKeys: true });
      assert.equal(all.length, 1, "noninteractive discovery is available before a user turn");
      assert.deepEqual(asks, [], "discovery never prompts or starts a model turn");
      const route = all[0];
      assert.equal(route.model, model);
      assert.equal(route.chatPickOnly, true);
      assert.equal(route.billing, mode === "api-key" ? "key" : undefined);
      const account = (await composition.settings(binding, { kind: "listAccounts" }))[0];
      assert.equal(account.id, accountId);
      assert.equal(account.connected, true);
      assert.equal(account.canSignOut, false);
      assert.deepEqual(asks, []);
      const chat = engine.createChat("Native fixture");
      const expected = name === "claude" ? "native done" : "approved";
      const answer = await engine.send(chat.id, "hello", preferred);
      assert.equal(answer.messages.at(-1).content, expected);
      assert.equal(streams.join(""), expected);
      assert.ok(asks.includes("provider.send"));
      assert.ok(asks.includes("nativeModel.start"));
      assert.ok(
        permissions
          .activity()
          .some(
            ({ operation, artifactHash, outcome }) =>
              operation === "provider.send" &&
              artifactHash === binding.sha256 &&
              outcome === "completed",
          ),
      );
      if (name === "antigravity") {
        assert.ok(nativePrompts[0].includes("echo synthetic"));
        assert.ok(asks.includes("nativeModel.permission"));
        nativeApproved = false;
        const denied = await engine.send(
          engine.createChat("Native tool declined").id,
          "hello",
          preferred,
        );
        assert.equal(denied.messages.at(-1).content, "denied");
        nativeApproved = true;
      }
      const sends = async () => (await readFile(log, "utf8")).match(/model prompt\n/g)?.length ?? 0;
      const baseline = await sends();
      const request = {
        route,
        messages: [{ role: "user", content: "fixture" }],
        chatPick: true,
        userTurn: true,
        agentSession: { chatId: chat.id, interactive: true },
      };
      const scoped = (userTurn, work) =>
        engine.withPluginInvocation(
          {
            chatId: chat.id,
            workspaceChatId: chat.id,
            turnId: randomUUID(),
            signal: new AbortController().signal,
            purpose: "turn",
            userTurn,
            preferred,
          },
          work,
        );
      await assert.rejects(
        scoped(true, () =>
          providers[0].run({ ...request, route: { ...route, identity: "wrong-account" } }),
        ),
      );
      await assert.rejects(scoped(false, () => providers[0].run(request)));
      assert.equal(await sends(), baseline);
      if (mode === "api-key") {
        billingConsent = false;
        await engine.send(engine.createChat("No billing").id, "hello", preferred).catch(() => {});
        assert.equal(await sends(), baseline);
        billingConsent = true;
      }
      consent = false;
      await engine
        .send(engine.createChat("Host no consent").id, "hello", preferred)
        .catch(() => {});
      assert.equal(await sends(), baseline);
      consent = true;
      askAllowed = false;
      await engine.send(engine.createChat("D19 denied").id, "hello", preferred).catch(() => {});
      assert.equal(await sends(), baseline);
    });
