import { randomUUID, type KeyObject } from "node:crypto";
import { chmodSync, existsSync, lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  CatalogEntry,
  JaiPluginManifest,
  PluginPack,
  PublisherIdentity,
  SettingValue,
  SignedDocument,
  OfflineMarketplaceProof,
} from "@jai/plugin-api/marketplace";
import type { MigrationBackup, MigrationReceipt, DataInventory } from "./data-backup.ts";
import type { TrustState } from "./trust.ts";
import { acceptDelegation, acceptIndex, acceptRevocations, trustRevision } from "./trust.ts";
import { acceptMarketplaceMetadata } from "./verify.ts";

export interface InstalledVersion {
  version: string;
  sha256: string;
  manifest: JaiPluginManifest;
  entry?: CatalogEntry;
  publisherProof?: string; // detached proof, canonical base64
  /** Earlier publisher key IDs carried forward only through verified continuity for this artifact lineage. */
  publisherAnchors?: string[];
  source: "marketplace" | "local-copy" | "local-link";
  /** A linked source is never deleted. Managed content is located by lineage and hash. */
  linkedSource?: string;
  installedAt: number;
  inventory: StagedVersion["inventory"];
}
export interface PluginLineage {
  lineage: string;
  id: string;
  identity: PublisherIdentity | null;
  current: InstalledVersion | null;
  previous: InstalledVersion | null;
  desired: "on" | "off";
  status: "active" | "inactive" | "revoked" | "unavailable" | "quarantined" | "recovery";
  owners: string[]; // "user" and pack instance IDs
  approvalHash: string | null;
  retained: boolean;
}
export interface InstalledPack {
  key: string;
  pack: PluginPack;
  status: "installed" | "changed" | "withdrawn";
  entry?: CatalogEntry;
  publisherProof?: string;
  /** Retain provenance so a later pack operation cannot overwrite a manual edit. */
  baseline: Record<string, SettingValue | null>;
  prior: Record<string, SettingValue | null>;
}
export interface InstalledState {
  revision: number;
  lineages: PluginLineage[];
  packs: InstalledPack[];
  rollback?: {
    prior: { lineages: PluginLineage[]; packs: InstalledPack[] };
    settings: SettingsChange[];
    waiting: string[];
    expectedRevision: number;
    migrations?: MigrationReceipt[];
  };
}
/** Version files referenced by both the current state and any pending rollback snapshot. */
export function referencedVersions(state: InstalledState) {
  const references = new Map<string, { lineage: string; version: InstalledVersion }>();
  for (const lineage of [...state.lineages, ...(state.rollback?.prior.lineages ?? [])]) {
    for (const version of [lineage.current, lineage.previous]) {
      if (!version) continue;
      const key = `${lineage.lineage}:${version.sha256}`;
      const prior = references.get(key);
      if (prior && JSON.stringify(prior.version) !== JSON.stringify(version))
        throw new Error("Conflicting metadata for retained version");
      references.set(key, { lineage: lineage.lineage, version });
    }
  }
  return references;
}
export function retiredVersions(old: InstalledState, next: InstalledState) {
  const retained = referencedVersions(next);
  return [...referencedVersions(old)]
    .filter(([key]) => !retained.has(key))
    .map(([, { lineage, version }]) => ({ lineage, sha256: version.sha256 }));
}
export interface MarketplacePollState {
  indexCheckedAt: number | null;
  revocationsCheckedAt: number | null;
  observed: Record<string, number>;
}
export interface DurableSettings {
  revision: string;
  values: Record<string, SettingValue | null>;
}
export interface SettingsChange {
  key: string;
  before: SettingValue | null;
  after: SettingValue | null;
}
export interface StagedVersion {
  lineage: string;
  sha256: string;
  manifest: JaiPluginManifest;
  /** A generated name inside .incoming. Never a path supplied by a plugin. */
  incoming: string;
  created: boolean;
  inventory: { path: string; sha256: string; size: number }[];
}
export interface InstallJournal {
  id: string;
  phase: "intent" | "staged" | "renamed" | "settings" | "committed" | "effects";
  trustRevision: string;
  old: InstalledState;
  next: InstalledState;
  oldSettings: DurableSettings;
  settings: SettingsChange[];
  staged: StagedVersion[];
  retire: { lineage: string; sha256: string }[];
  committedSettings?: DurableSettings;
  effects?: string[];
  completedEffects?: string[];
  migrations?: {
    lineage: string;
    fromSha256: string;
    toSha256: string;
    backup?: MigrationBackup;
    after?: DataInventory;
  }[];
  restoredMigrations?: MigrationReceipt[];
  recoveryError?: string;
  notified?: boolean;
}

