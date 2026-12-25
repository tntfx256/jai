/** What names a model, and which models a picker offers. */

import type { Effort } from "./effort.ts";
import type { Route } from "./contracts.ts";

/** A model's release family and version, which decide whether a newer one replaces it in the picker. */
interface VersionedModel {
  family: string;
  version: string;
  canonical: boolean;
}

function versionedModel(route: Route): VersionedModel | undefined {
  const keyed = route.billing === "key";
  const publisher = keyed ? route.model.split("/")[0] : "";
  const [modelId, variant] = keyed ? route.model.split("/").at(-1)!.split(":", 2) : [route.model];
  const edition = variant ? ":" + variant : "";
  if (route.provider === "codex" || publisher === "openai") {
    const match = /^gpt-(\d+(?:\.\d+)*)(?:-([a-z][a-z0-9-]*))?$/.exec(modelId);
    if (match)
      return { family: `gpt:${match[2] ?? ""}${edition}`, version: match[1], canonical: true };
  }
  if (publisher === "anthropic") {
    const undated = modelId.replace(/-\d{8}$/, "");
    const match = /^claude-(opus|sonnet|haiku|fable)-(\d+(?:[.-]\d+)*)$/.exec(undated);
    if (match)
      return {
        family: `claude:${match[1]}${edition}`,
        version: match[2].replaceAll("-", "."),
        canonical: modelId === undated,
      };
  }
  if (publisher === "google") {
    const match = /^gemini-(\d+(?:\.\d+)*)-(.+)$/.exec(modelId);
    if (match)
      return { family: `gemini:${match[2]}${edition}`, version: match[1], canonical: true };
  }

  const name = route.displayName?.toLowerCase().trim();
  if (route.provider === "antigravity" && name) {
    // Google may advertise the current display name under an older wire alias.
    const match = /^gemini (\d+(?:\.\d+)*) (.+)$/.exec(name);
    if (match)
      return {
        family: `gemini:${match[2]}`,
        version: match[1],
        canonical: route.model === name.replaceAll(" ", "-"),
      };
  }

  if (route.provider === "claude" || route.provider === "antigravity") {
    const match = /^(?:claude )?(opus|sonnet|haiku|fable) (\d+(?:\.\d+)*)$/.exec(name ?? "");
    if (match) return { family: `claude:${match[1]}`, version: match[2], canonical: true };
  }
}

/**
 * A route's model family without its edition or vendor version: `gpt:sol`, `claude:opus`, `gemini:neon` (model-cards.ts finds a card
 * by it). Undefined for a name JAI does not recognise.
 */
export function modelFamily(route: Route): string | undefined {
  const family = versionedModel(route)?.family;
  return family?.split(":").slice(0, 2).join(":").replace(/:$/, "") || undefined;
}

function compareVersions(left: string, right: string): number {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0);
    if (difference) return difference;
  }
  return 0;
}

export function modelKey(route: Pick<Route, "provider" | "model" | "displayName">): string {
  if (
    route.provider === "claude" &&
    route.model === "fable" &&
    /^(?:claude )?fable 5\.2$/i.test(route.displayName?.trim() ?? "")
  ) {
    return "claude:claude-fable-5-2";
  }
  return `${route.provider}:${route.model}`;
}

/**
 * A saved model pick that no longer holds, because its model plugin was installed again by someone JAI can't tell is the same. It
 * matches no model and is never Automatic: the person picks again.
 */
export const PICK_AGAIN = "pick-again";

// Recognize only real provider IDs so arbitrary exact route IDs retain their meaning.
export function legacyModelSelection(preferred: string | null | undefined): string | undefined {
  // A Claude route from before Claude accounts (claude:cli:<model>) names the model on any account.
  const cli = /^claude:cli:([^:]+)$/.exec(preferred ?? "");
  if (cli) return `claude:${cli[1]}`;
  const match =
    /^(?:(codex|claude):plan|(antigravity|openrouter|orcarouter):default):[a-f0-9]{64}:(.+)$/i.exec(
      preferred ?? "",
    );
  return match ? `${match[1] ?? match[2]}:${match[3]}` : undefined;
}

