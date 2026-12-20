import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { ChatEngine } from "@jai/engine";
import { createTransport } from "@jai/engine/provider-transport";
import { buildPlugin, inspectPlugin } from "@jai/plugin-store/archive";
import { TestContextSlot } from "../../engine/test/fixtures/test-context.mjs";
import { routers } from "../../plugins/router/src/routers.ts";
import { ClaimRegistry } from "../src/claims.ts";
import { InstalledProviders } from "../src/installed-providers.ts";
import { nodeLauncher } from "../src/node-launcher.ts";
import { PluginStorage } from "../src/storage.ts";
import { PluginSupervisor } from "../src/supervisor.ts";
import { stageVerifiedFixture } from "./signed-fixture.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const { build } = createRequire(join(root, "apps/desktop/package.json"))("esbuild");
const admission = { apiVersion: "1.0.0" };
const secret = "synthetic-provider-key";
const token = "synthetic-account-token";
const frame = (value) => `data: ${typeof value === "string" ? value : JSON.stringify(value)}\n\n`;
const keyedModel = {
  id: "fixture/model",
  name: "Fixture",
  context_length: 65000,
  architecture: { input_modalities: ["text"], output_modalities: ["text"] },
  supported_parameters: ["tools"],
  pricing: { prompt: "0.00001", completion: "0.00002" },
};
const planModel = {
  slug: "gpt-fixture",
  display_name: "Fixture",
  visibility: "list",
  context_window: 65000,
  supported_reasoning_levels: [{ effort: "low" }],
  default_reasoning_level: "low",
};

async function signedAdapter(name, origin, dir) {
  const isChatGPT = name === "chatgpt";
  const runtime = isChatGPT ? "chatGPTRuntime" : "keyedRuntime";
  const source = isChatGPT ? "chatgpt/src/chatgpt.ts" : "openrouter/src/keyed.ts";
  const fixture = `{ fetch: (url, init) => fetch(${JSON.stringify(origin)} + new URL(url).pathname, init) }`;
  const { outputFiles } = await build({
    stdin: {
      contents: `import { definePlugin } from './packages/plugin-api/src/runtime.ts'; import { ${runtime} } from './plugins/jai/${source}'; export const activate = definePlugin(${runtime}(${isChatGPT ? fixture : JSON.stringify(name) + "," + fixture}));`,
      resolveDir: root,
      loader: "ts",
    },
    platform: "node",
    format: "esm",
    bundle: true,
    write: false,
    logLevel: "silent",
  });
  const bytes = await buildPlugin(
    new Map([
      ["plugin.json", await readFile(join(root, "plugins/jai", name, "plugin.json"))],
      ["io.tntfx.jai/entry.mjs", outputFiles[0].contents],
    ]),
    admission,
  );
  const inspected = await inspectPlugin(bytes, admission);
  return {
    binding: await stageVerifiedFixture({ bytes, inspected }, admission, dir),
    manifest: inspected.manifest,
  };
}

