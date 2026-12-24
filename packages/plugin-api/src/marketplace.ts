// Wire formats only. Validation and cryptographic trust live in plugin-store.
export const AGENT_PLUGINS_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";
export const JAI_PLUGIN_NAMESPACE = "io.tntfx.jai";
export const MARKETPLACE_FORMAT = 1;
/** The plugin API this JAI offers. A manifest's `apiVersion` range is checked against it. 1.1.0 added settings and keys for every plugin, 1.2.0 `model`. */
export const PLUGIN_API_VERSION = "1.2.0";

export type SettingValue = string | number | boolean;
export type PluginKind =
  | "provider"
  | "organizer"
  | "tool"
  | "context"
  | "memory"
  | "router"
  | "instructions"
  | "skills"
  | "logs"
  | "listener"
  | "channel"
  | "ui";
export type SlotKind = "context" | "memory" | "router" | "instructions" | "skills" | "logs";
export type PermissionDecision = "allow" | "ask" | "deny";

export interface OperationDeclaration {
  id: string;
  effect: "read" | "change" | "delete" | "reaches-others";
  default: PermissionDecision;
  overrides: Partial<Record<"ask" | "auto" | "bypass" | "planner", PermissionDecision>>;
}
export interface SettingDeclaration {
  id: string;
  type: "string" | "number" | "boolean" | "secret";
  packSettable: boolean;
  /** The name and the help text in the form. Without a title the form shows the ID. */
  title?: string;
  help?: string;
  /** The only values a text or number may have, in the order the form shows them. */
  choices?: { value: string | number; label: string }[];
  /** What the plugin gets until the person chooses a value. */
  default?: SettingValue;
  /** The plugin can't do its work while this is empty, so JAI says "Needs a key" or "Needs a setting". */
  needed?: boolean;
}
export interface SignInDeclaration {
  /** What the person signs in to, such as "Example account". */
  title: string;
  help?: string;
  /** The plugin can't do its work without one, so JAI says "Needs a sign-in". */
  needed?: boolean;
}
/** What a model plugin says about itself. JAI shows it to the person as the plugin's own words; it never opens anything. */
export interface ModelDeclaration {
  /** Who pays for a reply: a plan the person has, a key that is billed, or nobody. */
  pays: "plan" | "key" | "free";
}
export interface ChoiceDeclaration {
  kind: SlotKind | "tool";
  tag: string;
}
export interface JaiPluginManifest {
  id: string;
  version: string;
  apiVersion: string;
  label: string;
  line: string;
  publisher: string;
  kinds: PluginKind[];
  choices: ChoiceDeclaration[];
  /** Empty when left out, as it is for a plugin with `model`. */
  routes: string[];
  /** Null when left out, as it is for a plugin with `model`. */
  accountPrefix: string | null;
  /** Only a plugin of kind `provider` can have it. It needs API 1.2.0. */
  model?: ModelDeclaration;
  things: string[];
  hosts: string[];
  programs: string[];
  operations: OperationDeclaration[];
  settings: SettingDeclaration[];
  /** The plugin has accounts. JAI shows them in its form and calls its `account.*` methods. */
  signIn?: SignInDeclaration;
  where: "mac" | "both";
  entry: string;
  assets: string[];
  migrations: string[];
}

export interface AgentPluginManifest {
  $schema: typeof AGENT_PLUGINS_SCHEMA;
  name: string;
  version?: string;
  description?: string;
  author?: { name?: string; email?: string; url?: string };
  homepage?: string;
  repository?: string;
  license?: string;
  keywords?: string[];
  extensions: Record<string, Record<string, unknown>>;
}

// Identity is an index-registered lineage and signing identity, not a display name.
export interface PublisherIdentity {
  publisherId: string;
  lineageId: string;
  policy: string;
  keyId: string;
  publicKey?: string; // Ed25519 requires canonical DER SPKI base64.
}
export interface PackagePin {
  id: string;
  version: string;
  sha256: string;
  identity: PublisherIdentity;
}
export interface PackChoice {
  kind: SlotKind | "tool";
  member: string;
  tag: string;
}
export interface PackSetting {
  member: string;
  setting: string;
  value: SettingValue;
}
export interface PluginPack {
  format: 1;
  source: "marketplace" | "personal";
  id: string;
  version: string;
  label: string;
  line: string;
  members: PackagePin[];
  choices: PackChoice[];
  settings: PackSetting[];
}
export interface PublisherProof {
  policy: string;
  sha256: string;
  continuitySha256?: string;
}

export interface CatalogEntry extends PackagePin {
  kind: "plugin" | "pack";
  size: number;
  manifestSha256: string;
  publisher: string;
  proof: PublisherProof;
}
export interface SignedDocument {
  bytes: Uint8Array;
  signature: Uint8Array;
}
export interface Validity {
  issuedAt: string;
  expiresAt: string;
}
export interface Delegation extends Validity {
  format: 1;
  root: string;
  epoch: number;
  key: string; // DER SPKI, canonical base64
  keyId: string;
  scope: ("index" | "revocations")[];
  revokedKeyIds: string[];
}
export interface RevocationFloor {
  epoch: number;
  sequence: number;
  sha256: string;
}
export interface MarketplaceIndex extends Validity {
  format: 1;
  root: string;
  epoch: number;
  sequence: number;
  revocations: RevocationFloor;
  entries: CatalogEntry[];
}
export type RevocationTarget =
  | { kind: "version"; id: string; version: string; sha256: string }
  | { kind: "publisher"; lineageId: string }
  | { kind: "key"; keyId: string };
export interface RevocationDecision {
  target: RevocationTarget;
  action: "revoke" | "restore";
  reason: string;
}
export interface Revocations extends Validity {
  format: 1;
  root: string;
  epoch: number;
  sequence: number;
  decisions: RevocationDecision[];
}
export interface OfflineMarketplaceProof {
  delegation: SignedDocument;
  index: SignedDocument;
  revocations: SignedDocument;
  publisherProof: Uint8Array;
}
