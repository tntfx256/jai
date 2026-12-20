import type { KeyObject } from "node:crypto";
import { realpath } from "node:fs/promises";
import semver from "semver";
import type {
  CatalogEntry,
  OfflineMarketplaceProof,
  PluginPack,
} from "@jai/plugin-api/marketplace";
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
        item.id === artifact.manifest.id && item.identity && sameIdentity(item.identity, identity),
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
    if (!replacements.has(active.lineage))
      throw new Error("Explicit publisher/local replacement required");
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
  let oldPack = undefined as InstalledState["packs"][number] | undefined;
  let owner = "user";
  if (packInput) {
    const bytes = Buffer.from(packInput.bytes);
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
    if (
      oldPack &&
      (oldPack.pack.source !== pack.source ||
        (packEntry &&
          (!oldPack.entry || !sameIdentity(oldPack.entry.identity, packEntry.identity))))
    )
      throw new Error("Pack publisher changed; remove explicitly before reinstall");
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
    const apply = (key: string, value: SettingsChange["after"]) => {
      const before = context.settings.values[key] ?? null;
      prior[key] = oldPack && Object.hasOwn(oldPack.prior, key) ? oldPack.prior[key] : before;
      if (oldPack && Object.hasOwn(oldPack.baseline, key) && oldPack.baseline[key] !== before) {
        changed = true;
        baseline[key] = oldPack.baseline[key];
      } else {
        change(plan, key, value);
        baseline[key] = value;
      }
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
      if (!declaration?.packSettable || declaration.type !== typeof setting.value) {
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
        if (!Object.hasOwn(baseline, key) && (context.settings.values[key] ?? null) === before)
          change(plan, key, oldPack.prior[key] ?? null);
      }
      plan.next.packs = plan.next.packs.filter((item) => item.key !== owner);
    }
    plan.next.packs.push({
      key: owner,
      pack,
      status: changed ? "changed" : "installed",
      baseline,
      prior,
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
    if (context.installed.rollback) throw new Error("Finish or roll back the pending update first");
    const waiting = plan.artifacts
      .filter((artifact) =>
        selectable(plan.next.lineages.find((item) => item.lineage === artifact.lineage)!),
      )
      .map((artifact) => artifact.lineage);
    if (waiting.length) {
      plan.next.rollback = {
        prior: {
          lineages: structuredClone(context.installed.lineages),
          packs: structuredClone(context.installed.packs),
        },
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

export function prepareRemoval(context: PrepareContext, lineageId: string): InstallPlan {
  const plan = basePlan(context);
  const lineage = plan.next.lineages.find((item) => item.lineage === lineageId && item.current);
  if (!lineage) throw new Error("Installed lineage not found");
  for (const owner of lineage.owners) {
    const pack = plan.next.packs.find((item) => item.key === owner);
    if (pack) pack.status = "changed";
    removeOwner(lineage, owner);
  }
  for (const [key, value] of Object.entries(context.settings.values)) {
    if (
      key.startsWith("choice:") &&
      typeof value === "string" &&
      value.startsWith(lineage.lineage + ":")
    )
      change(plan, key, fallbackChoice(plan, key));
  }
  if (plan.next.rollback?.waiting.includes(lineageId)) {
    plan.next.rollback.waiting = plan.next.rollback.waiting.filter((item) => item !== lineageId);
    if (!plan.next.rollback.waiting.length) {
      for (const item of plan.next.lineages) item.previous = null;
      delete plan.next.rollback;
    }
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
    for (const route of manifest.routes) claim(`provider:${route}`, lineage);
    if (manifest.accountPrefix) claim(`account:${manifest.accountPrefix}`, lineage);
    for (const choice of manifest.choices) {
      if (choice.kind !== "tool" && choice.tag === "none@1")
        throw new Error("Built-in none choice cannot be claimed");
      claim(`choice:${choice.kind}:${choice.tag}`, lineage);
    }
  }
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
  if (plan.next.rollback && !context.installed.rollback)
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

export function preparePackRemoval(context: PrepareContext, key: string): InstallPlan {
  const plan = basePlan(context);
  const pack = plan.next.packs.find((item) => item.key === key);
  if (!pack) throw new Error("Pack not installed");
  for (const lineage of plan.next.lineages.filter((item) => item.owners.includes(key)))
    removeOwner(lineage, key);
  for (const [key, value] of Object.entries(pack.baseline)) {
    if ((context.settings.values[key] ?? null) === value)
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
  rollback.waiting = rollback.waiting.filter((id) => id !== lineageId);
  if (rollback.expectedRevision === context.installed.revision)
    rollback.expectedRevision = plan.next.revision;
  if (!rollback.waiting.length) {
    for (const item of plan.next.lineages) item.previous = null;
    delete plan.next.rollback;
  }
  return finishPlan(context, plan);
}

export function prepareRollback(context: PrepareContext): InstallPlan {
  const plan = basePlan(context);
  const rollback = plan.next.rollback;
  if (!rollback) throw new Error("No pending update to roll back");
  if (rollback.expectedRevision !== context.installed.revision)
    throw new Error("Installed state changed since update");
  for (const setting of rollback.settings) {
    if ((context.settings.values[setting.key] ?? null) !== setting.after)
      throw new Error("Cannot roll back over a later manual setting edit");
    change(plan, setting.key, setting.before);
  }
  for (const old of rollback.prior.lineages) {
    if (old.current?.entry) assertNotRevoked(context.trust, old.current.entry);
    else if (old.current)
      assertLocalArtifact(context.trust, old.id, old.current.version, old.current.sha256);
  }
  for (const current of plan.next.lineages) {
    if (!rollback.prior.lineages.some((item) => item.lineage === current.lineage)) {
      current.current = null;
      current.previous = null;
      current.owners = [];
      current.desired = "off";
      current.approvalHash = null;
      current.status = "inactive";
    }
  }
  plan.next.lineages = [
    ...rollback.prior.lineages,
    ...plan.next.lineages.filter(
      (item) => !rollback.prior.lineages.some((old) => old.lineage === item.lineage),
    ),
  ];
  plan.next.packs = rollback.prior.packs;
  delete plan.next.rollback;
  return finishPlan(context, plan);
}

/** Reconcile known signed revocations without silently activating restored versions. */
export function prepareRevocationReconciliation(context: PrepareContext): InstallPlan | null {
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
