// The install page says in one sentence per kind what JAI gives a plugin (GIVEN in renderer/src/mac/marketplace-controls.tsx). These
// are the calls behind each sentence. When this fails, a call was added or removed: read what it carries, correct the sentence if it
// is no longer the whole truth, then change the list.
import assert from "node:assert/strict";
import test from "node:test";
import {
  ContextHostServices,
  contextMethods,
} from "../../../packages/plugin-host/src/context-proxy.ts";
import { loggerMethods } from "../../../packages/plugin-host/src/logger-proxy.ts";
import {
  MemoryEmbeddingServices,
  memoryMethods,
} from "../../../packages/plugin-host/src/memory-proxy.ts";
import { INSTRUCTION_SERVICES } from "../../../packages/plugin-host/src/instruction-scopes.ts";
import { plannerMethods } from "../../../packages/plugin-host/src/planner-proxy.ts";
import { providerMethods } from "../../../packages/plugin-host/src/provider-wire.ts";
import {
  INSTRUCTIONS_METHODS,
  ROUTER_METHODS,
  SKILLS_METHODS,
} from "../../../packages/plugin-host/src/slot-proxies.ts";
import { TOOL_METHODS } from "../../../packages/plugin-host/src/tool-proxy.ts";

const names = (calls) =>
  [...(calls.keys?.() ?? [])].map((name) => name.slice(name.indexOf(".") + 1)).sort();
const calls = {
  provider: names(providerMethods),
  context: [...names(contextMethods), ...names(new ContextHostServices().services())],
  memory: [...names(memoryMethods), ...names(new MemoryEmbeddingServices().services())],
  router: names(ROUTER_METHODS),
  instructions: [
    ...names(INSTRUCTIONS_METHODS),
    ...names(new Map(INSTRUCTION_SERVICES.map((name) => [name]))),
  ],
  skills: names(SKILLS_METHODS),
  logs: names(loggerMethods),
  tool: names(TOOL_METHODS),
  organizer: names(plannerMethods),
};

const EXPECTED = {
  provider: [
    "beforeCall",
    "close",
    "commit",
    "listAccounts",
    "managed",
    "mask",
    "maskable",
    "open",
    "removeKey",
    "results",
    "routes",
    "saveKey",
    "send",
    "signIn",
    "signOut",
    "status",
    "steer",
    "useAccount",
  ],
  context: [
    "budget",
    "describe",
    "dropChat",
    "prepare",
    "shape",
    "loadAttachmentText",
    "loadToolCalls",
    "modelCall",
    "retrieve",
  ],
  memory: [
    "applyReflection",
    "curatePrompt",
    "describe",
    "lessonBlock",
    "list",
    "operationStatus",
    "parseReflection",
    "recall",
    "recallInputs",
    "reflectionCandidates",
    "reflectionLessons",
    "reflectionPrompt",
    "remove",
    "renderLessons",
    "repair",
    "searchMemory",
    "selectLessons",
    "shouldReflect",
    "verify",
    "write",
    "embed",
  ],
  router: ["admit", "effortFor", "keepsModel", "plan", "record", "route", "turnEffort"],
  instructions: ["discover", "place", "gitRoot", "markdownUnder", "read", "size", "subfolderFiles"],
  skills: ["describe", "select"],
  logs: [
    "chatFolder",
    "close",
    "open",
    "overCaps",
    "prune",
    "removeChat",
    "usage",
    "write",
    "writeError",
  ],
  tool: ["execute", "read", "search"],
  organizer: [
    "accountsChanged",
    "calendar",
    "card",
    "choices",
    "commit",
    "item",
    "mailRead",
    "mailSearch",
    "propose",
    "todos",
  ],
};

test("the calls behind each “What it sees” sentence are the ones it was written for", () => {
  assert.deepEqual(calls, EXPECTED);
});