export function legacySelectionEffort(
  route: Pick<Route, "legacyEfforts"> | null | undefined,
  preferred: string,
): Effort | undefined {
  const aliases = route?.legacyEfforts;
  if (!aliases) return undefined;
  if (Object.hasOwn(aliases, preferred)) return aliases[preferred];
  const key = legacyModelSelection(preferred);
  if (key) return Object.entries(aliases).find(([id]) => legacyModelSelection(id) === key)?.[1];
}

export function matchesModelSelection(route: Route, preferred: string): boolean {
  const key = legacyModelSelection(preferred) ?? preferred;
  return (
    matchesModelKey(route, key) ||
    (key === "claude:fable" && modelKey(route) === "claude:claude-fable-5-2") ||
    route.id === preferred ||
    legacySelectionEffort(route, preferred) !== undefined
  );
}

export function matchesModelKey(
  route: Pick<Route, "provider" | "model" | "displayName">,
  key: string,
): boolean {
  return modelKey(route) === key || `${route.provider}:${route.model}` === key;
}

const keyedPickerLabels: Record<string, Record<string, string>> = {
  openrouter: { "nvidia/nemotron-3.5-super-vl:free": "Nemotron 3.5 Super VL" },
  orcarouter: {
    "deepseek/deepseek-v4.1-flash-free": "DeepSeek V4.1 Flash",
    "z-ai/glm-5.3-flash-free": "GLM 5.3 Flash",
  },
};

export function pickerModelLabel(route: Pick<Route, "provider" | "model">): string | undefined {
  const labels = Object.hasOwn(keyedPickerLabels, route.provider)
    ? keyedPickerLabels[route.provider]
    : undefined;
  return labels && Object.hasOwn(labels, route.model) ? labels[route.model] : undefined;
}

/**
 * The models each provider shows, in every picker. A provider's models show only while it has a connected account; anything else
 * its service reports is not shown. Antigravity's Gemini 4 models are matched by family and major version from their names, which may carry an effort ("Gemini 4 Neon (High)").
 */
const PICKED_MODELS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  codex: ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"],
  claude: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"],
  openrouter: Object.keys(keyedPickerLabels.openrouter),
  orcarouter: Object.keys(keyedPickerLabels.orcarouter),
});

const PICKED_GEMINI = new Set(["carbon", "argon", "neon", "hydrogen"]);

/** Whether a route's model is one the user chose to show. */
export function isPickedModel(
  route: Pick<Route, "provider" | "model" | "displayName" | "pickerVisible">,
): boolean {
  if (typeof route.pickerVisible === "boolean") return route.pickerVisible;
  if (route.provider === "antigravity") {
    // An effort variant from the CLI's fallback list ("Gemini 4 Neon (High)") is its model.
    const displayName = route.displayName?.replace(/\s*\([^)]*\)\s*$/, "");
    const model = versionedModel({ ...route, displayName } as Route);
    const [vendor, name] = model?.family.split(":") ?? [];
    return vendor === "gemini" && model!.version.split(".")[0] === "4" && PICKED_GEMINI.has(name);
  }
  return (
    Object.hasOwn(PICKED_MODELS, route.provider) &&
    PICKED_MODELS[route.provider].includes(route.model)
  );
}

/** A model the pickers do not show: one the user did not choose (see PICKED_MODELS). */
export function isRemovedPickerModel(
  route: Pick<Route, "provider" | "model" | "displayName" | "pickerVisible">,
): boolean {
  return !isPickedModel(route);
}

