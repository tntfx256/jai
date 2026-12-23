import type { ToolFamily } from "@jai/plugin-api/tools";
import type { JaiPluginManifest } from "@jai/plugin-api/marketplace";
import { NATIVE_TOOL_FAMILIES } from "@jai/plugin-api/tool-wire";
import {
  ToolRegistry,
  type InstalledToolRegistration,
  type ToolBinding,
} from "@jai/engine/tools/registry";
import { NativeToolScopes, servicesFor, type NativeToolHost } from "./native-tool-services.ts";
import { createInstalledToolPlugin, TOOL_METHODS, type QualifiedToolUse } from "./tool-proxy.ts";
import type { InstalledBinding, PluginSupervisor, Service } from "./supervisor.ts";
import { PluginRpcError } from "./wire.ts";

const exactBinding = (a: InstalledBinding, b: InstalledBinding) =>
  a.id === b.id && a.principal === b.principal && a.sha256 === b.sha256 && a.version === b.version;
const denied = () => new PluginRpcError("PERMISSION_DENIED");
export const familyFor = (manifest: JaiPluginManifest): ToolFamily | undefined => {
  if (!manifest.kinds.includes("tool")) return undefined;
  const family = manifest.id.slice(4);
  if (!manifest.id.startsWith("jai/") || !Object.hasOwn(NATIVE_TOOL_FAMILIES, family))
    return undefined;
  return family as ToolFamily;
};

export interface ManagedToolsOptions {
  registry: ToolRegistry;
  /** Every activation creates fresh native scopes, including its own shell runner and job ownership. */
  host(binding: InstalledBinding, family: ToolFamily): NativeToolHost;
  /** Current verified installed approval and trust state. */
  current(binding: InstalledBinding): boolean;
  /** Host-reviewed reverse capabilities; the manifest alone cannot grant native authority. */
  grants(binding: InstalledBinding, manifest: JaiPluginManifest): ReadonlySet<string>;
  onQualifiedUse?: QualifiedToolUse;
}

export interface ManagedToolContribution extends InstalledToolRegistration {
  binding: InstalledBinding;
}
interface Generation {
  binding: InstalledBinding;
  manifest: JaiPluginManifest;
  family: ToolFamily;
  scopes: NativeToolScopes;
  granted: ReadonlySet<string>;
  active: boolean;
  retiring?: boolean;
  retirement?: Promise<void>;
  contribution?: ManagedToolContribution;
}

