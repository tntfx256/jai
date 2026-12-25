import test, { after } from "node:test";
import assert from "node:assert/strict";
import { stop as stopEsbuild } from "esbuild";
import { load } from "./fixtures/renderer-load.mjs";

// The schedule editor's Model list (SchedulesHost.tsx `scheduleModelOptions`) is the composer's: the models the user chose for each
// connected provider (model-catalog.ts PICKED_MODELS), never a provider's whole catalog (Nick, 11 December 2026).
const { scheduleModelOptions } = await load("SchedulesHost");
after(() => stopEsbuild());

const route = (provider, model, displayName) => ({
  id: `${provider}:a:${model}`,
  provider,
  account: "a",
  model,
  displayName,
  ...(["openrouter", "orcarouter"].includes(provider) ? { billing: "key" } : {}),
});
const routes = [
  route("codex", "gpt-6.2-sol"),
  route("codex", "gpt-6.3-sol"),
  route("claude", "claude-opus-5-5", "Opus 5.5"),
  route("openrouter", "nvidia/nemotron-3.5-super-vl:free", "NVIDIA: Nemotron"),
  // A router's catalog: hundreds of models in the app; none of these is shown.
  ...Array.from({ length: 300 }, (_, i) => route("openrouter", `vendor/model-${i}`)),
];

test("the schedule editor lists Automatic and the chosen models of the connected providers, not a router's catalog", () => {
  assert.deepEqual(
    scheduleModelOptions(routes, "automatic").map((o) => o.value),
    [
      "automatic",
      "codex:gpt-6.2-sol",
      "claude:claude-opus-5-5",
      "openrouter:nvidia/nemotron-3.5-super-vl:free",
    ],
  );
});

test("a schedule saved with a model no longer offered keeps it, named, so opening the editor does not change it", () => {
  const options = scheduleModelOptions(routes, "openrouter:vendor/model-7");
  assert.equal(options.length, 5);
  assert.deepEqual(options.at(-1), {
    value: "openrouter:vendor/model-7",
    label: "OpenRouter · Vendor/model 7 (not offered)",
  });
});

test("a schedule whose saved model must be picked again says so in plain words", () => {
  const options = scheduleModelOptions(routes, "pick-again");
  assert.deepEqual(options.at(-1), { value: "pick-again", label: "Choose a model again" });
  assert.equal(options.filter((o) => o.value === "pick-again").length, 1);
});
