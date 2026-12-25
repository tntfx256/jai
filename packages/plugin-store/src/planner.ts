import type { KeyObject } from "node:crypto";
import { realpath } from "node:fs/promises";
import semver from "semver";
import type {
  CatalogEntry,
  OfflineMarketplaceProof,
  PluginPack,
} from "@jai/plugin-api/marketplace";
import { sourceNames } from "@jai/plugin-api/marketplace";
import { settingAccepts } from "@jai/plugin-api/settings";
import { ARCHIVE_LIMIT, buildPlugin, inspectPlugin, readPluginFolder } from "./archive.ts";
import { digest } from "./json.ts";
import {
  newLineage,
  retiredVersions,
  type DurableSettings,
  type InstalledState,
  type InstalledVersion,
  type PluginLineage,
  type SettingsChange,
} from "./ledger.ts";
import type { InstallPlan } from "./lifecycle.ts";
import type { AdmissionOptions } from "./manifest.ts";
import { parsePack, sameIdentity, validatePackMembers } from "./pack.ts";
import { ed25519PublisherVerifier } from "./publisher.ts";
import { assertLocalArtifact, assertNotRevoked, trustRevision, type TrustState } from "./trust.ts";
import { verifyMarketplaceArtifact } from "./verify.ts";

interface MarketplaceInput {
  source: "marketplace";
  bytes: Uint8Array;
  id: string;
  version: string;
  proof: OfflineMarketplaceProof;
  continuity?: Uint8Array;
  /** Explicit approval of a previously revoked member hash in a pack. */
  reapprove?: boolean;
}
interface LocalInput {
  source: "local-copy" | "local-link";
  bytes: Uint8Array;
  linkedSource?: string;
  /** Explicitly confirmed local lineage. Assumed identity based on an ID alone is forbidden. */
  reuseLineage?: string;
  reapprove?: boolean;
}
type PluginInput = MarketplaceInput | LocalInput;

interface PrepareContext {
  installed: InstalledState;
  trust: TrustState;
  settings: DurableSettings;
  root: KeyObject;
  now: number;
  admission: AdmissionOptions;
}
interface PackInput {
  bytes: Uint8Array;
  proof?: OfflineMarketplaceProof;
  continuity?: Uint8Array;
}

/** A preparation can discover an exact conflicting lineage before presenting the replacement review. */
export class ReplacementRequired extends Error {
  readonly lineage: string;
  constructor(lineage: string) {
    super("Explicit publisher/local replacement required");
    this.lineage = lineage;
  }
}

function removeOwner(lineage: PluginLineage, owner: string) {
  lineage.owners = lineage.owners.filter((item) => item !== owner);
  if (!lineage.owners.length) {
    lineage.current = null;
    lineage.previous = null;
    lineage.approvalHash = null;
    lineage.desired = "off";
    lineage.status = "inactive";
    lineage.retained = true;
  }
}

type ExistingContext = Pick<PrepareContext, "installed" | "trust" | "settings">;

function basePlan(context: ExistingContext): InstallPlan {
  return {
    oldRevision: context.installed.revision,
    trustRevision: trustRevision(context.trust),
    oldSettings: structuredClone(context.settings),
    next: { ...structuredClone(context.installed), revision: context.installed.revision + 1 },
    settings: [],
    artifacts: [],
    retire: [],
  };
}

function change(plan: InstallPlan, key: string, after: SettingsChange["after"]) {
  const before = plan.oldSettings.values[key] ?? null;
  const previous = plan.settings.find((item) => item.key === key);
  if (previous) previous.after = after;
  else if (before !== after) plan.settings.push({ key, before, after });
}

function currentLineage(plan: InstallPlan, id: string) {
  const matches = plan.next.lineages.filter((lineage) => lineage.id === id && lineage.current);
  if (matches.length > 1) throw new Error("Conflicting installed lineages");
  return matches[0];
}

async function verifyPlugin(
  context: PrepareContext,
  input: PluginInput,
): Promise<InstalledVersion> {
  if (input.source === "marketplace") {
    const verified = await verifyMarketplaceArtifact(
      context.root,
      context.trust,
      input.proof,
      { id: input.id, version: input.version, kind: "plugin" },
      input.bytes,
      context.now,
      context.admission,
    );
    if (verified.kind !== "plugin") throw new Error("Expected independently verified plugin");
    return {
      version: verified.entry.version,
      sha256: verified.entry.sha256,
      manifest: verified.manifest,
      inventory: verified.inventory,
      entry: verified.entry,
      publisherProof: Buffer.from(input.proof.publisherProof).toString("base64"),
      source: "marketplace",
      installedAt: context.now,
    };
  }
  const verified = await inspectPlugin(input.bytes, context.admission);
  if (!verified.compatible) throw new Error("Local plugin API is incompatible");
  if (input.source === "local-link" && !input.linkedSource)
    throw new Error("Linked source required");
  assertLocalArtifact(
    context.trust,
    verified.manifest.id,
    verified.manifest.version,
    verified.sha256,
  );
  return {
    version: verified.manifest.version,
    sha256: verified.sha256,
    manifest: verified.manifest,
    inventory: verified.inventory,
    source: input.source,
    linkedSource: input.linkedSource,
    installedAt: context.now,
  };
}