/** One registry survives plugin changes. Only the verified native families are composed here. */
export class ManagedTools {
  readonly #options: ManagedToolsOptions;
  readonly #generations = new Map<string, Generation>();
  #published: ManagedToolContribution[] = [];
  constructor(options: ManagedToolsOptions) {
    this.#options = options;
  }
  outbound(manifest: JaiPluginManifest) {
    return familyFor(manifest) ? TOOL_METHODS : new Map();
  }
  #generation(binding: InstalledBinding, manifest: JaiPluginManifest): Generation | undefined {
    const family = familyFor(manifest);
    if (!family) return undefined;
    if (
      binding.id !== manifest.id ||
      binding.version !== manifest.version ||
      !this.#options.current(binding)
    )
      throw denied();
    const prior = this.#generations.get(binding.principal);
    if (prior) {
      if (
        !exactBinding(prior.binding, binding) ||
        prior.retiring ||
        JSON.stringify(prior.manifest) !== JSON.stringify(manifest)
      )
        throw denied();
      return prior;
    }
    const declared = new Set(manifest.operations.map(({ id }) => id));
    const allowed = new Set(NATIVE_TOOL_FAMILIES[family].flatMap(servicesFor));
    if (family === "web") {
      allowed.add("search");
      allowed.add("read");
    }
    if ([...declared].some((name) => !allowed.has(name))) throw denied();
    const approved = this.#options.grants(binding, manifest);
    const granted = new Set(
      [...allowed].filter((name) => declared.has(name) && approved.has(name)),
    );
    const generation = {
      binding,
      manifest: structuredClone(manifest),
      family,
      scopes: new NativeToolScopes(this.#options.host(binding, family)),
      granted,
      active: false,
    };
    this.#generations.set(binding.principal, generation);
    return generation;
  }
  services(binding: InstalledBinding, manifest: JaiPluginManifest): ReadonlyMap<string, Service> {
    const generation = this.#generation(binding, manifest);
    if (!generation) return new Map();
    const services = new Map<string, Service>();
    for (const [name, service] of generation.scopes.services()) {
      if (!generation.granted.has(name)) continue;
      services.set(name, {
        ...service,
        allowed: (candidate, authority, args) =>
          this.#live(generation, candidate) &&
          this.#options.grants(candidate, generation.manifest).has(name) &&
          service.allowed(candidate, authority, args),
      });
    }
    return services;
  }
  #live(generation: Generation, binding: InstalledBinding): boolean {
    return (
      generation.active &&
      exactBinding(generation.binding, binding) &&
      this.#generations.get(binding.principal) === generation &&
      this.#options.current(binding)
    );
  }
  prepare(
    supervisor: PluginSupervisor,
    binding: InstalledBinding,
    manifest: JaiPluginManifest,
  ): ManagedToolContribution | undefined {
    const generation = this.#generation(binding, manifest);
    if (!generation) return undefined;
    if (generation.contribution) return generation.contribution;
    const plugin = createInstalledToolPlugin({
      supervisor,
      binding,
      family: generation.family,
      scopes: generation.scopes,
      allowedServices: generation.granted,
      onQualifiedUse: this.#options.onQualifiedUse,
      current: (candidate) =>
        this.#live(generation, candidate) &&
        [...generation.granted].every((name) =>
          this.#options.grants(candidate, generation.manifest).has(name),
        ),
    });
    const tag = `${plugin.id}@${plugin.version}`;
    const choices = generation.manifest.choices.filter((choice) => choice.kind === "tool");
    if (choices.length !== 1 || choices[0].tag !== tag) throw denied();
    const settings = generation.manifest.settings;
    const expected = plugin.settings ?? [];
    if (
      settings.length !== expected.length ||
      expected.some(
        (setting) =>
          !settings.some(
            (declaration) =>
              declaration.id === setting.id &&
              declaration.type === "secret" &&
              !declaration.packSettable,
          ),
      )
    )
      throw denied();
    generation.contribution = Object.freeze({
      binding,
      plugin,
      host: { workspaceRoot: generation.scopes.workspaceRoot, secret: () => undefined },
    });
    return generation.contribution;
  }
  /** Map a currently published engine binding back to its verified installed artifact. */
  ownerOf(tool: ToolBinding): InstalledBinding | undefined {
    const [provider] = this.#options.registry.providersOf([tool]);
    if (!provider) return undefined;
    const generation = [...this.#generations.values()].find(
      (entry) =>
        entry.family === provider.family &&
        entry.contribution &&
        `${entry.contribution.plugin.id}@${entry.contribution.plugin.version}` === provider.key &&
        this.#live(entry, entry.binding),
    );
    return generation?.binding;
  }

  /** Validate the complete contribution set before changing published generations, while Core admission is held. */
  async publish(contributions: readonly ManagedToolContribution[]): Promise<void> {
    const next = new Set<Generation>();
    for (const contribution of contributions) {
      const generation = this.#generations.get(contribution.binding.principal);
      if (
        !generation ||
        generation.retiring ||
        generation.contribution !== contribution ||
        !exactBinding(generation.binding, contribution.binding) ||
        !this.#options.current(contribution.binding)
      )
        throw denied();
      next.add(generation);
    }
    this.#options.registry.replaceInstalledPlugins(contributions);
    const retired = [...this.#generations.values()].filter((generation) => !next.has(generation));
    for (const generation of next) generation.active = true;
    this.#published = [...contributions];
    await this.#retire(retired);
  }
  /** Withdrawal fences every held snapshot synchronously, then stops scoped work and the native runner. */
  async withdraw(bindings: readonly InstalledBinding[]): Promise<void> {
    const retired = [...this.#generations.values()].filter((generation) =>
      bindings.some((binding) => exactBinding(binding, generation.binding)),
    );
    if (!retired.length) return;
    const next = this.#published.filter(
      (contribution) => !retired.some((generation) => generation.contribution === contribution),
    );
    this.#options.registry.replaceInstalledPlugins(next);
    this.#published = next;
    await this.#retire(retired);
  }
  async #retire(retired: readonly Generation[]): Promise<void> {
    for (const generation of retired) {
      generation.active = false;
      generation.retiring = true;
      if (generation.retirement) continue;
      generation.retirement = generation.scopes
        .retire(generation.binding)
        .then(() => {
          if (this.#generations.get(generation.binding.principal) === generation)
            this.#generations.delete(generation.binding.principal);
        })
        .catch((error) => {
          // A failed cleanup remains withdrawn and blocks a replacement using this lineage.
          generation.retirement = undefined;
          throw error;
        });
    }
    const results = await Promise.allSettled(retired.map((generation) => generation.retirement));
    const failures = results.filter((result) => result.status === "rejected");
    if (failures.length)
      throw new AggregateError(
        failures.map((result) => result.reason),
        "Native tool retirement failed",
      );
  }
  async close(): Promise<void> {
    await this.withdraw([...this.#generations.values()].map(({ binding }) => binding));
  }
}
