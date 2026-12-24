// The install page says in one sentence per kind what JAI gives a plugin (GIVEN in renderer/src/mac/marketplace-controls.tsx). These
// are the sentences beside the calls they were written for: what JAI asks the plugin, and what the plugin can ask JAI. When this fails,
// a sentence or a call changed: read what the calls carry, correct the sentence if it is no longer the whole truth, then change both
// here. third-party-slots.test.mjs holds the fields JAI sends in a real turn.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test, { after } from "node:test";
import { stop } from "esbuild";
import dom from "./fixtures/dom.mjs";
import { load } from "./fixtures/renderer-load.mjs";
import { contextMethods } from "../../../packages/plugin-host/src/context-proxy.ts";
import { chatGPTAccountServices } from "../../../packages/plugin-host/src/chatgpt-account-services.ts";
import { loggerMethods } from "../../../packages/plugin-host/src/logger-proxy.ts";
import { memoryMethods } from "../../../packages/plugin-host/src/memory-proxy.ts";
import { NativeModelServices } from "../../../packages/plugin-host/src/native-model-services.ts";
import { NativeToolScopes } from "../../../packages/plugin-host/src/native-tool-services.ts";
import {
  PlannerHostServices,
  plannerMethods,
} from "../../../packages/plugin-host/src/planner-proxy.ts";
import { providerMethods } from "../../../packages/plugin-host/src/provider-wire.ts";
import {
  INSTRUCTIONS_METHODS,
  ROUTER_METHODS,
  SKILLS_METHODS,
} from "../../../packages/plugin-host/src/slot-proxies.ts";
import { StandardSlots } from "../../../packages/plugin-host/src/standard-slots.ts";
import { PluginAccounts } from "../../../packages/plugin-host/src/plugin-accounts.ts";
import { settingsService } from "../../../packages/plugin-host/src/plugin-settings.ts";
import { PluginStorage } from "../../../packages/plugin-host/src/storage.ts";
import { TOOL_METHODS } from "../../../packages/plugin-host/src/tool-proxy.ts";

const { GIVEN } = await load("marketplace-controls");
await stop();
after(() => dom.close());

const names = (...maps) => maps.flatMap((map) => [...map.keys()]).sort();
// Only the names of the services are read, so none needs a working host.
const host = {};
const slots = new StandardSlots({ db: new DatabaseSync(":memory:") });
const slot = (kind) => names(slots.services({ kinds: [kind] }));
/** What JAI calls in the plugin, and what the plugin may call in JAI, whose answers it sees too. */
const calls = {
  provider: {
    asked: names(providerMethods),
    asks: names(chatGPTAccountServices(host), new NativeModelServices(host).services()),
  },
  context: { asked: names(contextMethods), asks: slot("context") },
  memory: { asked: names(memoryMethods), asks: slot("memory") },
  router: { asked: names(ROUTER_METHODS), asks: slot("router") },
  instructions: { asked: names(INSTRUCTIONS_METHODS), asks: slot("instructions") },
  skills: { asked: names(SKILLS_METHODS), asks: slot("skills") },
  logs: { asked: names(loggerMethods), asks: slot("logs") },
  tool: { asked: names(TOOL_METHODS), asks: names(new NativeToolScopes(host).services()) },
  organizer: {
    asked: names(plannerMethods),
    asks: names(new PlannerHostServices(host).services()),
  },
};