for (const name of ["openrouter", "orcarouter", "chatgpt"]) {
  test(`signed ${name} in the installed host uses real Core turns and host-owned account consent`, async (t) => {
    const isChatGPT = name === "chatgpt";
    const provider = isChatGPT ? "codex" : name;
    const model = isChatGPT ? planModel.slug : keyedModel.id;
    const preferred = `${provider}:${model}`;
    const cheaperModel = isChatGPT
      ? "gpt-fixture-cheap"
      : name === "openrouter"
        ? "nvidia/nemotron-3.5-super-vl:free"
        : "deepseek/deepseek-v4.1-flash-free";
    const hiddenFree = "fixture/unreviewed:free";
    const catalog = isChatGPT
      ? { models: [planModel, { ...planModel, slug: cheaperModel }] }
      : {
          data: [
            keyedModel,
            ...[cheaperModel, hiddenFree].map((id) => ({
              ...keyedModel,
              id,
              pricing: { prompt: "0", completion: "0", request: "0" },
            })),
          ],
        };
    const posts = [];
    let holdResponse;
    const server = createServer(async (req, res) => {
      try {
        assert.equal(req.headers.authorization, `Bearer ${isChatGPT ? token : secret}`);
        if (req.url.endsWith("/key")) {
          res.end(JSON.stringify({ data: { is_management_key: false } }));
        } else if (req.url.endsWith("/models") || req.url.endsWith("/models/user")) {
          res.end(JSON.stringify(catalog));
        } else {
          assert.ok(req.url.endsWith(isChatGPT ? "/responses" : "/chat/completions"));
          let body = "";
          for await (const chunk of req) body += chunk;
          posts.push(JSON.parse(body));
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          if (holdResponse) {
            res.flushHeaders();
            holdResponse();
            return;
          }
          if (isChatGPT)
            res.end(
              frame({ type: "response.output_text.delta", delta: "fixture answer" }) +
                frame({
                  type: "response.completed",
                  response: { usage: { input_tokens: 12, output_tokens: 3 } },
                }),
            );
          else
            res.end(
              frame({ choices: [{ delta: { content: "fixture answer" }, finish_reason: null }] }) +
                frame({
                  choices: [{ delta: {}, finish_reason: "stop" }],
                  usage: { prompt_tokens: 12, completion_tokens: 3 },
                }) +
                frame("[DONE]"),
            );
        }
      } catch {
        res.writeHead(500);
        res.end();
      }
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const dir = await mkdtemp(join(tmpdir(), "jai-installed-model-"));
    const { binding, manifest } = await signedAdapter(
      name,
      `http://127.0.0.1:${server.address().port}`,
      dir,
    );
    const transport = createTransport();
    let wrongAccount = false,
      compactNext = false;
    const engine = new ChatEngine({
      dbPath: ":memory:",
      routers,
      contextSlots: {
        "test-context@1": {
          ...TestContextSlot,
          async prepare(chatId, request, host) {
            if (compactNext) {
              compactNext = false;
              const summary = await host.modelCall({
                purpose: "compaction",
                messages: [{ role: "user", content: "Summarize fixture" }],
              });
              assert.equal(summary, "fixture answer");
            }
            return TestContextSlot.prepare(chatId, request);
          },
        },
      },
      pluginInvocationStorage: new AsyncLocalStorage(),
      transport: {
        ...transport,
        openSession: (request) =>
          transport.openSession(
            wrongAccount
              ? {
                  ...request,
                  route: {
                    ...request.route,
                    identity: "wrong-account",
                    profileId: "wrong-account",
                  },
                }
              : request,
          ),
      },
    });
    engine.setSetting("router", "none@1");
    const scopes = [];
    let current = true,
      grant = true,
      settingsGrant = true,
      billingConsent = true,
      connected = false;
    let composition;
    const exact = (candidate) =>
      current &&
      candidate.id === binding.id &&
      candidate.principal === binding.principal &&
      candidate.sha256 === binding.sha256;
    const claims = new ClaimRegistry(engine.db, exact);
    const stored = new Map();
    const storage = new PluginStorage(
      engine.db,
      {
        allowed: (candidate, authority, method) =>
          composition.allowed(candidate, authority, method),
        ownsChat: (chat, owner) =>
          composition.ownsHostScope(chat, owner) ||
          (chat === owner && !!engine.db.prepare("SELECT 1 FROM chats WHERE id=?").get(chat)),
      },
      {
        async get(key, check) {
          check();
          return stored.get(key) ?? null;
        },
        async set(key, value, check) {
          check();
          stored.set(key, value);
        },
        async delete(key, check) {
          check();
          stored.delete(key);
        },
      },
    );
    const account = {
      id: "fixture-account",
      subject: "fixture-subject",
      revision: 1,
      email: null,
      label: "Fixture",
      needsConsent: false,
      canSignOut: true,
      signInAvailable: true,
    };
    const backend = {
      async list(operation) {
        operation.check();
        return [
          { ...account, connected, inUse: true },
          {
            ...account,
            id: "other-account",
            subject: "other-subject",
            connected: true,
            inUse: false,
          },
        ];
      },
      async accessToken(id, expected, _rejected, operation) {
        operation.check();
        assert.equal(id, account.id);
        assert.deepEqual(expected, { subject: account.subject, revision: account.revision });
        return token;
      },
      async signIn(id, operation) {
        operation.check();
        assert.equal(id, undefined);
        connected = true;
      },
      async useAccount(id, operation) {
        operation.check();
        assert.equal(id, account.id);
      },
      async signOut(id, operation) {
        operation.check();
        assert.equal(id, account.id);
        connected = false;
      },
    };
    const supervisor = new PluginSupervisor(
      nodeLauncher(join(root, "packages/plugin-host/src/node-bootstrap.ts")),
      {
        current: exact,
        outbound: (candidate) => composition.outbound(candidate, manifest),
        services: (candidate) => composition.services(candidate, manifest),
        onStatus() {},
      },
    );
    composition = new InstalledProviders({
      engine,
      supervisor: () => supervisor,
      claims,
      storage,
      current: exact,
      review: (candidate, inspected) =>
        exact(candidate) && inspected.id === manifest.id
          ? isChatGPT
            ? { kind: "chatgpt" }
            : { kind: "keyed", provider: name }
          : undefined,
      chatgpt: () => (isChatGPT ? backend : undefined),
      consent: (_candidate, invocation, request) => {
        if (request)
          scopes.push({
            chat: invocation.chatId,
            turn: invocation.turnId,
            user: invocation.userTurn,
          });
        return {
          allowed: grant,
          billingConsent,
          backgroundConsent: false,
          automaticKeyBilling: false,
          incomingEmail: false,
        };
      },
      settingsAllowed: () => settingsGrant,
    });
    t.after(async () => {
      await composition.withdraw([binding]);
      await supervisor.close();
      await engine.shutdown();
      engine.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await rm(dir, { recursive: true, force: true });
    });

    await supervisor.activate(binding);
    const { providers } = await composition.prepare(binding, manifest);
    assert.equal(providers.length, 1);
    transport.replaceProviders(providers);
    assert.equal((await transport.routes({ preferred, includeKeys: true })).length, 0);
    settingsGrant = false;
    await assert.rejects(
      composition.settings(
        binding,
        isChatGPT ? { kind: "signIn" } : { kind: "saveKey", key: secret },
      ),
      { code: "PERMISSION_DENIED" },
    );
    settingsGrant = true;
    await composition.settings(
      binding,
      isChatGPT ? { kind: "signIn" } : { kind: "saveKey", key: secret },
    );
    const all = await providers[0].routes({ pinned: provider });
    const route = all.find((route) => route.model === model);
    const cheap = all.find((route) => route.model === cheaperModel);
    assert.ok(route && cheap);
    assert.equal(route.model, model);
    if (!isChatGPT) {
      assert.equal(route.chatPickOnly, true);
      assert.equal(cheap.chatPickOnly, false);
      assert.equal(all.find((route) => route.model === hiddenFree).chatPickOnly, true);
    }
    transport.invalidateRoutes();
    const chat = engine.createChat("Fixture");
    assert.equal(
      (await engine.send(chat.id, "test", preferred)).messages.at(-1).content,
      "fixture answer",
    );
    assert.equal(posts.length, 1);
    assert.ok(
      scopes.some(
        (scope) => scope.chat === chat.id && scope.user && typeof scope.turn === "string",
      ),
    );
    assert.equal(engine.currentPluginInvocation(), undefined);
    if (!isChatGPT) {
      // Core without an installed Router picks the sole eligible reviewed free model even without paid consent.
      billingConsent = false;
      transport.invalidateRoutes();
      const automatic = await engine.send(engine.createChat("Automatic free").id, "test");
      assert.equal(automatic.messages.at(-1).content, "fixture answer");
      assert.equal(posts.at(-1).model, cheaperModel);
      // The actual Router's key fallback uses exactly the same reviewed free-route authority.
      engine.setSetting("router", "cards@1");
      transport.invalidateRoutes();
      const fallback = await engine.send(engine.createChat("Router free fallback").id, "test");
      assert.equal(fallback.messages.at(-1).content, "fixture answer");
      assert.equal(posts.at(-1).model, cheaperModel);
      engine.setSetting("router", "none@1");
      billingConsent = true;
    }
    engine.setSetting("compactionModel", `${provider}:${cheaperModel}`);
    compactNext = true;
    const before = posts.length;
    const compacted = await engine.send(engine.createChat("Compaction").id, "test", preferred);
    assert.equal(compacted.messages.at(-1).content, "fixture answer");
    assert.deepEqual(
      posts.slice(before).map((post) => post.model),
      [cheaperModel, model],
    );
    const baseline = posts.length;

    // No model call can take place without an actual Core invocation.
    await assert.rejects(
      providers[0].run({ route, messages: [{ role: "user", content: "out of scope" }] }),
      { code: "PERMISSION_DENIED" },
    );
    const scoped = (userTurn, work, selection = preferred) =>
      engine.withPluginInvocation(
        {
          chatId: chat.id,
          workspaceChatId: chat.id,
          turnId: randomUUID(),
          signal: new AbortController().signal,
          purpose: "turn",
          userTurn,
          preferred: selection,
        },
        work,
      );
    const request = { route, messages: [{ role: "user", content: "fixture" }] };
    await assert.rejects(
      scoped(true, () => providers[0].run({ ...request, route: cheap })),
      { code: "PERMISSION_DENIED" },
    );
    await assert.rejects(
      scoped(true, () =>
        providers[0].run({
          ...request,
          route: cheap,
          purpose: "compaction",
          compactionFor: "wrong-route",
        }),
      ),
      { code: "PERMISSION_DENIED" },
    );
    if (!isChatGPT) {
      const arbitrary = all.find((route) => route.model === hiddenFree);
      await assert.rejects(
        scoped(true, () => providers[0].run({ ...request, route: arbitrary }), "automatic"),
        { code: "PERMISSION_DENIED" },
      );
      await assert.rejects(
        scoped(true, () => providers[0].run(request), "automatic"),
        { code: "PERMISSION_DENIED" },
      );
    }
    await assert.rejects(
      scoped(false, () => providers[0].run(request)),
      { code: "PERMISSION_DENIED" },
    );
    await assert.rejects(
      scoped(true, () =>
        providers[0].run({ ...request, route: { ...route, identity: "wrong-account" } }),
      ),
      { code: "PERMISSION_DENIED" },
    );
    wrongAccount = true;
    await engine.send(engine.createChat("Wrong account").id, "test", preferred).catch(() => {});
    assert.equal(posts.length, baseline);
    wrongAccount = false;
    if (!isChatGPT) {
      billingConsent = false;
      await assert.rejects(
        scoped(true, () => providers[0].run(request)),
        { code: "PERMISSION_DENIED" },
      );
      await engine.send(engine.createChat("No spend").id, "test", preferred).catch(() => {});
      assert.equal(posts.length, baseline);
      billingConsent = true;
    }
    // A wake is a real non-user Core invocation, despite a user-selected model pin.
    await engine.runTurn(chat.id, { text: null, preferred }).catch(() => {});
    assert.equal(posts.length, baseline);
    grant = false;
    await engine.send(engine.createChat("No grant").id, "test", preferred).catch(() => {});
    assert.equal(posts.length, baseline);
    grant = true;

    // Revoking the credential while a live model response is stalled aborts that actual Core turn.
    const fresh = (await providers[0].routes({ pinned: provider })).find(
      (route) => route.model === model,
    );
    assert.ok(fresh);
    const entered = new Promise((resolve) => (holdResponse = resolve));
    const inFlight = scoped(true, () => providers[0].run({ ...request, route: fresh })).then(
      () => ({ completed: true }),
      (error) => ({ error }),
    );
    let entryTimer;
    try {
      await Promise.race([
        entered,
        inFlight.then((result) => {
          throw new Error("fixture turn ended before reaching HTTP", { cause: result.error });
        }),
        new Promise((_resolve, reject) => {
          entryTimer = setTimeout(() => reject(new Error("fixture turn did not reach HTTP")), 2000);
        }),
      ]);
    } finally {
      clearTimeout(entryTimer);
    }
    await composition.settings(
      binding,
      isChatGPT ? { kind: "signOut", accountId: account.id } : { kind: "removeKey" },
    );
    let timer;
    try {
      await Promise.race([
        inFlight,
        new Promise((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error("credential removal did not cancel the live turn")),
            2000,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    assert.equal(posts.length, baseline + 1);
    assert.deepEqual(await providers[0].routes({ pinned: provider }), []);
    await composition.withdraw([binding]);
    current = false;
    await assert.rejects(providers[0].routes({ pinned: provider }));
  });
}
