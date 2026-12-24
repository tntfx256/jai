import type {
  CatalogEntry,
  JaiPluginManifest,
  PackagePin,
  PluginPack,
  PublisherIdentity,
} from "@jai/plugin-api/marketplace";
import { settingAccepts } from "@jai/plugin-api/settings";
import { digest, fields, list, oneOf, parseJson, sha256, string, unique } from "./json.ts";
import { identifier, label, pluginId, tag, version } from "./manifest.ts";

export function publisherIdentity(value: unknown): PublisherIdentity {
  const identity = fields(value, ["publisherId", "lineageId", "policy", "keyId"], ["publicKey"]);
  const policy = identifier(identity.policy);
  const keyId = sha256(identity.keyId);
  let publicKey: string | undefined;
  if (policy === "ed25519") {
    publicKey = string(identity.publicKey, 128);
    const der = Buffer.from(publicKey, "base64");
    if (der.toString("base64") !== publicKey || digest(der) !== keyId)
      throw new Error("Publisher key identity mismatch");
  } else if (identity.publicKey !== undefined) {
    throw new Error("Unexpected key format for publisher policy");
  }
  return {
    publisherId: identifier(identity.publisherId),
    lineageId: identifier(identity.lineageId),
    policy,
    keyId,
    ...(publicKey ? { publicKey } : {}),
  };
}

export function sameIdentity(first: PublisherIdentity, second: PublisherIdentity): boolean {
  return (
    first.publisherId === second.publisherId &&
    first.lineageId === second.lineageId &&
    first.policy === second.policy &&
    first.keyId === second.keyId &&
    first.publicKey === second.publicKey
  );
}

export function packagePin(value: unknown): PackagePin {
  const member = fields(value, ["id", "version", "sha256", "identity"]);
  return {
    id: pluginId(member.id),
    version: version(member.version),
    sha256: sha256(member.sha256),
    identity: publisherIdentity(member.identity),
  };
}

export function parsePack(bytes: Uint8Array): PluginPack {
  const raw = fields(parseJson(bytes, 256 * 1024), [
    "format",
    "source",
    "id",
    "version",
    "label",
    "line",
    "members",
    "choices",
    "settings",
  ]);
  if (raw.format !== 1) throw new Error("Unknown pack format");
  const members = unique(list(raw.members, packagePin, 128), (member) => member.id);
  if (!members.length) throw new Error("Empty pack");
  const choices = unique(
    list(raw.choices, (item) => {
      const choice = fields(item, ["kind", "member", "tag"]);
      return {
        kind: oneOf(choice.kind, [
          "context",
          "memory",
          "router",
          "instructions",
          "skills",
          "logs",
          "tool",
        ] as const),
        member: pluginId(choice.member),
        tag: tag(choice.tag),
      };
    }),
    (choice) => (choice.kind === "tool" ? choice.kind + ":" + choice.tag : choice.kind),
  );
  const settings = unique(
    list(raw.settings, (item) => {
      const setting = fields(item, ["member", "setting", "value"]);
      const { value } = setting;
      if (
        typeof value !== "boolean" &&
        !(typeof value === "number" && Number.isFinite(value)) &&
        !(typeof value === "string" && value.length <= 4096)
      )
        throw new Error("Invalid pack setting value");
      return { member: pluginId(setting.member), setting: identifier(setting.setting), value };
    }),
    (setting) => setting.member + ":" + setting.setting,
  );
  for (const item of [...choices, ...settings]) {
    if (!members.some((member) => member.id === item.member))
      throw new Error("Pack choice names missing member");
  }
  return {
    format: 1,
    source: oneOf(raw.source, ["marketplace", "personal"]),
    id: pluginId(raw.id),
    version: version(raw.version),
    label: label(raw.label),
    line: label(raw.line),
    members,
    choices,
    settings,
  };
}

export const PERSONAL_PACK_NOTICE = "This list was made by a person, not checked";

/** Match every pin to an independently verified Marketplace plugin. Call only after verification. */
export function validatePackMembers(
  pack: PluginPack,
  members: readonly { entry: CatalogEntry; manifest: JaiPluginManifest }[],
) {
  if (pack.members.length !== members.length) throw new Error("Missing or unexpected pack members");
  for (const pin of pack.members) {
    const member = members.find(({ entry }) => entry.id === pin.id);
    if (
      !member ||
      member.entry.kind !== "plugin" ||
      member.manifest.id !== pin.id ||
      member.manifest.version !== pin.version ||
      member.entry.version !== pin.version ||
      member.entry.sha256 !== pin.sha256 ||
      !sameIdentity(member.entry.identity, pin.identity)
    )
      throw new Error("Pack member pin mismatch");
  }
  for (const choice of pack.choices) {
    const member = members.find(({ entry }) => entry.id === choice.member)!;
    if (
      !member.manifest.choices.some(
        (declared) => declared.kind === choice.kind && declared.tag === choice.tag,
      )
    )
      throw new Error("Pack choice is not declared by member");
  }
  for (const setting of pack.settings) {
    const member = members.find(({ entry }) => entry.id === setting.member)!;
    const declared = member.manifest.settings.find(({ id }) => id === setting.setting);
    if (!declared?.packSettable || !settingAccepts(declared, setting.value))
      throw new Error("Pack setting is not allowed by member");
  }
}
