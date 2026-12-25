import { createHash } from "node:crypto";
import type { Route } from "@jai/plugin-api/contracts";
import { sourceNames, type JaiPluginManifest } from "@jai/plugin-api/marketplace";
import type { PluginAccount } from "./plugin-accounts.ts";
import type { InstalledBinding } from "./supervisor.ts";
import { PluginRpcError } from "./wire.ts";

/*
 * What JAI itself says about the models of a plugin with `model`: which account they run on and what their addresses are. The
 * plugin reports only models.
 */

export interface ModelAccount {
  /** What JAI saves and what addresses hold. */
  id: string;
  identity: string;
  /** The plugin's own name for the account, to tell it which one a request is for. Never saved. */
  pluginAccount?: string;
}

export interface ModelAccountSources {
  /** `account.list`, for a plugin with `signIn`. */
  accounts(): Promise<readonly PluginAccount[]>;
  /** The saved value of a setting of type `secret`, or null. */
  key(setting: string): Promise<string | null>;
}

/** What JAI keeps of a reported model: its ID, name, sizes and what it can do. Anything else is left behind. */
const REPORTED = [
  "model",
  "displayName",
  "description",
  "contextWindow",
  "efforts",
  "defaultEffort",
  "pricing",
  "supportsTools",
  "supportsImages",
  "supportedImageFormats",
  "supportsPdf",
  "effortCapabilities",
  "exhausted",
  "pickerVisible",
] as const;
export type ReportedModel = Pick<Route, (typeof REPORTED)[number]>;

const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/+@-]{0,255}$/;

/**
 * The account a plugin with `model` runs on: the one in use for a plugin with a sign-in, else its saved key, else the one entry of
 * a plugin that needs neither. Undefined when there is none, and then it has no models. It is a hash of the source name, the
 * install and the account, so two plugins stay apart whatever their accounts are called.
 */
export async function modelAccount(
  binding: Pick<InstalledBinding, "id" | "principal">,
  manifest: JaiPluginManifest,
  sources: ModelAccountSources,
): Promise<ModelAccount | undefined> {
  if (!manifest.model || manifest.id !== binding.id) throw new PluginRpcError("PERMISSION_DENIED");
  const [source] = sourceNames(manifest).providers;
  const account = (kind: string, value: string, pluginAccount?: string): ModelAccount => {
    const identity = createHash("sha256")
      .update(JSON.stringify([source, binding.principal, kind, value]))
      .digest("hex");
    return { id: `${source}:${identity}`, identity, ...(pluginAccount ? { pluginAccount } : {}) };
  };
  if (manifest.signIn) {
    const used = (await sources.accounts()).filter((item) => item.inUse);
    if (used.length > 1) throw new PluginRpcError("INVALID_ARGUMENT");
    return used.length ? account("sign-in", used[0].id, used[0].id) : undefined;
  }
  const needed = manifest.settings.filter((item) => item.type === "secret" && item.needed);
  if (needed.length > 1) throw new PluginRpcError("INVALID_ARGUMENT");
  if (!needed.length) return account("none", "");
  const key = await sources.key(needed[0].id);
  return key ? account("key", key) : undefined;
}

/** The models of one account as JAI offers them, in the plugin's order. JAI writes the source name, account and address. */
export function modelRoutes(
  manifest: JaiPluginManifest,
  account: ModelAccount,
  reported: readonly ReportedModel[],
): Route[] {
  if (!manifest.model) throw new PluginRpcError("PERMISSION_DENIED");
  const [provider] = sourceNames(manifest).providers;
  const seen = new Set<string>();
  return reported.map((item) => {
    const { model } = item;
    if (typeof model !== "string" || !MODEL.test(model) || seen.has(model))
      throw new PluginRpcError("INVALID_ARGUMENT");
    seen.add(model);
    const kept = Object.fromEntries(
      REPORTED.flatMap((field) => (item[field] === undefined ? [] : [[field, item[field]]])),
    ) as ReportedModel;
    return {
      ...kept,
      id: `${provider}:${account.identity}:${model}`,
      provider,
      identity: account.identity,
      profileId: account.id,
      providerLabel: manifest.label,
      ...(manifest.model!.pays === "key" ? { billing: "key" as const } : {}),
    };
  });
}
