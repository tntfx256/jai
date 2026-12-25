import { existsSync, lstatSync, readFileSync } from "node:fs";
import { sourceNames } from "@jai/plugin-api/marketplace";
import { isAbsolute, join } from "node:path";
import type { InstalledBinding } from "@jai/plugin-host/supervisor";
import type { InstalledVersion } from "@jai/plugin-store/ledger";
import type { ReviewedProvider } from "@jai/plugin-host/installed-providers";
import type { NativeModelConfiguration } from "@jai/plugin-host/native-model-services";
import { pickOnlyPolicy } from "@jai/plugin-host/claims";
import { parseJson } from "@jai/plugin-store/json";

const ID = /^[a-zA-Z0-9][a-zA-Z0-9._:/+@-]{0,255}$/;
const PROVIDER = /^[a-z][a-z0-9-]{0,63}$/;
const HASH = /^[a-f0-9]{64}$/;
const RESERVED = new Set(["codex", "chatgpt", "openrouter", "orcarouter", "claude", "antigravity"]);
const object = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === "object" && !Array.isArray(value));
const text = (value: unknown): value is string => typeof value === "string" && ID.test(value);
const absolute = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 4096 && isAbsolute(value) && !value.includes("\0");
const strings = (value: unknown, check: (item: unknown) => boolean): value is string[] =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.length <= 128 &&
  value.every(check) &&
  new Set(value).size === value.length;
const exact = (value: Record<string, unknown>, keys: string[]) =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

/** Explicit developer/operator review of an exact artifact. This file contains no credential values. */
export function providerReviews(
  profile: string,
  nativeKey: (binding: InstalledBinding) => Promise<string | null>,
) {
  const file = join(profile, "provider-reviews.json");
  const reviews = new Map<string, Record<string, unknown>>();
  if (existsSync(file)) {
    const info = lstatSync(file);
    if (!info.isFile() || info.isSymbolicLink() || info.mode & 0o077 || info.size > 128 * 1024)
      throw new Error("Unsafe provider review file");
    const data = parseJson(readFileSync(file), 128 * 1024);
    if (!Array.isArray(data) || data.length > 64) throw new Error("Invalid provider reviews");
    for (const review of data) {
      if (
        !object(review) ||
        !text(review.id) ||
        typeof review.sha256 !== "string" ||
        !HASH.test(review.sha256)
      )
        throw new Error("Invalid provider review");
      const key = `${review.id}:${review.sha256}`;
      if (reviews.has(key)) throw new Error("Duplicate provider review");
      reviews.set(key, review);
    }
  }
  const native = new Map<string, NativeModelConfiguration>();
  const configured = (binding: InstalledBinding) =>
    native.get(`${binding.principal}:${binding.sha256}`);
  const review = (
    binding: InstalledBinding,
    version: InstalledVersion,
  ): ReviewedProvider | undefined => {
    const data = reviews.get(`${binding.id}:${binding.sha256}`);
    if (!data) return;
    const manifest = version.manifest;
    const { providers } = sourceNames(manifest);
    const provider = providers[0];
    // PROVIDER refuses a plugin ID, so a review by hand can't start a plugin with `model`.
    if (providers.length !== 1 || !PROVIDER.test(provider))
      throw new Error("Invalid provider route");
    if (data.kind === "generic") {
      if (
        binding.id.startsWith("jai/") ||
        RESERVED.has(provider) ||
        !exact(data, ["id", "sha256", "kind", "billing", "accounts", "routes"]) ||
        (data.billing !== "api-key" && data.billing !== "subscription") ||
        !Array.isArray(data.accounts) ||
        data.accounts.length === 0 ||
        data.accounts.length > 64 ||
        !Array.isArray(data.routes) ||
        data.routes.length === 0 ||
        data.routes.length > 256
      )
        throw new Error("Invalid generic provider review");
      const accounts = data.accounts.map((account: unknown) => {
        if (
          !object(account) ||
          !exact(account, ["id", "identity"]) ||
          !text(account.id) ||
          !text(account.identity) ||
          !account.id.startsWith(provider + ":")
        )
          throw new Error("Invalid approved provider account");
        return { id: account.id, identity: account.identity };
      });
      if (
        new Set(accounts.map(({ id }) => id)).size !== accounts.length ||
        new Set(accounts.map(({ identity }) => identity)).size !== accounts.length
      )
        throw new Error("Duplicate approved provider account");
      const routes = data.routes.map((route: unknown) => {
        if (
          !object(route) ||
          !exact(route, ["id", "model", "accountId"]) ||
          !text(route.id) ||
          !route.id.startsWith(provider + ":") ||
          !text(route.model) ||
          !text(route.accountId) ||
          !accounts.some(({ id }) => id === route.accountId)
        )
          throw new Error("Invalid approved provider model");
        return {
          id: route.id,
          provider,
          model: route.model,
          accountId: route.accountId,
          aliases: [],
          free: false,
        };
      });
      if (new Set(routes.map(({ id }) => id)).size !== routes.length)
        throw new Error("Duplicate approved model");
      return { kind: "generic", policy: pickOnlyPolicy(provider, data.billing), accounts, routes };
    }
    if (
      data.kind !== "native" ||
      !["claude", "antigravity"].includes(provider) ||
      binding.id !== `jai/${provider}` ||
      version.source === "marketplace" ||
      !exact(data, [
        "id",
        "sha256",
        "kind",
        "mode",
        "accountId",
        "command",
        "home",
        "path",
        "models",
      ]) ||
      (data.mode !== "native-login" && data.mode !== "api-key") ||
      !text(data.accountId) ||
      !data.accountId.startsWith(provider + ":") ||
      !absolute(data.command) ||
      !absolute(data.home) ||
      !strings(data.path, absolute) ||
      !strings(data.models, text)
    )
      throw new Error("Invalid native provider review");
    let configuration = configured(binding);
    if (!configuration) {
      const home =
        data.mode === "api-key"
          ? join(profile, "native-models", binding.principal, "home")
          : data.home;
      configuration = {
        provider: provider as NativeModelConfiguration["provider"],
        mode: data.mode,
        billing: data.mode === "api-key" ? "api-key" : "subscription",
        accountId: data.accountId,
        command: data.command,
        home,
        tmp: join(profile, "native-models", binding.principal, "tmp"),
        path: [...data.path],
        models: [...data.models],
        ...(data.mode === "api-key" ? { readKey: () => nativeKey(binding) } : {}),
      };
      native.set(`${binding.principal}:${binding.sha256}`, configuration);
    }
    return { kind: "native", configuration };
  };
  return { review, configuration: configured };
}
