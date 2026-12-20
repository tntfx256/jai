import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  automaticModelRoutes,
  isPickedModel,
  modelGroups,
  pickerModelRoutes,
} from "@jai/plugin-api/models";
import { FixtureChatEngine } from "../../engine/test/fixtures/engine.mjs";
import { OutputLimitError, maxMediaChars, runRounds } from "@jai/engine/rounds";
import { sharesResults } from "@jai/engine/tool-exchange";
import { createTransport, providerPluginEntry } from "../src/index.ts";

test("non-built-in ProviderPlugin routes appear in pickerModelRoutes and modelGroups unless pickerVisible is false", async () => {
  const plugin = {
    id: "acme/test-model",
    label: "Acme AI",
    providerIds: ["acme/test-model"],
    authority: { billing: "api-key" },
    async routes() {
      return [
        {
          id: "acme/test-model:demo-1",
          provider: "acme/test-model",
          model: "demo-1",
          displayName: "Demo 1",
        },
        {
          id: "acme/test-model:hidden-1",
          provider: "acme/test-model",
          model: "hidden-1",
          displayName: "Hidden 1",
          pickerVisible: false,
        },
      ];
    },
    async openSession() {
      throw new Error("unused");
    },
  };
  const transport = createTransport({ providers: [providerPluginEntry(plugin)] });
  const pluginRoutes = await transport.routes({ includeKeys: true });
  const routes = [
    ...pluginRoutes,
    {
      id: "codex:gpt-6.2-sol",
      provider: "codex",
      model: "gpt-6.2-sol",
      displayName: "GPT 6.2 Sol",
    },
  ];
  assert.equal(routes[0].billing, "key", "providerPluginEntry enforces authority.billing");
  assert.deepEqual(
    automaticModelRoutes(routes).map((r) => r.id),
    ["codex:gpt-6.2-sol"],
    "api-key ProviderPlugin routes are excluded from automaticModelRoutes",
  );
  assert.equal(isPickedModel(routes[0]), true);
  assert.equal(isPickedModel(routes[1]), false);
  const picked = pickerModelRoutes(routes);
  assert.deepEqual(
    picked.map((r) => r.id),
    ["acme/test-model:demo-1", "codex:gpt-6.2-sol"],
  );
  const groups = modelGroups(picked);
  assert.deepEqual(
    groups.map((g) => ({ id: g.id, label: g.label, count: g.models.length })),
    [
      { id: "codex", label: "ChatGPT", count: 1 },
      { id: "acme/test-model", label: "Acme AI", count: 1 },
    ],
  );
});

