import type {
  CatalogEntry,
  JaiPluginManifest,
  PluginPack,
  PackagePin,
  SettingValue,
  SlotKind,
} from "@jai/plugin-api/marketplace";
import type { DiscoverySettings, DiscoveryChange } from "@jai/plugin-api/tools";
import type { ProviderAccountSummary, ProviderStatusSummary } from "@jai/plugin-api/contracts";

export interface MarketplaceReadiness {
  modelsConnected: boolean;
  contextReady: boolean;
  requiredReady: boolean;
  settingsRevision?: string;
  /** What each plugin is chosen for. */
  inUse?: { kind: string; lineage: string }[];
}
/** A catalogue row as the host returns it. `official` is the host's decision, never read from a name or an ID here. */
export type ListedEntry = CatalogEntry & { official: boolean };
export interface InstalledPlugin {
  official: boolean;
  lineage: string;
  id: string;
  desired: "on" | "off";
  status: string;
  owners: string[];
  version: string;
  manifest: JaiPluginManifest;
  source: string;
  metadataStale: boolean;
  hash: string;
  ownerLabels: { id: string; label: string }[];
  reapprovalRequired: boolean;
  linkedChanged: boolean;
  /** A host code, never text from the plugin. */
  failure:
    | "start-failed"
    | "start-timeout"
    | "stopped"
    | "protocol"
    | "call-failed"
    | "provider-review"
    | "reserved-name"
    | "not-accepted"
    | null;
  withdrawalReason: string | null;
  /** What a running plugin still waits for from the person. */
  needs?: "sign-in" | "key" | "setting" | null;
}
export interface InstalledPack {
  official: boolean;
  key: string;
  pack: PluginPack;
  status: string;
  withdrawalReason: string | null;
  manual: string[];
  provenance: { label: string; chosen: string; actual: string }[];
}
export interface MarketplaceUpdate {
  kind: "plugin" | "pack";
  lineage: string;
  entry: ListedEntry;
  firstObserved: number;
  badge: boolean;
  identityChanged: boolean;
}
export interface MarketplaceActivity {
  id: string;
  at: number;
  action: string;
  label: string;
  detail?: string;
}
export interface InstalledMarketplace {
  revision: number;
  lineages: InstalledPlugin[];
  packs: InstalledPack[];
  updates: MarketplaceUpdate[];
  activity: MarketplaceActivity[];
  retained: { lineage: string; id: string; local: boolean }[];
  rollbackAvailable: boolean;
  rollbackReason: string | null;
}
export type MarketplaceLifecycle =
  | "off"
  | "on"
  | "remove"
  | "remove-direct"
  | "remove-pack"
  | "rollback"
  | "delete-data"
  | "reapprove"
  | "refresh-link";
type ReviewChange = { label: string; before: string; after: string };
export interface ReviewedArtifact {
  id: string;
  version: string;
  sha256: string | null;
  source: string;
  publisher: string;
  publisherId: string | null;
  publisherLineageId: string | null;
  keyId: string | null;
  policy: string | null;
  publisherProofSha256: string | null;
  continuityProofSha256: string | null;
}
export interface MarketplaceReview {
  token: string;
  expiresAt: number;
  changes: { key: string; before: unknown; after: unknown }[];
  setupChanges: ReviewChange[];
  warnings: string[];
  personalList: boolean;
  deleteData: string[];
  deletionTargets: { id: string; lineage: string }[];
  plugins: {
    id: string;
    lineage: string;
    previous: JaiPluginManifest | null;
    current: JaiPluginManifest | null;
    hash: string;
    desired: "on" | "off";
    source: string;
    official: boolean;
    owners: string[];
    previousOwners: string[];
    ownerLabels: { id: string; label: string }[];
    previousHash: string | null;
    previousSource: string | null;
    approvalReset: boolean;
    firstPublisher: boolean;
    declarationChanges: (ReviewChange & { widened: boolean })[];
    previousArtifact: ReviewedArtifact | null;
    currentArtifact: ReviewedArtifact | null;
    rotated: boolean;
  }[];
  packs: {
    key: string;
    pack: PluginPack;
    status: string;
    official: boolean;
    previous: PluginPack | null;
    current: PluginPack | null;
    publisher: string | null;
    firstPublisher: boolean;
    previousArtifact: ReviewedArtifact | null;
    currentArtifact: ReviewedArtifact | null;
    rotated: boolean;
    pins: { id: string; before: PackagePin | null; after: PackagePin | null }[];
    members: {
      id: string;
      label: string;
      version: string;
      publisher: string;
      source: string;
      official: boolean;
      status: string;
    }[];
  }[];
}
export type ModelSetting = {
  kind:
    | "connection"
    | "status"
    | "listAccounts"
    | "saveKey"
    | "removeKey"
    | "signIn"
    | "useAccount"
    | "signOut"
    | "cancelSignIn";
  key?: string;
  accountId?: string;
};
export interface MarketplaceIntent {
  requestId: string;
  kind: "plugin" | "pack";
  id: string;
}
export interface PluginSettingsState {
  values: Record<string, SettingValue | null>;
  keys: Record<string, "saved" | "missing" | "unreadable">;
}
export interface MarketplaceAPI {
  readiness(): Promise<MarketplaceReadiness>;
  onChange?(callback: (update?: { catalog?: ListedEntry[] }) => void): () => void;
  list(): Promise<InstalledMarketplace>;
  refresh(
    manual?: boolean,
  ): Promise<{ catalog: ListedEntry[]; indexError: string | null; updates: MarketplaceUpdate[] }>;
  prepare(
    entry: Pick<CatalogEntry, "kind" | "id" | "version" | "sha256"> & { replacements?: string[] },
  ): Promise<MarketplaceReview>;
  local(request: {
    mode: "archive" | "folder" | "offline";
    linked: boolean;
    reuseLineage?: string;
    replacements?: string[];
  }): Promise<MarketplaceReview | null>;
  lifecycle(request: { kind: MarketplaceLifecycle; target?: string }): Promise<MarketplaceReview>;
  approve(token: string): Promise<unknown>;
  cancel(token?: string): Promise<void>;
  intent(): Promise<MarketplaceIntent | null>;
  intentClosed(requestId: string): Promise<boolean>;
  modelSetting(request: {
    lineage: string;
    setting: ModelSetting;
  }): Promise<ProviderStatusSummary[] | ProviderAccountSummary[] | unknown>;
  choice(request: {
    revision?: string;
    lineage: string;
    kind: SlotKind | "tool";
    tag: string | null;
  }): Promise<unknown>;
  discoverySettings?(request: { lineage: string; hash: string }): Promise<DiscoverySettings>;
  discoveryChange?(request: DiscoveryChange): Promise<DiscoverySettings>;
  /** What a local plugin printed since JAI started, or null when JAI keeps nothing for it. */
  developerLog?(request: {
    lineage: string;
    clear: boolean;
  }): Promise<{ at: number; text: string }[] | null>;
  /** The values of a plugin's form, and which of its keys are saved. A key itself is never sent here. */
  settings(lineage: string): Promise<PluginSettingsState>;
  /** The accounts of a plugin that has a sign-in. */
  account?(
    request: { lineage: string } & (
      | { kind: "list" | "cancel" }
      | { kind: "use" | "signOut"; id: string }
      | { kind: "signIn"; id: string | null }
    ),
  ): Promise<unknown>;
  setting(request: { lineage: string; id: string; value: SettingValue | null }): Promise<unknown>;
}