export function emptyInstalledState(): InstalledState {
  return { revision: 0, lineages: [], packs: [] };
}

export function newLineage(): string {
  return randomUUID();
}

function decode<T>(row: unknown): T {
  if (!row || typeof row !== "object" || !("value" in row) || typeof row.value !== "string")
    throw new Error("Missing or damaged ledger record");
  return JSON.parse(row.value) as T;
}

function checkPrivateDirectory(directory: string) {
  const info = lstatSync(directory);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    info.mode & 0o077 ||
    info.uid !== process.getuid?.() ||
    realpathSync(directory) !== directory
  )
    throw new Error("Expected private canonical profile directory");
}

/**
 * A separate SQLite locking file holds an exclusive writer lock until close or process death.
 * The ledger DB remains independently transactional, including while awaiting host effects.
 */
export class InstalledLedger {
  private readonly db: DatabaseSync;
  private readonly lock: DatabaseSync;
  readonly profile: string;

  constructor(profile: string, initialTrust?: TrustState) {
    checkPrivateDirectory(profile);
    this.profile = profile;
    const lockFile = join(profile, "installed.lock.sqlite");
    const dbFile = join(profile, "installed.sqlite");
    for (const path of [lockFile, dbFile]) {
      let info;
      try {
        info = lstatSync(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      if (info) {
        if (
          !info.isFile() ||
          info.isSymbolicLink() ||
          info.nlink !== 1 ||
          info.uid !== process.getuid?.()
        )
          throw new Error("Unsafe ledger file");
      }
    }
    this.lock = new DatabaseSync(lockFile);
    try {
      chmodSync(lockFile, 0o600);
      this.lock.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE");
    } catch (error) {
      this.lock.close();
      throw new Error("Profile already has an installer writer", { cause: error });
    }
    let opened: DatabaseSync | undefined;
    try {
      const exists = existsSync(dbFile);
      if (!exists && (!initialTrust || existsSync(join(profile, "plugins"))))
        throw new Error("Trust state missing; explicit first initialization required");
      opened = new DatabaseSync(dbFile);
      this.db = opened;
      chmodSync(dbFile, 0o600);
      this.db.exec(
        "PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA fullfsync=ON; PRAGMA busy_timeout=0;",
      );
      if (!exists) {
        this.transaction(() => {
          this.db.exec(`
            CREATE TABLE installed (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);
            CREATE TABLE trust (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);
            CREATE TABLE journal (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);
            CREATE TABLE marketplace_poll (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);
            PRAGMA user_version=1;
          `);
          this.db
            .prepare("INSERT INTO installed VALUES (1, ?)")
            .run(JSON.stringify(emptyInstalledState()));
          this.db.prepare("INSERT INTO trust VALUES (1, ?)").run(JSON.stringify(initialTrust));
          this.db
            .prepare("INSERT INTO marketplace_poll VALUES (1, ?)")
            .run(
              JSON.stringify({ indexCheckedAt: null, revocationsCheckedAt: null, observed: {} }),
            );
        });
      }
      const schema = this.db.prepare("PRAGMA user_version").get()?.user_version;
      if (schema !== 1) throw new Error("Unsupported installed ledger version");
      // Validate that this is an intact initialized ledger. Never recreate missing trust on repair.
      this.read();
      const trusted = this.trust();
      if (initialTrust && initialTrust.root !== trusted.root)
        throw new Error("Profile trust root mismatch");
    } catch (error) {
      opened?.close();
      this.lock.close();
      throw error;
    }
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  read(): InstalledState {
    return decode(this.db.prepare("SELECT value FROM installed WHERE id=1").get());
  }

  trust(): TrustState {
    return decode(this.db.prepare("SELECT value FROM trust WHERE id=1").get());
  }

  /** Called only with state produced by the signed trust acceptance functions. */
  private acceptTrust(expected: string, next: TrustState): void {
    this.transaction(() => {
      const current = this.trust();
      if (
        trustRevision(current) !== expected ||
        current.root !== next.root ||
        current.epoch > next.epoch
      )
        throw new Error("Ledger trust revision changed");
      this.db.prepare("UPDATE trust SET value=? WHERE id=1").run(JSON.stringify(next));
    });
  }

  /** Accept one fully signed offline metadata snapshot atomically against its reviewed high-water mark. */
  acceptMarketplace(
    root: KeyObject,
    proof: Omit<OfflineMarketplaceProof, "publisherProof">,
    now: number,
    expected: string,
  ) {
    const previous = this.trust();
    if (trustRevision(previous) !== expected) throw new Error("Ledger trust revision changed");
    const accepted = acceptMarketplaceMetadata(root, previous, proof, now);
    this.acceptTrust(expected, accepted.state);
    return accepted.index;
  }

  acceptDelegation(root: KeyObject, document: SignedDocument, now: number) {
    const previous = this.trust();
    const accepted = acceptDelegation(root, previous, document, now);
    this.acceptTrust(trustRevision(previous), accepted.state);
    return accepted.delegation;
  }

  acceptRevocations(
    root: KeyObject,
    delegation: SignedDocument,
    document: SignedDocument,
    now: number,
  ) {
    const previous = this.trust();
    const accepted = acceptRevocations(root, previous, delegation, document, now);
    this.acceptTrust(trustRevision(previous), accepted.state);
    return accepted.revocations;
  }

  acceptIndex(root: KeyObject, delegation: SignedDocument, document: SignedDocument, now: number) {
    const previous = this.trust();
    const accepted = acceptIndex(root, previous, delegation, document, now);
    this.acceptTrust(trustRevision(previous), accepted.state);
    return accepted.index;
  }

  pollState(): MarketplacePollState {
    return decode(this.db.prepare("SELECT value FROM marketplace_poll WHERE id=1").get());
  }

  writePollState(value: MarketplacePollState): void {
    this.transaction(() => {
      this.db.prepare("UPDATE marketplace_poll SET value=? WHERE id=1").run(JSON.stringify(value));
    });
  }

  journal(): InstallJournal | null {
    const row = this.db.prepare("SELECT value FROM journal WHERE id=1").get();
    return row ? decode(row) : null;
  }

  begin(journal: InstallJournal): void {
    this.transaction(() => {
      if (
        this.journal() ||
        this.read().revision !== journal.old.revision ||
        journal.next.revision !== journal.old.revision + 1 ||
        trustRevision(this.trust()) !== journal.trustRevision ||
        journal.phase !== "intent"
      )
        throw new Error("Install preparation is stale or recovery is pending");
      this.db.prepare("INSERT INTO journal VALUES (1, ?)").run(JSON.stringify(journal));
    });
  }

  writeJournal(journal: InstallJournal): void {
    this.transaction(() => {
      if (this.journal()?.id !== journal.id) throw new Error("Journal operation changed");
      this.db.prepare("UPDATE journal SET value=? WHERE id=1").run(JSON.stringify(journal));
    });
  }

  commit(journal: InstallJournal): void {
    this.transaction(() => {
      if (
        journal.phase !== "settings" ||
        !journal.committedSettings ||
        this.journal()?.id !== journal.id ||
        this.read().revision !== journal.old.revision ||
        trustRevision(this.trust()) !== journal.trustRevision
      )
        throw new Error("Install commit cannot prove expected state");
      this.db.prepare("UPDATE installed SET value=? WHERE id=1").run(JSON.stringify(journal.next));
      this.db
        .prepare("UPDATE journal SET value=? WHERE id=1")
        .run(JSON.stringify({ ...journal, phase: "committed" }));
    });
  }

  clear(id: string): void {
    this.transaction(() => {
      if (this.journal()?.id !== id) throw new Error("Journal operation changed");
      this.db.exec("DELETE FROM journal");
    });
  }

  close(): void {
    this.db.close();
    this.lock.close();
  }
}