async function installMember(
  context: PrepareContext,
  plan: InstallPlan,
  input: PluginInput,
  artifact: InstalledVersion,
  owner: string,
  replacements: ReadonlySet<string>,
) {
  const active = currentLineage(plan, artifact.manifest.id);
  const identity = artifact.entry?.identity ?? null;
  let lineage: PluginLineage | undefined;
  if (identity) {
    lineage = plan.next.lineages.find(
      (item) =>
        item.retained &&
        item.id === artifact.manifest.id &&
        item.identity &&
        sameIdentity(item.identity, identity),
    );
    if (
      !lineage &&
      active?.identity &&
      input.source === "marketplace" &&
      input.continuity &&
      artifact.entry
    ) {
      const previous = active.current!.entry!;
      // A revoked prior key or publisher cannot authorize continuity.
      assertNotRevoked(context.trust, {
        ...previous,
        version: artifact.version,
        sha256: artifact.sha256,
      });
      await ed25519PublisherVerifier.verifyContinuity(
        active.identity,
        identity,
        artifact.entry,
        input.continuity,
      );
      lineage = active;
    }
  } else if (input.source !== "marketplace" && input.reuseLineage) {
    lineage = plan.next.lineages.find(
      (item) =>
        item.retained &&
        item.lineage === input.reuseLineage &&
        item.id === artifact.manifest.id &&
        item.identity === null,
    );
    if (!lineage) throw new Error("Unknown local lineage");
    if (
      lineage.current &&
      (lineage.current.source !== input.source ||
        lineage.current.linkedSource !== artifact.linkedSource)
    )
      throw new Error("Local lineage source changed");
  }
  if (active && lineage?.lineage !== active.lineage) {
    if (!replacements.has(active.lineage)) throw new ReplacementRequired(active.lineage);
    for (const owner of active.owners) {
      removeOwner(active, owner);
      const pack = plan.next.packs.find((item) => item.key === owner);
      if (pack) pack.status = "changed";
    }
  }
  if (!lineage) {
    lineage = {
      lineage: newLineage(),
      id: artifact.manifest.id,
      identity,
      current: null,
      previous: null,
      desired: "on",
      status: "inactive",
      approvalHash: null,
      owners: [],
      retained: true,
    };
    plan.next.lineages.push(lineage);
  }
  if (!lineage.owners.includes(owner)) lineage.owners.push(owner);
  const current = lineage.current;
  if (current && semver.gt(current.version, artifact.version)) {
    if (owner === "user") throw new Error("Downgrade requires explicit rollback");
    return { lineage, changed: true };
  }
  if (current?.sha256 === artifact.sha256) {
    const missing = lineage.approvalHash !== artifact.sha256;
    if ((owner === "user" && !selectable(lineage)) || (missing && input.reapprove)) {
      lineage.approvalHash = artifact.sha256;
      lineage.desired = "on";
      lineage.status = "inactive";
    }
    return { lineage, changed: !selectable(lineage) };
  }
  if (current && current.version === artifact.version && artifact.source === "marketplace")
    throw new Error("Immutable package version changed");
  if (lineage.previous) throw new Error("Complete or roll back the previous update first");

  const manuallyOff = owner !== "user" && current && lineage.desired === "off";
  if (manuallyOff && artifact.manifest.migrations.includes(current.version))
    throw new Error("Enable the plugin before an update requiring a reversible data migration");
  if (identity && current?.entry && lineage.identity) {
    const priorKey = current.entry.identity.keyId;
    const anchors = new Set(current.publisherAnchors ?? []);
    if (priorKey !== identity.keyId) anchors.add(priorKey);
    if (anchors.size) artifact.publisherAnchors = [...anchors];
  }
  lineage.identity = identity;
  lineage.previous = current;
  lineage.current = artifact;
  lineage.approvalHash = artifact.sha256;
  lineage.desired = manuallyOff ? "off" : "on";
  lineage.status = "inactive";
  if (current) {
    for (const pack of plan.next.packs) {
      if (
        pack.key !== owner &&
        lineage.owners.includes(pack.key) &&
        pack.status !== "withdrawn" &&
        pack.pack.members.some(
          (member) => member.id === lineage.id && member.sha256 !== artifact.sha256,
        )
      )
        pack.status = "changed";
    }
  }
  plan.artifacts.push({
    lineage: lineage.lineage,
    bytes: Buffer.from(input.bytes),
    sha256: artifact.sha256,
  });
  return { lineage, changed: Boolean(manuallyOff) };
}