// Friendly labels for the official launch catalogue. These never determine identity, trust or install authorization.
type CatalogGroup = "provider" | "context" | "tool" | "memory" | "skills" | "pack" | "plugin";
const known: Record<string, [string, string, CatalogGroup]> = {
  "jai/chatgpt": ["ChatGPT", "Use your ChatGPT plan", "provider"],
  "jai/openrouter": ["OpenRouter", "Many models with one key", "provider"],
  "jai/orcarouter": ["OrcaRouter", "Models through OrcaRouter", "provider"],
  "jai/claude": ["Claude", "Use the installed CLI", "provider"],
  "jai/antigravity": ["Antigravity", "Use the installed CLI", "provider"],
  "jai/context": ["Context", "Keeps long work small enough for the model", "context"],
  "jai/starter-pack": ["Starter Pack", "The basics · includes Context", "pack"],
  "jai/pro-pack": ["Pro Pack", "Files, browser and more · includes Context", "pack"],
  "jai/memory": ["Memory", "Saves facts you tell JAI and finds them again", "memory"],
  "jai/web": ["Tavily", "Search and read web pages", "tool"],
  "jai/files": ["Files", "Read, edit and search files", "tool"],
  "jai/images": ["Images", "Read images", "tool"],
  "jai/browser": ["Browser", "Use pages in the Browser pane", "tool"],
  "jai/bash": ["Bash", "Run commands on your Mac", "tool"],
  "jai/planner": ["Planner", "Mail, calendar and to-dos", "plugin"],
  "jai/instructions": ["Instructions", "Read workspace rules", "plugin"],
  "jai/logger": ["Logger", "Write reply logs", "plugin"],
  "jai/skills": ["Skills", "Finds the right skill file and follows it", "skills"],
  "jai/router": ["Router", "Select a model", "plugin"],
};
export function catalogLabel(entry: CatalogEntry) {
  return known[entry.id]?.[0] ?? entry.id;
}
export function catalogDescription(entry: CatalogEntry) {
  return known[entry.id]?.[1] ?? "Review the package’s declared access";
}
export function catalogGroup(entry: CatalogEntry) {
  return entry.kind === "pack" ? "pack" : (known[entry.id]?.[2] ?? "plugin");
}
export const pluginReady = (plugin: InstalledPlugin) =>
  plugin.desired === "on" && plugin.status === "ready";
/** It runs, but can't do its work until the person fills in its settings. */
export const needsInput = (plugin: InstalledPlugin) => pluginReady(plugin) && Boolean(plugin.needs);
export const installedLabel = (plugin: InstalledPlugin) => plugin.manifest.label || plugin.id;
export const installedDescription = (plugin: InstalledPlugin) => plugin.manifest.line || plugin.id;