test("ProviderPlugin openSession runs Core runRounds with async ModelSession, mediaPolicy, OutputLimit commitContinuation, and close in finally", async () => {
  const events = [];
  let closedCount = 0;
  let committedContinuation = false;
  let admittedImages = [];
  let roundNum = 0;

  const plugin = {
    id: "acme/async-session",
    label: "Acme Async",
    providerIds: ["acme/async-session"],
    authority: {
      billing: "api-key",
      sharesResults: false,
      quotaScope: "account",
    },
    async routes() {
      return [
        {
          id: "acme/async-session:v1",
          provider: "acme/async-session",
          providerLabel: "Acme Async",
          model: "v1",
          displayName: "Acme V1",
          billing: "key",
          supportsTools: true,
          supportsImages: true,
          contextWindow: 128_000,
        },
      ];
    },
    async openSession(request) {
      events.push("openSession");
      return {
        retry: { attempts: 0 },
        session: {
          size: 200,
          contextWindow: request.route.contextWindow,
          mediaPolicy: {
            route: { provider: request.route.provider, model: request.route.model },
            bytes: 0,
            units: 0,
          },
          async send({ onText }) {
            roundNum++;
            if (roundNum === 1) {
              return {
                text: "",
                chars: 40,
                calls: [{ id: "call-1", name: "snap", arguments: {} }],
              };
            }
            if (roundNum === 2) {
              onText("Part 1 ");
              throw new OutputLimitError(
                "hit output cap",
                { inputTokens: 100, outputTokens: 50 },
                {
                  chars: 7,
                  includesText: true,
                },
              );
            }
            onText("Part 2");
            return { text: "Part 2", chars: 6, calls: [] };
          },
          async commitContinuation() {
            committedContinuation = true;
            events.push("commitContinuation");
          },
          async steer(messages) {
            events.push(`steer:${messages.length}`);
            return JSON.stringify(messages).length;
          },
          async results(results) {
            events.push(`results:${results.length}`);
            admittedImages = results[0].images ?? [];
          },
          async maskableChars() {
            return 0;
          },
          async maskObservations() {
            return { reclaimed: 0, mediaUnits: 0, mediaBytes: 0 };
          },
          async close() {
            closedCount++;
            events.push("close");
          },
        },
      };
    },
  };

  const transport = createTransport({ providers: [providerPluginEntry(plugin)] });
  const [route] = await transport.routes({ includeKeys: true });
  assert.equal(route.id, "acme/async-session:v1");
  assert.equal(transport.authorityFor("acme/async-session")?.billing, "api-key");

  const opened = await transport.openSession({
    route,
    messages: [{ role: "user", content: "Take a photo" }],
  });
  assert.ok(opened, "transport.openSession returns session for ProviderPlugin");
  const answer = await runRounds(opened.session, {
    retry: opened.retry,
    tools: {
      definitions: [
        {
          name: "snap",
          description: "Returns a tiny image",
          inputSchema: { type: "object", properties: {} },
        },
      ],
      async call() {
        return {
          content: "ok",
          isError: false,
          images: [
            {
              type: "image",
              mimeType: "image/png",
              data: "iVBORw0KGgo=",
              width: 100,
              height: 100,
            },
          ],
        };
      },
    },
  });

  assert.equal(answer, "Part 1 Part 2");
  assert.equal(committedContinuation, true);
  assert.equal(admittedImages.length, 1);
  assert.equal(closedCount, 1);
  assert.deepEqual(events, ["openSession", "results:1", "commitContinuation", "steer:1", "close"]);

  // Verify close() also runs in finally when a Route B/CLI session throws mid-turn.
  let closedOnError = 0;
  await assert.rejects(
    runRounds(
      {
        size: 10,
        async send() {
          throw new Error("cli crashed");
        },
        async results() {},
        async close() {
          closedOnError++;
        },
      },
      { retry: { attempts: 0 } },
    ),
    /cli crashed/,
  );
  assert.equal(closedOnError, 1);

  // OutputLimitError with shown text and no commit callback or session.commitContinuation must NOT silently recover.
  await assert.rejects(
    runRounds(
      {
        size: 50,
        contextWindow: 128_000,
        async send({ onText }) {
          onText("partial");
          throw new OutputLimitError(
            "cap",
            { inputTokens: 20, outputTokens: 5 },
            {
              chars: 7,
              includesText: true,
            },
          );
        },
        async steer() {
          throw new Error("should not steer without a commit path");
        },
        async results() {},
      },
      {
        retry: { attempts: 0 },
        tools: {
          definitions: [
            { name: "ping", description: "ping", inputSchema: { type: "object", properties: {} } },
          ],
          async call() {
            return { content: "pong", isError: false };
          },
        },
      },
    ),
    /cap/,
  );
});