/** The result contains the precise declarations, settings diff and immutable hashes to show in the consent sheet. */
export async function prepareInstallation(
  context: PrepareContext,
  inputs: readonly PluginInput[],
  packInput?: PackInput,
  replacements = new Set<string>(),
): Promise<InstallPlan> {
  const plan = basePlan(context);
  reconcileRollback(context, plan);
  if (
    inputs.length > 128 ||
    inputs.some((input) => input.bytes.length > ARCHIVE_LIMIT) ||
    inputs.reduce((total, input) => total + input.bytes.length, 0) > 256 * 1024 * 1024
  )
    throw new Error("Install batch exceeds package limits");
  const snapshots = inputs.map((input) => ({ ...input, bytes: Buffer.from(input.bytes) }));
  const versions: InstalledVersion[] = [];
  for (const input of snapshots) versions.push(await verifyPlugin(context, input));
  if (new Set(versions.map((item) => item.manifest.id)).size !== versions.length)
    throw new Error("Duplicate plugin IDs");
  let pack: PluginPack | undefined;
  let packEntry: CatalogEntry | undefined;
  let packSha256: string | undefined;
  let oldPack = undefined as InstalledState["packs"][number] | undefined;
  let packAnchors: string[] | undefined;
  let owner = "user";
  if (packInput) {
    const bytes = Buffer.from(packInput.bytes);
    packSha256 = digest(bytes);
    pack = parsePack(bytes);
    if (pack.source === "marketplace") {
      if (!packInput.proof) throw new Error("Marketplace pack proof required");
      const verified = await verifyMarketplaceArtifact(
        context.root,
        context.trust,
        packInput.proof,
        { id: pack.id, version: pack.version, kind: "pack" },
        bytes,
        context.now,
        context.admission,
      );
      if (verified.kind !== "pack") throw new Error("Expected verified pack");
      packEntry = verified.entry;
    } else if (packInput.proof) throw new Error("Personal pack cannot claim Marketplace proof");
    if (versions.some((version) => !version.entry))
      throw new Error("Pack cannot contain local plugins");
    validatePackMembers(
      pack,
      versions.map((version) => ({ entry: version.entry!, manifest: version.manifest })),
    );
    oldPack = plan.next.packs.find((item) => item.pack.id === pack!.id);
    if (oldPack && oldPack.pack.source !== pack.source)
      throw new Error("Pack publisher changed; remove explicitly before reinstall");
    if (oldPack?.entry && packEntry) {
      packAnchors = oldPack.publisherAnchors;
      if (!sameIdentity(oldPack.entry.identity, packEntry.identity)) {
        if (!packInput.continuity)
          throw new Error("Pack publisher changed; remove explicitly before reinstall");
        assertNotRevoked(context.trust, oldPack.entry);
        await ed25519PublisherVerifier.verifyContinuity(
          oldPack.entry.identity,
          packEntry.identity,
          packEntry,
          packInput.continuity,
        );
        packAnchors = [...new Set([...(packAnchors ?? []), oldPack.entry.identity.keyId])];
      }
    } else if (oldPack && packEntry) {
      throw new Error("Pack publisher changed; remove explicitly before reinstall");
    }
    if (oldPack && semver.gt(oldPack.pack.version, pack.version))
      throw new Error("Pack downgrade requires rollback");
    owner = oldPack?.key ?? newLineage();
  }
  const members = new Map<string, PluginLineage>();
  let changed = false;
  for (let i = 0; i < snapshots.length; i++) {
    const result = await installMember(
      context,
      plan,
      snapshots[i],
      versions[i],
      owner,
      replacements,
    );
    members.set(result.lineage.id, result.lineage);
    changed ||= result.changed;
  }
  if (pack) {
    const baseline: Record<string, SettingsChange["after"]> = {};
    const prior: Record<string, SettingsChange["after"]> = {};
    const manual = new Set(oldPack?.manual ?? []);
    const apply = (key: string, value: SettingsChange["after"]) => {
      const before = context.settings.values[key] ?? null;
      prior[key] = oldPack && Object.hasOwn(oldPack.prior, key) ? oldPack.prior[key] : before;
      if (
        manual.has(key) ||
        (oldPack && Object.hasOwn(oldPack.baseline, key) && oldPack.baseline[key] !== before)
      ) {
        changed = true;
        manual.add(key);
      } else {
        change(plan, key, value);
      }
      baseline[key] = value;
    };
    for (const choice of pack.choices) {
      const lineage = members.get(choice.member)!;
      // A retained newer version may no longer declare the old pinned choice.
      if (
        !selectable(lineage) ||
        !lineage.current!.manifest.choices.some(
          (item) => item.kind === choice.kind && item.tag === choice.tag,
        )
      ) {
        changed = true;
        continue;
      }
      apply(
        "choice:" + choice.kind + (choice.kind === "tool" ? ":" + choice.tag : ""),
        lineage.lineage + ":" + choice.tag,
      );
    }
    for (const setting of pack.settings) {
      const lineage = members.get(setting.member)!;
      if (!selectable(lineage)) {
        changed = true;
        continue;
      }
      const declaration = lineage.current!.manifest.settings.find(
        (item) => item.id === setting.setting,
      );
      if (!declaration?.packSettable || !settingAccepts(declaration, setting.value)) {
        changed = true;
        continue;
      }
      apply("plugin:" + lineage.lineage + ":" + setting.setting, setting.value);
    }
    if (oldPack) {
      for (const lineage of plan.next.lineages.filter(
        (item) => item.owners.includes(owner) && !members.has(item.id),
      ))
        removeOwner(lineage, owner);
      for (const [key, before] of Object.entries(oldPack.baseline)) {
        const actual = context.settings.values[key] ?? null;
        // An older profile can have a manual edit without the explicit ownership marker.
        if (actual !== before) manual.add(key);
        if (
          !Object.hasOwn(baseline, key) &&
          !manual.has(key) &&
          !sharedPackControl(plan, oldPack.key, key, before)
        )
          change(
            plan,
            key,
            key.startsWith("choice:")
              ? validPriorChoice(plan, key, oldPack.prior[key])
              : (oldPack.prior[key] ?? null),
          );
      }
      plan.next.packs = plan.next.packs.filter((item) => item.key !== owner);
    }
    plan.next.packs.push({
      key: owner,
      pack,
      status: changed ? "changed" : "installed",
      baseline,
      prior,
      ...(manual.size ? { manual: [...manual] } : {}),
      controlledKeys: [
        ...new Set([
          ...(oldPack?.controlledKeys ?? []),
          ...Object.keys(oldPack?.baseline ?? {}),
          ...Object.keys(baseline),
        ]),
      ],
      sha256: packSha256,
      ...(packAnchors?.length ? { publisherAnchors: packAnchors } : {}),
      ...(packEntry
        ? {
            entry: packEntry,
            publisherProof: Buffer.from(packInput!.proof!.publisherProof).toString("base64"),
          }
        : {}),
    });
  }
  const updated = plan.next.lineages.some(
    (lineage) =>
      lineage.previous &&
      lineage.current?.sha256 !==
        context.installed.lineages.find((item) => item.lineage === lineage.lineage)?.current
          ?.sha256,
  );
  const packChanged = Boolean(
    oldPack && oldPack.pack.version !== pack?.version && plan.artifacts.length,
  );
  if (updated || packChanged) {
    if (plan.next.rollback) throw new Error("Finish or roll back the pending update first");
    const waiting = plan.artifacts
      .filter((artifact) =>
        selectable(plan.next.lineages.find((item) => item.lineage === artifact.lineage)!),
      )
      .map((artifact) => artifact.lineage);
    if (waiting.length) {
      plan.next.rollback = {
        prior: scopedSnapshot(context.installed, plan.next),
        expected: scopedSnapshot(plan.next, context.installed),
        settings: structuredClone(plan.settings),
        waiting,
        expectedRevision: plan.next.revision,
      };
    } else {
      for (const item of plan.next.lineages) item.previous = null;
    }
  }

  return finishPlan(context, plan);
}

