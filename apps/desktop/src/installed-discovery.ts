import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { ToolDiscoveryHost } from "@jai/engine/tools/discovery";
import type { ToolBinding, ToolRegistry, ToolImplementation } from "@jai/engine/tools/registry";
import type { InstalledBinding } from "@jai/plugin-host/supervisor";
import type {
  DiscoverySettings,
  DiscoveryChange,
  ToolOperation,
  ToolScope,
} from "@jai/plugin-api/tools";
import { federatedSearch } from "memory-retrieval";

const consumerName = "memory_search";
const identity = (tool: ToolBinding) => ({
  name: tool.definition.name,
  id: tool.id,
  version: tool.version,
});
const same = (a: InstalledBinding, b: InstalledBinding) =>
  a.principal === b.principal && a.sha256 === b.sha256 && a.id === b.id;
const publicWeb: Readonly<ToolScope> = Object.freeze({ account: "public-web" });
const token = (
  consumer: InstalledBinding,
  target: InstalledBinding,
  tool: ToolBinding,
  operation: ToolOperation,
) =>
  createHash("sha256")
    .update(
      JSON.stringify([
        consumer.principal,
        consumer.sha256,
        target.principal,
        target.sha256,
        identity(tool),
        operation,
      ]),
    )
    .digest("hex");

/** Preserve the installed Memory slot's local search. External evidence is invocation-only and bounded. */
export const installedMemorySearch: ToolImplementation = {
  id: "jai-workspace-memory-search",
  version: "1",
  contractVersion: "2",
  async execute(input, execution) {
    const local = await execution.memory!.searchMemory(input);
    if (!execution.tools || execution.signal.aborted) return local;
    const remaining =
      execution.resultChars === undefined
        ? undefined
        : execution.resultChars - local.content.length - 2;
    if (remaining !== undefined && remaining < 512) return local;
    const remote = await federatedSearch(input.query, {
      ...execution,
      resultChars: remaining,
      readResults: true,
    });
    if (remote.noSources || execution.signal.aborted || remote.isError) return local;
    return {
      ...local,
      content: `${local.content}\n\n${remote.content}`,
      record: `${local.record ?? "[Local memory search evidence omitted from tool history.]"}\n${remote.record}`,
    };
  },
};

type Candidate = {
  id: string;
  target: InstalledBinding;
  tool: ToolBinding;
  operation: ToolOperation;
};
type Active = Candidate & { consumer: ToolBinding; owner: InstalledBinding; revision: string };