test("mediaPolicy preserves current-round image totals when tryMask runs before session.results", async () => {
  let round = 0;
  let maskCalls = 0;
  let round2Images = [];
  const bigImage = {
    type: "image",
    mimeType: "image/png",
    // 60% of maxMediaChars: one image fits, two exceed maxMediaChars unless policyState was wrongly cleared.
    data: "A".repeat(Math.floor(maxMediaChars * 0.6)),
    width: 100,
    height: 100,
  };
  const answer = await runRounds(
    {
      size: 100,
      contextWindow: 128_000,
      mediaPolicy: {
        route: { provider: "acme/media", model: "v1" },
        bytes: 0,
        units: 0,
      },
      async send({ onText }) {
        round++;
        if (round <= 2) {
          return {
            text: "",
            chars: 10,
            calls: [{ id: `c${round}`, name: "img", arguments: {} }],
          };
        }
        onText("done");
        return { text: "done", chars: 4, calls: [] };
      },
      async maskableChars() {
        return 100_000;
      },
      async maskObservations() {
        maskCalls++;
        // Round 1's tryMask runs before round 1's results() commit (0 prior images);
        // round 2's tryMask keeps round 1's 9 MiB image retained.
        return {
          reclaimed: 0,
          mediaUnits: round === 1 ? 0 : 400,
          mediaBytes: round === 1 ? 0 : bigImage.data.length,
        };
      },
      async results(results) {
        if (round === 2) round2Images = results[0].images ?? [];
      },
    },
    {
      retry: { attempts: 0 },
      proactiveKeepRecentRounds: 1,
      proactiveMaskMinChars: 1,
      proactiveMinBudgetShare: 0,
      tools: {
        definitions: [
          { name: "img", description: "img", inputSchema: { type: "object", properties: {} } },
        ],
        async call() {
          return { content: "ok", isError: false, images: [bigImage] };
        },
      },
    },
  );
  assert.equal(answer, "done");
  assert.ok(maskCalls >= 1, "proactive maskObservations ran before results()");
  // Round 1's image remained accounted in policyState after results(), so round 2's image exceeds maxMediaChars and is refused.
  assert.equal(round2Images.length, 0);
});

test("ProviderPlugin Route C managedSession forwards host askPermission RPC and returns agentSessionId", async () => {
  const permissionRequests = [];
  const managedPlugin = {
    id: "acme/managed-acp",
    label: "Acme ACP",
    providerIds: ["acme/managed-acp"],
    authority: {
      billing: "subscription",
      sharesResults: false,
      quotaScope: "route",
      explicitOnly: true,
      managedSession: true,
    },
    async routes() {
      return [
        {
          id: "acme/managed-acp:pro",
          provider: "acme/managed-acp",
          providerLabel: "Acme ACP",
          model: "pro",
          displayName: "Acme Pro",
          managedSession: true,
        },
      ];
    },
    async runManagedSession(request, host) {
      const allowed = await host?.askPermission?.(
        { title: "Run build", detail: "npm test", cwd: request.agentSession?.cwd ?? undefined },
        request.signal,
      );
      assert.equal(allowed, true);
      return { content: "Managed reply", agentSessionId: "acp-sess-42" };
    },
  };

  const transport = createTransport({
    providers: [
      providerPluginEntry(managedPlugin, {
        async askPermission(req) {
          permissionRequests.push(req);
          return true;
        },
      }),
    ],
  });

  const [route] = await transport.routes({ preferred: "acme/managed-acp:pro", includeKeys: true });
  assert.equal(route.managedSession, true);
  // Managed sessions return null from openSession so Core dispatches via transport.run().
  assert.equal(await transport.openSession({ route, messages: [] }), null);
  const result = await transport.run({
    route,
    messages: [{ role: "user", content: "hi" }],
    agentSession: { chatId: "c1", cwd: "/tmp/work", interactive: true },
  });
  assert.deepEqual(result, { content: "Managed reply", agentSessionId: "acp-sess-42" });
  assert.deepEqual(permissionRequests, [
    { title: "Run build", detail: "npm test", cwd: "/tmp/work" },
  ]);
});