export function prepareRemoval(
  context: PrepareContext,
  lineageId: string,
  directOnly = false,
): InstallPlan {
  const plan = basePlan(context);
  const lineage = plan.next.lineages.find((item) => item.lineage === lineageId && item.current);
  if (!lineage) throw new Error("Installed lineage not found");
  if (directOnly && !lineage.owners.includes("user")) throw new Error("Plugin has no direct owner");
  for (const owner of lineage.owners) {
    if (directOnly && owner !== "user") continue;
    const pack = plan.next.packs.find((item) => item.key === owner);
    if (pack) pack.status = "changed";
    removeOwner(lineage, owner);
  }
  if (!lineage.current)
    for (const [key, value] of Object.entries(context.settings.values)) {
      if (
        key.startsWith("choice:") &&
        typeof value === "string" &&
        value.startsWith(lineage.lineage + ":")
      )
        change(plan, key, fallbackChoice(plan, key));
    }
  return finishPlan(context, plan);
}

/** Bind a user-approved sheet to exact state, declarations, hash, revision and effects. */
export function approvalDigest(plan: InstallPlan): string {
  return digest(
    Buffer.from(
      JSON.stringify({
        ...plan,
        artifacts: plan.artifacts.map(({ lineage, sha256 }) => ({ lineage, sha256 })),
      }),
    ),
  );
}

function selectable(lineage: PluginLineage) {
  return Boolean(
    lineage.current &&
    lineage.desired === "on" &&
    ["active", "inactive"].includes(lineage.status) &&
    lineage.approvalHash === lineage.current.sha256,
  );
}

