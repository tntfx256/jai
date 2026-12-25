import type { ChatEngine, ChatEngineOptions } from "@jai/engine";
import type { ProviderEntry, Transport } from "@jai/engine/provider-transport";
import { sourceNames, type JaiPluginManifest, type SlotKind } from "@jai/plugin-api/marketplace";
import type { InstalledState, DurableSettings } from "@jai/plugin-store/ledger";
import type { InstalledBinding } from "./supervisor.ts";
import type { ManagedTools, ManagedToolContribution } from "./managed-tools.ts";

type SlotPools = {
  context: NonNullable<ChatEngineOptions["contextSlots"]>;
  router: NonNullable<ChatEngineOptions["routers"]>;
  memory: NonNullable<ChatEngineOptions["memorySlots"]>;
  skills: NonNullable<ChatEngineOptions["skillSlots"]>;
  logs: NonNullable<ChatEngineOptions["loggerSlots"]>;
  instructions: NonNullable<ChatEngineOptions["instructionSlots"]>;
};
type PrepareContribution = (
  binding: InstalledBinding,
  manifest: JaiPluginManifest,
) => Promise<PluginContribution>;

export interface PluginContribution {
  slots?: Partial<SlotPools>;
  providers?: readonly ProviderEntry[];
  tool?: ManagedToolContribution;
  planner?: NonNullable<ChatEngineOptions["planner"]>;
}
const kinds = ["context", "router", "memory", "skills", "logs", "instructions"] as const;

/** Publishes only choices for verified, activated lineages. The caller builds host-reviewed adapters. */
export class CorePluginRegistry {
  readonly #engine: ChatEngine;
  readonly #transport: Transport;
  readonly #prepare: PrepareContribution;
  readonly #tools?: ManagedTools;
  readonly #onUnavailable: (binding: InstalledBinding, error: unknown) => void | Promise<void>;
  #cached = new Map<string, { hash: string; contribution: PluginContribution }>();

  constructor(
    engine: ChatEngine,
    transport: Transport,
    prepare: PrepareContribution,
    onUnavailable: (binding: InstalledBinding, error: unknown) => void | Promise<void> = () => {},
    tools?: ManagedTools,
  ) {
    this.#engine = engine;
    this.#transport = transport;
    this.#prepare = prepare;
    this.#onUnavailable = onUnavailable;
    this.#tools = tools;
  }

  async publish(
    state: InstalledState,
    settings: DurableSettings,
    ready: readonly InstalledBinding[],
  ) {
    const pools: SlotPools = {
      context: {},
      router: {},
      memory: {},
      skills: {},
      logs: {},
      instructions: {},
    };
    const declared = new Map<SlotKind, Map<string, string>>(kinds.map((kind) => [kind, new Map()]));
    const providers: ProviderEntry[] = [];
    const tools: ManagedToolContribution[] = [];
    let planner: PluginContribution["planner"];
    const cached = new Map<string, { hash: string; contribution: PluginContribution }>();
    const providerIds = new Set<string>();
    for (const binding of ready) {
      try {
        const lineage = state.lineages.find((item) => item.lineage === binding.principal);
        const version = lineage?.current;
        if (
          lineage?.desired !== "on" ||
          lineage.id !== binding.id ||
          version?.sha256 !== binding.sha256 ||
          version.version !== binding.version ||
          lineage.approvalHash !== binding.sha256
        )
          throw new Error("Ready plugin does not match its installed approval");
        const old = this.#cached.get(binding.principal);
        const contribution =
          old?.hash === binding.sha256
            ? old.contribution
            : await this.#prepare(binding, version.manifest);
        // Validate the entire contribution before publishing any of its capabilities.
        for (const kind of kinds) {
          for (const tag of Object.keys(contribution.slots?.[kind] ?? {})) {
            if (
              tag === "none@1" ||
              !version.manifest.choices.some((claim) => claim.kind === kind && claim.tag === tag) ||
              Object.hasOwn(pools[kind], tag)
            )
              throw new Error(`Invalid or conflicting ${kind} claim`);
          }
        }
        if (
          contribution.tool &&
          (!this.#tools ||
            !version.manifest.kinds.includes("tool") ||
            contribution.tool.binding !== binding)
        )
          throw new Error("Tool contribution does not match its verified claim");
        if (contribution.planner && (planner || !version.manifest.kinds.includes("organizer")))
          throw new Error("Conflicting or undeclared organizer claim");
        const candidateProviders = contribution.providers ?? [];
        const ids = candidateProviders.flatMap((provider) => [...provider.ids]);
        if (new Set(ids).size !== ids.length || ids.some((id) => providerIds.has(id)))
          throw new Error("Conflicting provider claims");
        for (const provider of candidateProviders) {
          if (
            !version.manifest.kinds.includes("provider") ||
            !provider.ids.length ||
            provider.ids.some((id) => !sourceNames(version.manifest).providers.includes(id))
          )
            throw new Error("Provider contribution does not match its verified claims");
        }
        for (const kind of kinds) {
          const slots = contribution.slots?.[kind] ?? {};
          for (const tag of Object.keys(slots))
            declared.get(kind)!.set(`${binding.principal}:${tag}`, tag);
          Object.assign(pools[kind], slots);
        }
        for (const id of ids) providerIds.add(id);
        providers.push(...candidateProviders);
        if (contribution.tool) tools.push(contribution.tool);
        if (contribution.planner) planner = contribution.planner;
        cached.set(binding.principal, { hash: binding.sha256, contribution });
      } catch (error) {
        await this.#onUnavailable(binding, error);
      }
    }
    const selected = (kind: SlotKind) => {
      const value = settings.values[`choice:${kind}`];
      return typeof value === "string" ? (declared.get(kind)?.get(value) ?? null) : null;
    };
    await this.#tools?.publish(tools);
    this.#transport.replaceProviders(providers);
    this.#engine.publishPluginSlots(
      {
        contextSlots: pools.context,
        routers: pools.router,
        memorySlots: pools.memory,
        skillSlots: pools.skills,
        loggerSlots: pools.logs,
        instructionSlots: pools.instructions,
      },
      {
        context: selected("context"),
        router: selected("router"),
        memory: selected("memory"),
        skills: selected("skills"),
        logger: selected("logs"),
        instructions: selected("instructions"),
      },
      planner,
    );
    this.#cached = cached;
  }
}