test("ADR 0001 D15 authorityFor controls sharesResults and ChatEngine dispatches via Core openSession", async () => {
  let coreUsedOpenSession = false;
  const subA = {
    id: "acme/sub-a",
    label: "Sub A",
    providerIds: ["acme/sub-a"],
    authority: { billing: "subscription", sharesResults: true },
    async routes() {
      return [
        {
          id: "acme/sub-a:m1",
          provider: "acme/sub-a",
          providerLabel: "Sub A",
          model: "m1",
          displayName: "Sub A M1",
          contextWindow: 128_000,
        },
      ];
    },
    async openSession() {
      coreUsedOpenSession = true;
      return {
        retry: { attempts: 0 },
        session: {
          size: 50,
          contextWindow: 128_000,
          async send({ onText }) {
            onText("Hello from Core runRounds");
            return { text: "Hello from Core runRounds", chars: 25, calls: [] };
          },
          results() {},
        },
      };
    },
  };
  const subB = {
    id: "acme/sub-b",
    label: "Sub B",
    providerIds: ["acme/sub-b"],
    authority: { billing: "subscription", sharesResults: true },
    async routes() {
      return [];
    },
    async openSession() {
      throw new Error("unused");
    },
  };
  const keyed = {
    id: "acme/keyed",
    label: "Keyed",
    providerIds: ["acme/keyed"],
    authority: { billing: "api-key", sharesResults: false },
    async routes() {
      return [];
    },
    async openSession() {
      throw new Error("unused");
    },
  };

  const transport = createTransport({
    providers: [providerPluginEntry(subA), providerPluginEntry(subB), providerPluginEntry(keyed)],
  });
  assert.equal(sharesResults("acme/sub-a", "acme/sub-b", transport.authorityFor), true);
  assert.equal(sharesResults("acme/sub-a", "acme/keyed", transport.authorityFor), false);

  const dir = mkdtempSync(join(tmpdir(), "jai-m1-pr1-"));
  const engine = new FixtureChatEngine({ dbPath: join(dir, "jai.sqlite"), transport });
  try {
    const chat = engine.createChat("Test");
    const reply = await engine.send(chat.id, "Hi", "acme/sub-a:m1");
    assert.equal(coreUsedOpenSession, true);
    assert.equal(reply.messages.at(-1).content, "Hello from Core runRounds");
  } finally {
    await engine.close();
    rmSync(dir, { recursive: true, force: true });
  }

  // Verify ChatEngine calls opened.finalize(error) when runRounds fails with QUOTA_EXHAUSTED, recording a cooldown.
  const quotaPlugin = {
    id: "acme/quota-sub",
    label: "Quota Sub",
    providerIds: ["acme/quota-sub"],
    authority: { billing: "subscription", quotaScope: "account" },
    async routes() {
      return [
        {
          id: "acme/quota-sub:m1",
          provider: "acme/quota-sub",
          model: "m1",
          displayName: "Quota M1",
          account: "acct-1",
          identity: "id-1",
          contextWindow: 128_000,
        },
      ];
    },
    async openSession() {
      return {
        retry: { attempts: 0 },
        session: {
          size: 50,
          contextWindow: 128_000,
          async send() {
            const err = new Error("quota hit");
            err.code = "QUOTA_EXHAUSTED";
            err.resetSeconds = 120;
            throw err;
          },
          results() {},
        },
      };
    },
  };
  const qTransport = createTransport({ providers: [providerPluginEntry(quotaPlugin)] });
  const qDir = mkdtempSync(join(tmpdir(), "jai-m1-pr1-quota-"));
  const qEngine = new FixtureChatEngine({
    dbPath: join(qDir, "jai.sqlite"),
    transport: qTransport,
  });
  try {
    const qChat = qEngine.createChat("Quota");
    await assert.rejects(qEngine.send(qChat.id, "Hi", "acme/quota-sub:m1"), /quota/i);
    assert.equal(qTransport.cooldowns().length, 1);
    assert.equal(qTransport.cooldowns()[0].provider, "acme/quota-sub");
  } finally {
    await qEngine.close();
    rmSync(qDir, { recursive: true, force: true });
  }
});