/** Claims are checked before a verified plan can change settings or publish an installed registry. */
export function assertManifestClaims(state: InstalledState) {
  const claims = new Map<string, string>();
  const claim = (key: string, lineage: PluginLineage) => {
    if (claims.has(key) && claims.get(key) !== lineage.lineage)
      throw new Error(`Conflicting installed plugin claim: ${key}`);
    claims.set(key, lineage.lineage);
  };
  for (const lineage of state.lineages) {
    if (
      !lineage.current ||
      lineage.desired !== "on" ||
      lineage.approvalHash !== lineage.current.sha256 ||
      lineage.status === "revoked"
    )
      continue;
    const manifest = lineage.current!.manifest;
    const names = sourceNames(manifest);
    for (const name of names.providers) claim(`provider:${name}`, lineage);
    if (names.account) claim(`account:${names.account}`, lineage);
    for (const choice of manifest.choices) {
      if (choice.kind !== "tool" && choice.tag === "none@1")
        throw new Error("Built-in none choice cannot be claimed");
      claim(`choice:${choice.kind}:${choice.tag}`, lineage);
    }
  }
}
function equal(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
function scopedSnapshot(state: InstalledState, other: InstalledState) {
  return {
    lineages: structuredClone(
      state.lineages.filter(
        (item) =>
          !equal(
            item,
            other.lineages.find((old) => old.lineage === item.lineage),
          ),
      ),
    ),
    packs: structuredClone(
      state.packs.filter(
        (item) =>
          !equal(
            item,
            other.packs.find((old) => old.key === item.key),
          ),
      ),
    ),
  };
}
function normalizeRollback(
  state: InstalledState,
  rollback: NonNullable<InstalledState["rollback"]>,
) {
  if (!rollback.expected && rollback.expectedRevision === state.revision) {
    const old = { revision: state.revision - 1, ...rollback.prior };
    rollback.expected = scopedSnapshot(state, old);
    rollback.prior = scopedSnapshot(old, state);
  }
}
function reconcileRollback(context: ExistingContext, plan: InstallPlan) {
  const rollback = plan.next.rollback;
  if (!rollback) return;
  if (context.installed.rollback) normalizeRollback(context.installed, rollback);
  const ceased = new Set(
    rollback.waiting.filter((id) => {
      const item = plan.next.lineages.find((lineage) => lineage.lineage === id);
      return !item || !selectable(item);
    }),
  );
  for (const prior of context.installed.rollback ? context.installed.lineages : []) {
    if (!prior.current || !selectable(prior)) continue;
    const next = plan.next.lineages.find((item) => item.lineage === prior.lineage);
    if (!next || !selectable(next)) ceased.add(prior.lineage);
  }
  rollback.waiting = rollback.waiting.filter((id) => {
    const lineage = plan.next.lineages.find((item) => item.lineage === id);
    return lineage && selectable(lineage);
  });
  if (!rollback.waiting.length) {
    for (const item of plan.next.lineages) item.previous = null;
    delete plan.next.rollback;
    return;
  }
  if (ceased.size) {
    for (const item of plan.next.lineages) if (ceased.has(item.lineage)) item.previous = null;
    rollback.prior.lineages = rollback.prior.lineages.filter((item) => !ceased.has(item.lineage));
    if (rollback.migrations)
      rollback.migrations = rollback.migrations.filter((item) => !ceased.has(item.backup.lineage));
  }
  if (
    context.installed.rollback &&
    rollback.expected &&
    rollback.expectedRevision !== plan.next.revision
  ) {
    // Remember intervening member changes even if another operation returns to the expected state.
    const fenced = new Set(rollback.fencedLineages);
    for (const expected of rollback.expected.lineages) {
      const prior = context.installed.lineages.find((item) => item.lineage === expected.lineage);
      const next = plan.next.lineages.find((item) => item.lineage === expected.lineage);
      if (!equal(prior, next)) fenced.add(expected.lineage);
    }
    if (fenced.size) rollback.fencedLineages = [...fenced];
    // Later settings changes (including explicit selections equal to the current value) are not
    // part of the rollback.
    const changed = new Set(plan.settings.map((setting) => setting.key));
    rollback.settings = rollback.settings.filter((setting) => !changed.has(setting.key));
  }
}

/** Manual choices and settings are committed with ownership and provenance in the installer journal. */
export function prepareManualSetting(
  context: ExistingContext,
  setting: SettingsChange,
): InstallPlan {
  const plan = basePlan(context);
  if ((context.settings.values[setting.key] ?? null) !== setting.before)
    throw new Error("Plugin settings changed. Review again.");
  const [prefix, name] = setting.key.split(":");
  const id =
    prefix === "choice" && typeof setting.after === "string"
      ? setting.after.split(":")[0]
      : prefix === "plugin"
        ? name
        : null;
  const lineage = id && plan.next.lineages.find((item) => item.lineage === id && item.current);
  if (lineage && !lineage.owners.includes("user")) lineage.owners.push("user");
  for (const pack of plan.next.packs) {
    if (!Object.hasOwn(pack.baseline, setting.key) && !pack.controlledKeys?.includes(setting.key))
      continue;
    pack.manual = [...new Set([...(pack.manual ?? []), setting.key])];
    if (pack.status !== "withdrawn") pack.status = "changed";
  }
  change(plan, setting.key, setting.after);
  if (plan.next.rollback)
    plan.next.rollback.settings = plan.next.rollback.settings.filter(
      (item) => item.key !== setting.key,
    );
  return finishPlan(context, plan);
}

function finishPlan(context: ExistingContext, plan: InstallPlan) {
  // A removed or disabled member must never remain selected, even after manual settings edits.
  const values = {
    ...context.settings.values,
    ...Object.fromEntries(plan.settings.map((item) => [item.key, item.after])),
  };
  for (const [key, value] of Object.entries(values)) {
    if (
      key.startsWith("choice:") &&
      typeof value === "string" &&
      [...context.installed.lineages, ...plan.next.lineages].some((item) =>
        value.startsWith(item.lineage + ":"),
      )
    ) {
      const next = validPriorChoice(plan, key, value);
      if (next !== value) change(plan, key, next);
    }
  }
  reconcileRollback(context, plan);
  if (
    plan.next.rollback &&
    (!context.installed.rollback || plan.next.rollback.expectedRevision === plan.next.revision)
  )
    plan.next.rollback.settings = structuredClone(plan.settings);
  assertManifestClaims(plan.next);
  plan.retire = retiredVersions(context.installed, plan.next);
  return plan;
}
function fallbackChoice(plan: InstallPlan, key: string): string | null {
  const kind = key.split(":")[1];
  const tag = key.split(":")[2];
  for (const lineage of plan.next.lineages) {
    if (!selectable(lineage)) continue;
    const choice = lineage.current!.manifest.choices.find(
      (choice) => choice.kind === kind && (!tag || choice.tag === tag),
    );
    if (choice) return lineage.lineage + ":" + choice.tag;
  }
  return null;
}

function validPriorChoice(
  plan: InstallPlan,
  key: string,
  prior: SettingsChange["after"] | undefined,
) {
  if (
    typeof prior === "string" &&
    plan.next.lineages.some(
      (item) =>
        selectable(item) &&
        item.current!.manifest.choices.some(
          (choice) =>
            prior === item.lineage + ":" + choice.tag &&
            choice.kind === key.split(":")[1] &&
            (!key.split(":")[2] || choice.tag === key.split(":")[2]),
        ),
    )
  )
    return prior;
  return fallbackChoice(plan, key);
}

function sharedPackControl(
  plan: InstallPlan,
  owner: string,
  key: string,
  value: SettingsChange["after"],
): boolean {
  return plan.next.packs.some(
    (other) =>
      other.key !== owner &&
      Object.hasOwn(other.baseline, key) &&
      other.baseline[key] === value &&
      !other.manual?.includes(key),
  );
}

export function preparePackRemoval(context: PrepareContext, key: string): InstallPlan {
  const plan = basePlan(context);
  const pack = plan.next.packs.find((item) => item.key === key);
  if (!pack) throw new Error("Pack not installed");
  for (const lineage of plan.next.lineages.filter((item) => item.owners.includes(key)))
    removeOwner(lineage, key);
  for (const [key, value] of Object.entries(pack.baseline)) {
    const shared = sharedPackControl(plan, pack.key, key, value);
    if (!shared && !pack.manual?.includes(key) && (context.settings.values[key] ?? null) === value)
      change(
        plan,
        key,
        key.startsWith("choice:")
          ? validPriorChoice(plan, key, pack.prior[key])
          : (pack.prior[key] ?? null),
      );
  }
  plan.next.packs = plan.next.packs.filter((item) => item.key !== key);
  return finishPlan(context, plan);
}

export function prepareSuccessfulTurn(
  context: ExistingContext,
  lineageId: string,
  hash: string,
): InstallPlan {
  const plan = basePlan(context);
  const rollback = plan.next.rollback;
  if (
    !rollback?.waiting.includes(lineageId) ||
    plan.next.lineages.find((item) => item.lineage === lineageId)?.current?.sha256 !== hash
  )
    throw new Error("Turn does not qualify for pending update");
  normalizeRollback(context.installed, rollback);
  rollback.waiting = rollback.waiting.filter((id) => id !== lineageId);
  if (!rollback.expected && rollback.expectedRevision === context.installed.revision)
    rollback.expectedRevision = plan.next.revision;
  if (!rollback.waiting.length) {
    for (const item of plan.next.lineages) item.previous = null;
    delete plan.next.rollback;
  }
  return finishPlan(context, plan);
}

export function prepareRollback(context: ExistingContext): InstallPlan {
  const plan = basePlan(context);
  const rollback = plan.next.rollback;
  if (!rollback) throw new Error("No pending update to roll back");
  normalizeRollback(context.installed, rollback);
  if (!rollback.expected)
    throw new Error("Older rollback has conflicting changes; finish or turn off pending members");
  const warnings: string[] = [];
  const changedMembers = new Set<string>();
  const eligible = new Set<string>();
  for (const expected of rollback.expected.lineages) {
    const current = plan.next.lineages.find((item) => item.lineage === expected.lineage);
    const old = rollback.prior.lineages.find((item) => item.lineage === expected.lineage);
    if (rollback.fencedLineages?.includes(expected.lineage) || !equal(current, expected)) {
      changedMembers.add(expected.id);
      warnings.push(
        `Kept the later change to ${expected.id}. Its state, ownership or approval changed after this update.`,
      );
      continue;
    }
    try {
      if (old?.current?.entry) assertNotRevoked(context.trust, old.current.entry);
      else if (old?.current)
        assertLocalArtifact(context.trust, old.id, old.current.version, old.current.sha256);
    } catch {
      changedMembers.add(expected.id);
      warnings.push(`Kept ${expected.id}. Its previous version is withdrawn or no longer trusted.`);
      continue;
    }
    eligible.add(expected.lineage);
  }
  // Decide pack rollback before restoring its members. A pack that stays at its newer revision
  // must keep its later membership, even if an unchanged shared member can roll back individually.
  const retainedPacks = new Set<string>();
  const retainedSettings = new Set<string>();
  let restored = false;
  for (const expected of rollback.expected.packs) {
    const current = plan.next.packs.find((item) => item.key === expected.key);
    const old = rollback.prior.packs.find((item) => item.key === expected.key);
    let reason: string | undefined;
    if (
      !equal(current, expected) ||
      [...expected.pack.members, ...(old?.pack.members ?? [])].some((member) =>
        changedMembers.has(member.id),
      )
    ) {
      reason = `Kept later changes to ${expected.pack.label}. Its setup or members changed after this update.`;
    } else {
      try {
        if (old?.entry) assertNotRevoked(context.trust, old.entry);
        for (const pin of old?.pack.members ?? []) assertNotRevoked(context.trust, pin);
      } catch {
        reason = `Kept ${expected.pack.label}. Its previous pack or a pinned member is withdrawn or no longer trusted.`;
      }
    }
    if (reason) {
      if (current && current.status !== "withdrawn") current.status = "changed";
      retainedPacks.add(expected.key);
      for (const key of [...Object.keys(expected.baseline), ...Object.keys(old?.baseline ?? {})])
        retainedSettings.add(key);
      warnings.push(reason);
      continue;
    }
    restored = true;
    if (old) Object.assign(current!, structuredClone(old));
    else plan.next.packs = plan.next.packs.filter((item) => item.key !== expected.key);
  }
  for (const expected of rollback.expected.lineages) {
    if (!eligible.has(expected.lineage)) continue;
    const current = plan.next.lineages.find((item) => item.lineage === expected.lineage)!;
    const old = rollback.prior.lineages.find((item) => item.lineage === expected.lineage);
    const previousOwners = old?.owners ?? [];
    const changedOwners = [...current.owners, ...previousOwners].filter(
      (owner) => current.owners.includes(owner) !== previousOwners.includes(owner),
    );
    if (changedOwners.some((owner) => retainedPacks.has(owner))) continue;
    restored = true;
    if (old) Object.assign(current, structuredClone(old));
    else for (const owner of current.owners) removeOwner(current, owner);
  }
  for (const setting of rollback.settings) {
    if (
      !retainedSettings.has(setting.key) &&
      (context.settings.values[setting.key] ?? null) === setting.after
    )
      change(plan, setting.key, setting.before);
  }
  if (!restored)
    throw new Error("No eligible rollback remains. Finish or turn off pending members.");
  // A membership-changing update can remove a predecessor. Restore it only if the corresponding
  // pack still has its expected owners and is being rolled back, not after an explicit removal.
  for (const lineage of plan.next.lineages) {
    lineage.owners = lineage.owners.filter(
      (owner) =>
        owner === "user" ||
        plan.next.packs.some(
          (pack) =>
            pack.key === owner && pack.pack.members.some((member) => member.id === lineage.id),
        ),
    );
    if (!lineage.owners.length && lineage.current) removeOwner(lineage, "user");
    lineage.previous = null;
  }
  delete plan.next.rollback;
  if (warnings.length) plan.warnings = warnings;
  plan.activityAction = "rollback";
  return finishPlan(context, plan);
}

/** Reconcile known signed revocations without silently activating restored versions. */
export function prepareRevocationReconciliation(context: ExistingContext): InstallPlan | null {
  const plan = basePlan(context);
  let changed = false;
  for (const lineage of plan.next.lineages) {
    const current = lineage.current;
    if (!current) continue;
    let revoked = false;
    try {
      if (current.entry) assertNotRevoked(context.trust, current.entry);
      else assertLocalArtifact(context.trust, lineage.id, current.version, current.sha256);
    } catch {
      revoked = true;
    }
    if (revoked && lineage.status !== "revoked") {
      lineage.status = "revoked";
      lineage.approvalHash = null;
      changed = true;
    } else if (!revoked && lineage.status === "revoked") {
      lineage.status = "inactive";
      // Do not restore previous hash approvals or settings automatically.
      changed = true;
    }
  }
  for (const [key, value] of Object.entries(context.settings.values)) {
    if (
      key.startsWith("choice:") &&
      typeof value === "string" &&
      plan.next.lineages.some(
        (item) => item.status === "revoked" && value.startsWith(item.lineage + ":"),
      )
    )
      change(plan, key, fallbackChoice(plan, key));
  }
  for (const pack of plan.next.packs) {
    let revoked = false;
    try {
      if (pack.entry) assertNotRevoked(context.trust, pack.entry);
      for (const member of pack.pack.members) assertNotRevoked(context.trust, member);
    } catch {
      revoked = true;
    }
    if (revoked && pack.status !== "withdrawn") {
      pack.status = "withdrawn";
      changed = true;
    } else if (!revoked && pack.status === "withdrawn") {
      pack.status = "changed";
      changed = true;
    }
  }
  return changed ? finishPlan(context, plan) : null;
}

export async function prepareLocalFolder(
  folder: string,
  linked: boolean,
  admission: AdmissionOptions,
  reuseLineage?: string,
): Promise<LocalInput> {
  const bytes = await buildPlugin(await readPluginFolder(folder), admission);
  return {
    source: linked ? "local-link" : "local-copy",
    bytes,
    ...(linked ? { linkedSource: await realpath(folder) } : {}),
    ...(reuseLineage ? { reuseLineage } : {}),
  };
}

/** Off retains installed files and data, but removes that lineage from the coherent selection. On is explicit. */
export function prepareDesiredState(
  context: PrepareContext,
  lineageId: string,
  desired: "on" | "off",
): InstallPlan {
  const plan = basePlan(context);
  const lineage = plan.next.lineages.find((item) => item.lineage === lineageId && item.current);
  if (!lineage?.current) throw new Error("Installed lineage not found");
  if (desired === "on") {
    if (
      lineage.approvalHash !== lineage.current.sha256 ||
      ["revoked", "quarantined", "recovery"].includes(lineage.status)
    )
      throw new Error("Plugin needs a valid approval before it can be enabled");
    if (lineage.current.entry) assertNotRevoked(context.trust, lineage.current.entry);
    else
      assertLocalArtifact(
        context.trust,
        lineage.id,
        lineage.current.version,
        lineage.current.sha256,
      );
  }
  lineage.desired = desired;
  if (!["revoked", "quarantined", "recovery"].includes(lineage.status)) lineage.status = "inactive";
  if (desired === "off") {
    for (const owner of lineage.owners) {
      const pack = plan.next.packs.find((item) => item.key === owner);
      if (pack) pack.status = "changed";
    }
    for (const [key, value] of Object.entries(context.settings.values)) {
      if (
        key.startsWith("choice:") &&
        typeof value === "string" &&
        value.startsWith(lineage.lineage + ":")
      )
        change(plan, key, fallbackChoice(plan, key));
    }
  }
  return finishPlan(context, plan);
}

/** Select retained-data deletion separately from removal. The old lineage is tombstoned permanently. */
export function prepareDataDeletion(context: PrepareContext, lineageId: string): InstallPlan {
  const plan = basePlan(context);
  const lineage = plan.next.lineages.find((item) => item.lineage === lineageId);
  if (
    !lineage ||
    lineage.current ||
    lineage.owners.length ||
    !lineage.retained ||
    plan.next.rollback?.prior.lineages.some((item) => item.lineage === lineageId && item.current)
  )
    throw new Error("Remove all owners and finish any pending update before deleting plugin data");
  lineage.retained = false;
  lineage.previous = null;
  lineage.approvalHash = null;
  plan.deleteData = [{ lineage: lineageId, id: lineage.id }];
  for (const key of Object.keys(context.settings.values))
    if (key.startsWith(`plugin:${lineageId}:`)) change(plan, key, null);
  return finishPlan(context, plan);
}

/** Restored same-hash approval must be an explicit fresh review. */
export function prepareReapproval(context: PrepareContext, lineageId: string): InstallPlan {
  const plan = basePlan(context);
  const lineage = plan.next.lineages.find((item) => item.lineage === lineageId);
  if (
    !lineage?.current ||
    lineage.status !== "inactive" ||
    lineage.approvalHash === lineage.current.sha256
  )
    throw new Error("Plugin does not need reapproval");
  if (lineage.current.source === "local-link") throw new Error("Review linked folder again");
  if (lineage.current.entry) assertNotRevoked(context.trust, lineage.current.entry);
  else
    assertLocalArtifact(context.trust, lineage.id, lineage.current.version, lineage.current.sha256);
  lineage.approvalHash = lineage.current.sha256;
  lineage.desired = "on";
  return finishPlan(context, plan);
}

export function preparePendingRollbackReconciliation(context: ExistingContext): InstallPlan | null {
  if (!context.installed.rollback) return null;
  const plan = finishPlan(context, basePlan(context));
  return equal(plan.next.rollback, context.installed.rollback) &&
    equal(plan.next.lineages, context.installed.lineages)
    ? null
    : plan;
}