/** Trusted desktop composition. Durable approvals identify exact consumer and provider artifacts, not display names. */
export class InstalledDiscovery {
  readonly host: ToolDiscoveryHost;
  readonly #origin = new AsyncLocalStorage<object>();
  readonly #db: DatabaseSync;
  readonly #registry: ToolRegistry;
  readonly #current: (binding: InstalledBinding) => boolean;
  readonly #ownerOf: (tool: ToolBinding) => InstalledBinding | undefined;
  readonly #snapshot: () => readonly ToolBinding[];
  readonly #grants = new Map<string, Active>();
  readonly #changingKeys = new Map<string, number>();
  #consumer: InstalledBinding | undefined;
  constructor(options: {
    db: DatabaseSync;
    registry: ToolRegistry;
    current(binding: InstalledBinding): boolean;
    ownerOf(tool: ToolBinding): InstalledBinding | undefined;
    snapshot(): readonly ToolBinding[];
  }) {
    this.#db = options.db;
    this.#registry = options.registry;
    this.#current = options.current;
    this.#ownerOf = options.ownerOf;
    this.#snapshot = options.snapshot;
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS installed_discovery_grants (
        id TEXT PRIMARY KEY,
        consumer TEXT NOT NULL,
        consumer_hash TEXT NOT NULL,
        target TEXT NOT NULL,
        target_hash TEXT NOT NULL,
        revision TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS installed_discovery_key_epochs (lineage TEXT PRIMARY KEY, revision TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS installed_discovery_audit (
        id INTEGER PRIMARY KEY,
        operation TEXT NOT NULL, outcome TEXT NOT NULL, duration REAL NOT NULL, count INTEGER NOT NULL
      );
    `);
    this.host = new ToolDiscoveryHost({
      origin: {
        current: () => this.#origin.getStore(),
        run: (value, fn) => this.#origin.run(value, fn),
      },
      audit: ({ operation, outcome, duration, count }) => {
        this.#db
          .prepare(
            "INSERT INTO installed_discovery_audit (operation,outcome,duration,count) VALUES (?,?,?,?)",
          )
          .run(operation, outcome, duration, count);
        this.#db.exec(
          "DELETE FROM installed_discovery_audit WHERE id <= (SELECT MAX(id) - 1000 FROM installed_discovery_audit)",
        );
      },
    });
  }
  #consumerTool() {
    return this.#snapshot().find((tool) => tool.definition.name === consumerName);
  }
  #candidates(owner: InstalledBinding) {
    return this.#snapshot().flatMap((tool): Candidate[] => {
      const target = this.#ownerOf(tool);
      if (!target || !this.#current(target) || same(target, owner)) return [];
      return (["search", "read"] as const)
        .filter((operation) => tool.provides?.[operation])
        .map((operation) => ({
          id: token(owner, target, tool, operation),
          target,
          tool,
          operation,
        }));
    });
  }
  #activeOwner(lineage?: string, hash?: string) {
    const owner = this.#consumer;
    return owner &&
      this.#current(owner) &&
      (lineage === undefined || owner.principal === lineage) &&
      (hash === undefined || owner.sha256 === hash)
      ? owner
      : undefined;
  }
  settings(lineage: string, hash: string): DiscoverySettings {
    const owner = this.#activeOwner(lineage, hash);
    if (!owner) return { active: false, sources: [] };
    return {
      active: true,
      sources: this.#candidates(owner).map((candidate) => ({
        id: candidate.id,
        pluginId: candidate.target.id,
        name: candidate.tool.definition.name,
        operation: candidate.operation,
        enabled: this.#grants.has(candidate.id),
      })),
    };
  }
  /** Deny native access immediately, including work already waiting at an asynchronous boundary. */
  suspend() {
    for (const grant of this.#grants.values())
      void this.host.revoke({
        consumer: identity(grant.consumer),
        target: identity(grant.tool),
        operation: grant.operation,
      });
    this.#grants.clear();
  }
  withdraw(bindings: readonly InstalledBinding[]) {
    this.suspend();
    this.revokeArtifacts(
      bindings.map((binding) => ({ lineage: binding.principal, sha256: binding.sha256 })),
    );
  }
  revokeArtifacts(artifacts: readonly { lineage: string; sha256: string }[]) {
    if (!artifacts.length) return;
    this.suspend();
    const remove = this.#db.prepare(
      "DELETE FROM installed_discovery_grants WHERE (consumer=? AND consumer_hash=?) OR (target=? AND target_hash=?)",
    );
    for (const artifact of artifacts)
      remove.run(artifact.lineage, artifact.sha256, artifact.lineage, artifact.sha256);
  }
  async publish(owner: InstalledBinding | undefined) {
    this.suspend();
    // An old turn must never discover sources under a newly selected Memory plugin, even if its tool tag is unchanged.
    if (this.#consumer !== owner)
      this.#registry.replaceHostTool(consumerName, installedMemorySearch);
    this.#consumer = owner;
    if (!owner || !this.#current(owner)) return;
    for (const candidate of this.#candidates(owner)) {
      const row = this.#db
        .prepare("SELECT revision FROM installed_discovery_grants WHERE id=?")
        .get(candidate.id);
      if (row) await this.#enable(owner, candidate, String(row.revision));
    }
  }
  async #enable(owner: InstalledBinding, candidate: Candidate, revision: string) {
    const consumer = this.#consumerTool();
    if (!consumer) throw Error("Memory search is unavailable");
    const result = await this.host.grant(
      {
        consumer: identity(consumer),
        target: identity(candidate.tool),
        operation: candidate.operation,
        scope: publicWeb,
      },
      this.#snapshot(),
    );
    if (result.status !== "ok") throw Error("Source grant unavailable");
    this.#grants.set(candidate.id, { ...candidate, owner, consumer, revision });
  }
  async change(input: DiscoveryChange) {
    const owner = this.#activeOwner(input.lineage, input.hash);
    if (!owner) throw Error("Memory plugin changed");
    const candidate = this.#candidates(owner).find(({ id }) => id === input.source);
    if (!candidate) throw Error("Search source changed");
    if (input.enabled) {
      if (this.#grants.has(candidate.id)) return this.settings(input.lineage, input.hash);
      const revision = randomUUID();
      await this.#enable(owner, candidate, revision);
      try {
        this.#db
          .prepare("INSERT OR REPLACE INTO installed_discovery_grants VALUES (?,?,?,?,?,?)")
          .run(
            candidate.id,
            owner.principal,
            owner.sha256,
            candidate.target.principal,
            candidate.target.sha256,
            revision,
          );
      } catch (error) {
        this.suspend();
        throw error;
      }
    } else {
      this.#db.prepare("DELETE FROM installed_discovery_grants WHERE id=?").run(candidate.id);
      const grant = this.#grants.get(candidate.id);
      if (grant) {
        this.#grants.delete(candidate.id);
        await this.host.revoke({
          consumer: identity(grant.consumer),
          target: identity(grant.tool),
          operation: grant.operation,
        });
      }
    }
    return this.settings(input.lineage, input.hash);
  }
  /** Independent source access: no grant even with a configured key, no scope supplied by the consumer. */
  webAccess(binding: InstalledBinding, operation: ToolOperation, scope: Readonly<ToolScope>) {
    if (
      binding.id !== "jai/web" ||
      scope.account !== publicWeb.account ||
      scope.workspace !== undefined ||
      this.#changingKeys.has(binding.principal) ||
      !this.#current(binding)
    )
      return null;
    const grant = [...this.#grants.values()].find(
      (candidate) =>
        same(candidate.target, binding) &&
        candidate.operation === operation &&
        candidate.owner === this.#activeOwner() &&
        this.#snapshot().includes(candidate.tool),
    );
    if (
      !grant ||
      !this.#db
        .prepare("SELECT 1 FROM installed_discovery_grants WHERE id=? AND revision=?")
        .get(grant.id, grant.revision)
    )
      return null;
    const keyEpoch =
      this.#db
        .prepare("SELECT revision FROM installed_discovery_key_epochs WHERE lineage=?")
        .get(binding.principal)?.revision ?? "initial";
    return { revision: `${grant.revision}:${keyEpoch}` };
  }
  beginKeyChange(binding: InstalledBinding) {
    const lineage = binding.principal;
    this.#db
      .prepare("INSERT OR REPLACE INTO installed_discovery_key_epochs VALUES (?,?)")
      .run(lineage, randomUUID());
    this.#changingKeys.set(lineage, (this.#changingKeys.get(lineage) ?? 0) + 1);
    return () => {
      const count = this.#changingKeys.get(lineage) ?? 1;
      if (count <= 1) this.#changingKeys.delete(lineage);
      else this.#changingKeys.set(lineage, count - 1);
    };
  }
}
