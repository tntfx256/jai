import {
  AGENT_PLUGINS_SCHEMA,
  JAI_PLUGIN_NAMESPACE,
  type AgentPluginManifest,
  type JaiPluginManifest,
  type PluginKind,
  type SettingDeclaration,
  type SignInDeclaration,
} from "@jai/plugin-api/marketplace";
import { settingAccepts } from "@jai/plugin-api/settings";
import semver from "semver";
import { fields, inField, list, object, oneOf, parseJson, string, unique } from "./json.ts";
import { archivePath, pathKey } from "./paths.ts";

const NAME = /^(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const NAMESPACE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;
const KINDS: PluginKind[] = [
  "provider",
  "organizer",
  "tool",
  "context",
  "memory",
  "router",
  "instructions",
  "skills",
  "logs",
  "listener",
  "channel",
  "ui",
];
const CHOICES = ["tool", "context", "memory", "router", "instructions", "skills", "logs"] as const;
const DECISIONS = ["allow", "ask", "deny"] as const;

export function pluginId(value: unknown): string {
  const id = string(value, 129);
  const parts = id.split("/");
  if (parts.length !== 2 || parts.some((part) => part.length > 64 || !NAME.test(part)))
    throw new Error("Invalid plugin ID");
  archivePath(id);
  return id;
}

export function version(value: unknown): string {
  const text = string(value, 128);
  // semver.valid also accepts a leading v and normalizes away build metadata.
  const parsed = semver.parse(text);
  if (
    !parsed ||
    parsed.version + (parsed.build.length ? "+" + parsed.build.join(".") : "") !== text
  )
    throw new Error("Must be a version such as 1.0.0");
  return text;
}

export function label(value: unknown): string {
  const text = string(value, 30);
  if (!/^[\p{L}\p{N}]+(?: [\p{L}\p{N}]+)*$/u.test(text) || text.normalize("NFC") !== text)
    throw new Error("Use only letters, numbers and single spaces");
  return text;
}

/**
 * One line of free text for a form: something to read, and nothing hidden. Refused are hidden, direction, unassigned and
 * blank-looking characters and any space but single ones. A joiner between two letters is allowed: Persian words need it.
 */
function phrase(value: unknown, max: number): string {
  const text = string(value, max);
  const plain = text.replace(/(?<=\p{L})\u200c(?=\p{L})/gu, "");
  if (
    !/[\p{L}\p{N}]/u.test(plain) ||
    /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/u.test(plain) ||
    /(?! )\p{Zs}|  /u.test(plain) ||
    text.trim() !== text ||
    text.normalize("NFC") !== text
  )
    throw new Error("Invalid setting text");
  return text;
}

/** The plugin gets its values in one object, so an ID can't be a name that every object has. */
function settingId(value: unknown): string {
  const id = identifier(value);
  if (["__proto__", "constructor", "prototype"].includes(id)) throw new Error("Invalid setting ID");
  return id;
}

export function tag(value: unknown): string {
  const text = string(value, 128);
  if (!/^[a-z0-9][a-z0-9.-]*@[1-9][0-9]*$/.test(text)) throw new Error("Invalid choice tag");
  return text;
}

export function identifier(value: unknown): string {
  const text = string(value, 128);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(text))
    throw new Error("Use only letters, numbers and . _ -, and start with a letter or number");
  return text;
}

function optionalText(value: unknown): string {
  if (typeof value !== "string") throw new Error("Invalid standard string");
  return value;
}

/** Parse the portable Agent Plugins manifest. Unknown namespace objects stay opaque. */
export function parseAgentPlugin(
  bytes: Uint8Array,
  namespaces: readonly string[] = [JAI_PLUGIN_NAMESPACE],
) {
  const raw = object(parseJson(bytes, 256 * 1024));
  if (raw.$schema !== AGENT_PLUGINS_SCHEMA) throw new Error("Unsupported Agent Plugins schema");
  const name = inField("name", () => string(raw.name, 64));
  if (!NAME.test(name)) throw new Error("Invalid standard name");
  const manifest: AgentPluginManifest = { $schema: AGENT_PLUGINS_SCHEMA, name, extensions: {} };
  for (const key of ["version", "description", "homepage", "repository", "license"] as const) {
    if (Object.hasOwn(raw, key)) {
      manifest[key] = optionalText(raw[key]);
    }
  }
  if (Object.hasOwn(raw, "author")) {
    const author = fields(raw.author, [], ["name", "email", "url"]);
    manifest.author = {};
    for (const key of ["name", "email", "url"] as const)
      if (Object.hasOwn(author, key)) manifest.author[key] = optionalText(author[key]);
  }
  if (Object.hasOwn(raw, "keywords")) manifest.keywords = list(raw.keywords, optionalText);
  if (Object.hasOwn(raw, "extensions")) {
    for (const [key, value] of Object.entries(object(raw.extensions))) {
      if (!NAMESPACE.test(key)) throw new Error("Invalid extension namespace");
      manifest.extensions[key] = object(value);
    }
  }
  return {
    manifest,
    unknownFields: Object.keys(raw).filter((key) => !Object.hasOwn(manifest, key)),
    unknownNamespaces: Object.keys(manifest.extensions).filter((key) => !namespaces.includes(key)),
  };
}