const EXPECTED = {
  provider: {
    sentence:
      "JAI gives it everything the model gets: your messages, files and tool results. It can also get the key or sign-in you connect.",
    asked: [
      "provider.beforeCall",
      "provider.close",
      "provider.commit",
      "provider.listAccounts",
      "provider.managed",
      "provider.mask",
      "provider.maskable",
      "provider.open",
      "provider.removeKey",
      "provider.results",
      "provider.routes",
      "provider.saveKey",
      "provider.send",
      "provider.signIn",
      "provider.signOut",
      "provider.status",
      "provider.steer",
      "provider.useAccount",
    ],
    asks: [
      "chatgpt.accounts",
      "chatgpt.list",
      "chatgpt.signIn",
      "chatgpt.signOut",
      "chatgpt.token",
      "chatgpt.use",
      "nativeModel.close",
      "nativeModel.describe",
      "nativeModel.discover",
      "nativeModel.permission",
      "nativeModel.read",
      "nativeModel.start",
      "nativeModel.write",
    ],
  },
  context: {
    sentence:
      "JAI gives it the whole conversation, with tool results and the text of attached files. It also gets your instructions, saved facts and list of skills.",
    asked: [
      "context.budget",
      "context.describe",
      "context.dropChat",
      "context.prepare",
      "context.shape",
    ],
    asks: [
      "context.loadAttachmentText",
      "context.loadToolCalls",
      "context.modelCall",
      "context.retrieve",
    ],
  },
  memory: {
    sentence:
      "JAI gives it your saved facts and your recent messages. If you turn on Learn from work, it also gets agents’ replies and parts of their tool calls and results.",
    asked: [
      "memory.applyReflection",
      "memory.curatePrompt",
      "memory.describe",
      "memory.lessonBlock",
      "memory.list",
      "memory.operationStatus",
      "memory.parseReflection",
      "memory.recall",
      "memory.recallInputs",
      "memory.reflectionCandidates",
      "memory.reflectionLessons",
      "memory.reflectionPrompt",
      "memory.remove",
      "memory.renderLessons",
      "memory.repair",
      "memory.searchMemory",
      "memory.selectLessons",
      "memory.shouldReflect",
      "memory.verify",
      "memory.write",
    ],
    asks: ["memory.embed"],
  },
  router: {
    sentence: "JAI gives it your messages, and the list of your models with their limits.",
    asked: [
      "router.admit",
      "router.effortFor",
      "router.keepsModel",
      "router.plan",
      "router.record",
      "router.route",
      "router.turnEffort",
    ],
    asks: [],
  },
  instructions: {
    sentence:
      "JAI gives it your instruction files, from your project and your home folder. One made by JAI can also read the files they name, and the settings of Codex, Claude Code and Gemini CLI.",
    asked: ["instructions.discover", "instructions.place"],
    asks: [
      "instructions.gitRoot",
      "instructions.markdownUnder",
      "instructions.read",
      "instructions.size",
      "instructions.subfolderFiles",
    ],
  },
  skills: {
    sentence: "JAI gives it the names and descriptions of your skills, and where they are.",
    asked: ["skills.describe", "skills.select"],
    asks: [],
  },
  logs: {
    sentence:
      "JAI gives it every message, every tool call with its result, and what goes to and comes from the model, its thinking included, but no pictures or PDFs. JAI first hides the keys it recognizes.",
    asked: [
      "logger.chatFolder",
      "logger.close",
      "logger.open",
      "logger.overCaps",
      "logger.prune",
      "logger.removeChat",
      "logger.usage",
      "logger.write",
      "logger.writeError",
    ],
    asks: [],
  },
  tool: {
    sentence:
      "JAI gives it what the model asks for, the chat’s folder, and what comes back, such as page text, pictures or command output.",
    asked: ["tool.execute", "tool.read", "tool.search"],
    asks: [
      "native.browser",
      "native.browserPaths",
      "native.browserPicture",
      "native.fileAuthorize",
      "native.image",
      "native.shell",
      "native.webKey",
      "native.webRequest",
    ],
  },
  organizer: {
    sentence:
      "JAI gives it your calendar, to-dos and mail from the accounts you connected, and Apple Reminders if you use it.",
    asked: [
      "planner.accountsChanged",
      "planner.calendar",
      "planner.card",
      "planner.choices",
      "planner.commit",
      "planner.item",
      "planner.mailRead",
      "planner.mailSearch",
      "planner.propose",
      "planner.todos",
    ],
    asks: [
      "planner.accountRead",
      "planner.accounts",
      "planner.approved",
      "planner.defaults",
      "planner.reminders",
    ],
  },
};

// Every kind has these. They reach only the plugin's own data and accounts, so no sentence names them.
test("the calls every plugin has are for its own settings, keys and accounts", () => {
  const settings = new Map([["settings.get", settingsService(() => ({}))]]);
  assert.deepEqual(
    names(
      new PluginStorage(new DatabaseSync(":memory:"), host).base(),
      new PluginAccounts(host).services(),
      settings,
    ),
    [
      ...["secrets.delete", "secrets.get", "secrets.set"],
      ...["settings.get", "signIn.begin", "signIn.finish"],
    ],
  );
});

test("each “What it sees” sentence still stands beside the calls it was written for", () => {
  const actual = Object.fromEntries(
    Object.entries(GIVEN).map(([kind, sentence]) => [kind, { sentence, ...calls[kind] }]),
  );
  assert.deepEqual(actual, EXPECTED);
});
