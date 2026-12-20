import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ChatEngine } from "../src/index.ts";
import { TestContextSlot } from "./fixtures/test-context.mjs";
import { routers } from "@jai/router-plugin/routers";
import { createEngine } from "../../core/src/host.ts";

const first = {
  id: "first",
  provider: "codex",
  account: "A",
  model: "alpha",
  efforts: ["low"],
};
const second = { ...first, id: "second", model: "beta" };
const free = {
  id: "free",
  provider: "openrouter",
  model: "nvidia/nemotron-3.5-super-vl:free",
  billing: "key",
  account: "OpenRouter",
};

function slots(engine) {
  return {
    memory: engine.memoryStatus().value,
    skills: engine.skillsStatus().value,
    logger: engine.loggerStatus().value,
    instructions: engine.instructionsStatus().value,
    router: engine.routerStatus().value,
    context: engine.contextStatus().value,
  };
}

function rawEngine(t, options = {}) {
  const engine = new ChatEngine({
    dbPath: ":memory:",
    routes: [first],
    transport: { run: async () => "ok" },
    ...options,
  });
  t.after(async () => {
    await engine.whenIdle();
    engine.close();
  });
  return engine;
}

function withContext(t, transport, options = {}) {
  return rawEngine(t, {
    transport,
    contextSlots: { "test-context@1": TestContextSlot },
    ...options,
  });
}

test("the engine declares no runtime dependencies on plugin implementations", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.deepEqual(
    Object.keys(manifest.dependencies ?? {}).filter((name) => /^@jai\/.*-plugin$/.test(name)),
    [],
  );
});

test("a raw engine has empty optional slots and a chat can be created before plugins are installed", (t) => {
  const engine = rawEngine(t);
  assert.deepEqual(slots(engine), {
    memory: "none@1",
    skills: "none@1",
    logger: "none@1",
    instructions: "none@1",
    router: "none@1",
    context: "none@1",
  });
  assert.equal(engine.learned, undefined);
  assert.equal(engine.contextStatus().system, undefined);
  assert.deepEqual(engine.toolChoicesStatus(), []);
  assert.deepEqual(engine.getChat(engine.createChat().id).messages, []);
});

test("sending without Models or Context leaves the draft and conversation untouched", async (t) => {
  let runs = 0;
  for (const [hasProviders, missing] of [
    [false, "MODEL_PLUGIN_REQUIRED"],
    [true, "CONTEXT_PLUGIN_REQUIRED"],
  ]) {
    const engine = rawEngine(t, {
      transport: {
        hasProviders: () => hasProviders,
        run: async () => {
          runs++;
          return "ok";
        },
      },
    });
    const chat = engine.createChat();
    engine.saveDraft(chat.id, "My draft");
    const before = engine.getChat(chat.id);
    await assert.rejects(engine.send(chat.id, "My draft"), { code: missing });
    assert.deepEqual(engine.getChat(chat.id), before);
  }
  assert.equal(runs, 0);
});

test("Automatic without a Router sends to the only model, also across multiple connected accounts", async (t) => {
  const calls = [];
  const transport = {
    run: async ({ route }) => {
      calls.push(route.id);
      return "ok";
    },
  };
  for (const routes of [
    [first],
    [first, { ...first, id: "other-account", account: "B" }],
    [first, { ...second, pickerVisible: false }],
  ]) {
    const engine = withContext(t, transport, { routes });
    const result = await engine.send(engine.createChat().id, "hello");
    assert.equal(result.messages.at(-1).content, "ok");
  }
  assert.deepEqual(calls, [first.id, first.id, first.id]);
});

test("Automatic without a Router pauses when several models are connected; a pin can send", async (t) => {
  const calls = [];
  const transport = {
    run: async ({ route }) => {
      calls.push(route.id);
      return "ok";
    },
  };
  const engine = withContext(t, transport, { routes: [first, second], routers });
  // An installed Router can be switched off explicitly.
  engine.setSetting("router", "none@1");
  assert.equal(engine.routerStatus().value, "none@1");
  const chat = engine.createChat();
  await assert.rejects(engine.send(chat.id, "hello"), { code: "MODEL_SELECTION_REQUIRED" });
  assert.deepEqual(calls, []);
  assert.ok(engine.getChat(chat.id).queuePaused);
  engine.setPreferredRoute(chat.id, "codex:beta");
  await engine.whenIdle();
  assert.deepEqual(calls, [second.id]);
  const resumed = engine.getChat(chat.id);
  assert.equal(resumed.messages.filter((message) => message.sender === "user").length, 1);
  assert.equal(resumed.messages.at(-1).content, "ok");
});

test("Automatic without a Router does not select a provider-hidden model", async (t) => {
  let called = false;
  const engine = withContext(
    t,
    {
      run: async () => {
        called = true;
        return "ok";
      },
    },
    { routes: [{ ...first, pickerVisible: false }] },
  );
  await assert.rejects(engine.send(engine.createChat().id, "hello"));
  assert.equal(called, false);
});

test("Automatic without a Router can use a single recognized free-key model", async (t) => {
  const calls = [];
  const transport = {
    routes: async (options) => (options.includeKeys ? [free] : []),
    run: async ({ route }) => {
      calls.push(route.id);
      return "ok";
    },
  };
  const engine = withContext(t, transport, { routes: undefined });
  const result = await engine.send(engine.createChat().id, "hello");
  assert.equal(result.messages.at(-1).content, "ok");
  assert.deepEqual(calls, [free.id]);
});