// Keep each provider's latest release of a named family and all accounts that offer it.
// Unrecognized names are left alone. Exact route IDs remain usable by saved chats.
export function latestModelRoutes<R extends Route>(routes: R[]): R[] {
  const families = new Map<
    string,
    { version: string; profiles: Map<string | undefined, { route: R; canonical: boolean }> }
  >();
  const visible = new Set<R>();
  for (const route of routes) {
    const model = versionedModel(route);
    if (!model) {
      visible.add(route);
      continue;
    }

    const key = `${route.provider}:${model.family}`;
    let family = families.get(key);
    const newer = family ? compareVersions(model.version, family.version) : 1;
    if (newer < 0) continue;
    if (newer > 0) {
      family = { version: model.version, profiles: new Map() };
      families.set(key, family);
    }

    const profile = route.id.endsWith(":" + route.model)
      ? route.id.slice(0, -route.model.length - 1)
      : route.account;
    const previous = family!.profiles.get(profile);
    if (!previous || (!previous.canonical && model.canonical)) {
      family!.profiles.set(profile, { route, canonical: model.canonical });
    }
  }

  for (const family of families.values()) {
    for (const model of family.profiles.values()) visible.add(model.route);
  }
  return routes.filter((route) => visible.has(route));
}

export function pickerModelRoutes<R extends Route>(routes: R[]): R[] {
  return latestModelRoutes(routes.filter((route) => !isRemovedPickerModel(route)));
}

/** The subscription models Automatic can consider, with its saved defaults. */
export function automaticModelRoutes<R extends Route>(
  routes: R[],
  defaults: readonly (string | null)[] = [],
): R[] {
  const compatible = routes.filter(
    (route) => route.billing !== "key" && !route.exhausted && isPickedModel(route),
  );
  const current = new Set(latestModelRoutes(compatible));
  return compatible.filter(
    (route) => current.has(route) || defaults.some((key) => key && matchesModelKey(route, key)),
  );
}

// What a model picker shows (moved from the Mac's ModelSelect so the phone's picker names models the same way).
export type ModelOption = {
  provider: string;
  model: string;
  displayName?: string;
  providerLabel?: string;
};

const pickerProviders = [
  { id: "codex", label: "ChatGPT" },
  { id: "claude", label: "Claude" },
  { id: "antigravity", label: "Antigravity" },
  { id: "openrouter", label: "OpenRouter" },
  { id: "orcarouter", label: "OrcaRouter" },
];

export function providerLabel(id?: string) {
  return pickerProviders.find((provider) => provider.id === id)?.label ?? id;
}

export function modelLabel(route: ModelOption) {
  const pickerLabel = pickerModelLabel(route);
  if (pickerLabel) return pickerLabel;
  const { displayName, model, provider } = route;
  let name = displayName || model;
  if ((provider === "openrouter" || provider === "orcarouter") && displayName) {
    const match = /^([^:]+):\s+(.+)$/.exec(displayName);
    const identifier = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");
    const publisher = identifier(model.split("/")[0]);
    const prefix = match ? identifier(match[1]) : "";
    if (match && prefix && publisher.startsWith(prefix) && match[2].trim()) name = match[2].trim();
  }
  name = name.replace(/^claude[ -]+/i, "");
  if (name.includes(" ")) return name;
  return name
    .replace(/(\d)-(\d)/, "$1.$2")
    .split("-")
    .map((part) => (/^gpt$/i.test(part) ? "GPT" : part.charAt(0).toUpperCase() + part.slice(1)))
    .join(" ");
}

export function modelGroups(routes: readonly ModelOption[]) {
  const pooled = [...new Map(routes.map((route) => [modelKey(route), route])).values()];
  const knownIds = new Set(pickerProviders.map((provider) => provider.id));
  const groups = pickerProviders
    .map((provider) => ({
      ...provider,
      models: pooled.filter((route) => route.provider === provider.id),
    }))
    .filter((group) => group.models.length);
  const extraIds = [
    ...new Set(pooled.map((route) => route.provider).filter((id) => !knownIds.has(id))),
  ];
  for (const id of extraIds) {
    const models = pooled.filter((route) => route.provider === id);
    const label = models.find((route) => route.providerLabel)?.providerLabel ?? id;
    groups.push({ id, label, models });
  }
  return groups;
}
