import { buildProvider } from "./build-provider.mjs";
import { buildNativeSlot } from "./build-native-slot.mjs";
import { buildNativeTool } from "./build-native-tool.mjs";
import { buildContextLogger } from "./build-context-logger.mjs";
import { buildMemory } from "./build-memory.mjs";
import { buildPlanner } from "./build-planner.mjs";
import { PLUGIN_API_VERSION } from "../../packages/plugin-api/src/marketplace.ts";

/** Build the exact launch catalogue's unsigned archives from reviewed source. */
export async function buildPublicPlugins(admission = { apiVersion: PLUGIN_API_VERSION }) {
  const artifacts = [];
  for (const name of ["chatgpt", "openrouter", "orcarouter"])
    artifacts.push(await buildProvider(name, admission));
  for (const name of ["context", "logger"])
    artifacts.push(await buildContextLogger(name, admission));
  artifacts.push(await buildMemory(admission));
  for (const name of ["router", "skills", "instructions"])
    artifacts.push(await buildNativeSlot(name, admission));
  for (const name of ["web", "files", "images", "browser", "bash"])
    artifacts.push(await buildNativeTool(name, admission));
  artifacts.push(await buildPlanner(admission));
  const ids = artifacts.map((artifact) => artifact.inspected.manifest.id);
  if (artifacts.length !== 15 || new Set(ids).size !== artifacts.length)
    throw new Error("Unexpected official plugin inventory");
  return artifacts;
}