test("Automatic without a Router asks for a choice between a subscription and a recognized free-key model", async (t) => {
  const calls = [];
  const transport = {
    routes: async (options) => (options.includeKeys ? [first, free] : [first]),
    run: async ({ route }) => {
      calls.push(route.id);
      return "ok";
    },
  };
  const engine = withContext(t, transport, { routes: undefined });
  const chat = engine.createChat();
  await assert.rejects(engine.send(chat.id, "hello"), { code: "MODEL_SELECTION_REQUIRED" });
  assert.deepEqual(calls, []);
  assert.equal(engine.getChat(chat.id).queuePaused, "failed");
});

test("Automatic without a Router does not change the chosen model if route discovery changes after a limit", async (t) => {
  const calls = [];
  let discoveries = 0;
  const transport = {
    routes: async () => {
      discoveries++;
      return discoveries === 1
        ? [first, { ...first, id: "other-account", account: "B" }]
        : [second];
    },
    run: async ({ route }) => {
      calls.push(route.id);
      throw Object.assign(new Error("rate limited"), { code: "RATE_LIMITED" });
    },
  };
  const engine = withContext(t, transport, { routes: undefined });
  await assert.rejects(engine.send(engine.createChat().id, "hello"));
  assert.deepEqual(calls, [first.id]);
  assert.ok(discoveries > 1);
});

test("the shared host supplies the existing bundled plugin defaults explicitly", (t) => {
  const engine = createEngine({ dbPath: ":memory:", transport: { run: async () => "ok" } });
  t.after(() => engine.close());
  assert.deepEqual(slots(engine), {
    memory: "learned@4",
    skills: "workspace@2",
    logger: "file@1",
    instructions: "jai@1",
    router: "cards@1",
    context: "jai@1",
  });
});

test("host composition honors a custom Context and an explicitly empty Router registry", async (t) => {
  const engine = createEngine({
    dbPath: ":memory:",
    transport: { run: async () => "ok" },
    contextSlots: { "test-context@1": TestContextSlot },
    routers: {},
    memorySlots: {},
    skillSlots: {},
    loggerSlots: {},
    instructionSlots: {},
  });
  t.after(async () => {
    await engine.whenIdle();
    engine.close();
  });
  assert.equal(engine.memoryStatus().value, "none@1");
  assert.equal(engine.skillsStatus().value, "none@1");
  assert.equal(engine.loggerStatus().value, "none@1");
  assert.equal(engine.instructionsStatus().value, "none@1");
  assert.equal(engine.routerStatus().value, "none@1");
  assert.equal(engine.contextStatus().value, "test-context@1");
  assert.throws(() => engine.contextManagerFor("test-context@1"), /in-process|remote|test/i);
});

test("a failing async logger cannot hide an already committed chat deletion", async (t) => {
  let removals = 0;
  const engine = rawEngine(t, {
    logsRoot: "/synthetic-log-root",
    loggerSlots: {
      "file@1": {
        id: "file",
        version: 1,
        open: () => null,
        async removeChat() {
          removals++;
          throw new Error("logger unavailable");
        },
      },
    },
    undoDeleteMs: 0,
  });
  const chat = engine.createChat();
  const changes = [];
  engine.on("change", (event) => changes.push(event));
  await engine.deleteChat(chat.id);
  assert.equal(removals, 1);
  assert.ok(changes.some((event) => event.type === "deleted" && event.chatId === chat.id));
  assert.throws(() => engine.getChat(chat.id), /not found/i);
});

test("installed-plugin admission holds new turns without clearing a draft and releases them after publication", async (t) => {
  let runs = 0;
  const engine = withContext(t, {
    run: async () => {
      runs++;
      return "ok";
    },
  });
  const chat = engine.createChat();
  engine.saveDraft(chat.id, "held draft");
  const before = engine.getChat(chat.id);
  engine.holdPluginAdmission(true);
  await assert.rejects(engine.send(chat.id, "held draft"), { code: "PLUGIN_ADMISSION_HELD" });
  assert.equal(engine.wake(chat.id), null);
  assert.deepEqual(engine.getChat(chat.id), before);
  assert.equal(runs, 0);
  engine.holdPluginAdmission(false);
  await engine.send(chat.id, "held draft");
  assert.equal(runs, 1);
});

test("managed slot publication is atomic and keeps optional defaults off until selected", async (t) => {
  const engine = rawEngine(t);
  const chat = engine.createChat();
  const choices = {
    context: "test-context@1",
    router: null,
    memory: null,
    skills: null,
    logger: null,
    instructions: null,
  };
  const installed = { contextSlots: { "test-context@1": TestContextSlot }, routers };
  assert.throws(() => engine.publishPluginSlots(installed, choices), /held admission/);
  engine.holdPluginAdmission(true);
  assert.throws(
    () => engine.publishPluginSlots(installed, { ...choices, router: "missing@1" }),
    /Unknown installed/,
  );
  assert.equal(engine.contextStatus().system, undefined);
  engine.publishPluginSlots(installed, choices);
  assert.equal(engine.routerStatus().value, "none@1");
  assert.equal(engine.contextStatus().value, "test-context@1");
  assert.throws(() => engine.setSetting("router", "cards@1"), /installed-plugin settings/);
  await assert.rejects(engine.send(chat.id, "held"), { code: "PLUGIN_ADMISSION_HELD" });
  engine.holdPluginAdmission(false);
  assert.equal((await engine.send(chat.id, "hello")).messages.at(-1).content, "ok");
  engine.holdPluginAdmission(true);
  engine.publishPluginSlots({}, { ...choices, context: null });
  engine.holdPluginAdmission(false);
  await assert.rejects(engine.send(chat.id, "removed"), { code: "CONTEXT_PLUGIN_REQUIRED" });
});