export interface AdmissionOptions {
  apiVersion: string;
  namespaces?: readonly string[];
}

export interface AdmittedManifest {
  namespace: string;
  manifest: JaiPluginManifest;
  compatible: boolean;
}

export function admitManifest(bytes: Uint8Array, options: AdmissionOptions): AdmittedManifest {
  const namespaces = options.namespaces ?? [JAI_PLUGIN_NAMESPACE];
  const { manifest: standard } = parseAgentPlugin(bytes, namespaces);
  unique([...namespaces], pathKey);
  const matches = namespaces.filter((name) => Object.hasOwn(standard.extensions, name));
  if (matches.length !== 1) throw new Error("Missing or ambiguous JAI namespace");
  const namespace = matches[0];
  const data = fields(
    standard.extensions[namespace],
    [
      "id",
      "version",
      "apiVersion",
      "label",
      "line",
      "publisher",
      "kinds",
      "choices",
      "things",
      "hosts",
      "programs",
      "operations",
      "settings",
      "where",
      "entry",
      "assets",
      "migrations",
    ],
    ["signIn", "routes", "accountPrefix", "model"],
  );
  const id = inField("id", () => pluginId(data.id));
  const packageVersion = inField("version", () => version(data.version));
  if (
    id.split("/")[1] !== standard.name ||
    packageVersion !== inField("version", () => version(standard.version))
  )
    throw new Error("name and version must match the id and version of the JAI part");
  const apiVersion = inField("apiVersion", () => string(data.apiVersion, 128));
  if (!semver.validRange(apiVersion) || !/[0-9]/.test(apiVersion))
    throw new Error("apiVersion: Must be an API range such as ^1.1.0");
  const kinds = inField("kinds", () => unique(list(data.kinds, (item) => oneOf(item, KINDS))));
  if (!kinds.length) throw new Error("Plugin must declare a kind");
  const entry = inField("entry", () => archivePath(string(data.entry)));
  if (!entry.startsWith(namespace + "/") || !entry.endsWith(".mjs"))
    throw new Error("Entry must be a namespace ESM module");
  const assets = inField("assets", () =>
    unique(
      list(data.assets, (item) => archivePath(string(item))),
      pathKey,
    ),
  );
  if (
    assets.some((asset) => !asset.startsWith(namespace + "/") || pathKey(asset) === pathKey(entry))
  )
    throw new Error("Asset outside namespace or overlaps entry");
  const choices = inField("choices", () =>
    unique(
      list(data.choices, (item) => {
        const choice = fields(item, ["kind", "tag"]);
        return { kind: oneOf(choice.kind, CHOICES), tag: tag(choice.tag) };
      }),
      (choice) => choice.kind + ":" + choice.tag,
    ),
  );
  if (choices.some((choice) => !kinds.includes(choice.kind)))
    throw new Error("Undeclared choice kind");
  const operations = inField("operations", () =>
    unique(
      list(data.operations, (item) => {
        const operation = fields(item, ["id", "effect", "default", "overrides"]);
        const overrides = fields(operation.overrides, [], ["ask", "auto", "bypass", "planner"]);
        return {
          id: identifier(operation.id),
          effect: oneOf(operation.effect, ["read", "change", "delete", "reaches-others"] as const),
          default: oneOf(operation.default, DECISIONS),
          overrides: Object.fromEntries(
            Object.entries(overrides).map(([key, value]) => [key, oneOf(value, DECISIONS)]),
          ),
        };
      }),
      (operation) => operation.id,
    ),
  );
  const settings = inField("settings", () =>
    unique(
      list(data.settings, (item) => {
        const setting = fields(
          item,
          ["id", "type", "packSettable"],
          ["title", "help", "choices", "default", "needed"],
        );
        const type = oneOf(setting.type, ["string", "number", "boolean", "secret"] as const);
        if (
          typeof setting.packSettable !== "boolean" ||
          (type === "secret" && setting.packSettable)
        )
          throw new Error("Invalid pack-setting declaration");
        const declared: SettingDeclaration = {
          id: inField("id", () => settingId(setting.id)),
          type,
          packSettable: setting.packSettable,
        };
        if (setting.title !== undefined)
          declared.title = inField("title", () => phrase(setting.title, 60));
        if (setting.help !== undefined)
          declared.help = inField("help", () => phrase(setting.help, 300));
        if (setting.choices !== undefined) {
          if (type !== "string" && type !== "number")
            throw new Error("Only a text or number setting can have choices");
          declared.choices = inField("choices", () =>
            unique(
              list(
                setting.choices,
                (item) => {
                  const choice = fields(item, ["value", "label"]);
                  if (!settingAccepts({ ...declared, choices: undefined }, choice.value))
                    throw new Error("Invalid setting choice");
                  return {
                    value: choice.value as string | number,
                    label: phrase(choice.label, 60),
                  };
                },
                64,
              ),
              (choice) => String(choice.value),
            ),
          );
          if (!declared.choices.length) throw new Error("Empty setting choices");
        }
        if (setting.default !== undefined) {
          if (!settingAccepts(declared, setting.default))
            throw new Error("Invalid setting default");
          declared.default = setting.default;
        }
        if (setting.needed !== undefined) {
          if (typeof setting.needed !== "boolean") throw new Error("Invalid needed setting");
          // A switch and a default always have a value, so nothing could be missing.
          if (setting.needed && (type === "boolean" || declared.default !== undefined))
            throw new Error("A needed setting can't be a switch or have a default");
          declared.needed = setting.needed;
        }
        return declared;
      }),
      (setting) => setting.id,
    ),
  );
  let signIn: SignInDeclaration | undefined;
  if (data.signIn !== undefined) {
    const raw = inField("signIn", () => fields(data.signIn, ["title"], ["help", "needed"]));
    if (raw.needed !== undefined && typeof raw.needed !== "boolean")
      throw new Error("Invalid sign-in declaration");
    signIn = {
      title: inField("signIn title", () => phrase(raw.title, 60)),
      ...(raw.help === undefined
        ? {}
        : { help: inField("signIn help", () => phrase(raw.help, 300)) }),
      ...(raw.needed === undefined ? {} : { needed: raw.needed }),
    };
  }
  const routes =
    data.routes === undefined ? [] : inField("routes", () => unique(list(data.routes, identifier)));
  const accountPrefix =
    data.accountPrefix === undefined || data.accountPrefix === null
      ? null
      : inField("accountPrefix", () => identifier(data.accountPrefix));
  const model =
    data.model === undefined
      ? undefined
      : inField("model", () => {
          if (!kinds.includes("provider")) throw new Error("Only a model plugin can have it");
          const raw = fields(data.model, ["pays"]);
          return {
            pays: inField("pays", () => oneOf(raw.pays, ["plan", "key", "free"] as const)),
          };
        });
  // JAI makes the names of a plugin with `model`, so it has none of its own.
  if (model && routes.length) throw new Error("routes: Leave it out when the plugin has model");
  if (model && accountPrefix !== null)
    throw new Error("accountPrefix: Leave it out when the plugin has model");
  const manifest: JaiPluginManifest = {
    id,
    version: packageVersion,
    apiVersion,
    label: inField("label", () => label(data.label)),
    line: inField("line", () => label(data.line)),
    publisher: inField("publisher", () => string(data.publisher, 128)),
    kinds,
    choices,
    routes,
    accountPrefix,
    things: inField("things", () => unique(list(data.things, identifier))),
    hosts: inField("hosts", () =>
      unique(
        list(data.hosts, (item) => {
          const host = string(item, 253);
          if (!/^(?:\*\.)?[a-z0-9.-]+(?::[1-9][0-9]{0,4})?$/.test(host))
            throw new Error("Invalid host declaration");
          return host;
        }),
      ),
    ),
    programs: inField("programs", () => unique(list(data.programs, (item) => string(item, 512)))),
    operations,
    settings,
    ...(signIn ? { signIn } : {}),
    ...(model ? { model } : {}),
    where: inField("where", () => oneOf(data.where, ["mac", "both"])),
    entry,
    assets,
    migrations: inField("migrations", () => unique(list(data.migrations, version))),
  };
  if (manifest.migrations.some((old) => !semver.lt(old, packageVersion)))
    throw new Error("Migration must name an older version");
  return {
    namespace,
    manifest,
    compatible: semver.satisfies(version(options.apiVersion), apiVersion),
  };
}
