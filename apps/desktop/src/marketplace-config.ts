import { createPublicKey, type KeyObject } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { parseJson } from "@jai/plugin-store/json";
import type { PublisherIdentity } from "@jai/plugin-api/marketplace";

export interface MarketplaceConfig {
  origin: URL;
  root: KeyObject;
  officialPublisher: { id: string; lineage: string; keyIds: readonly string[] };
}
/** Public configuration is supplied by the release operator, or explicitly by a local source run. */
export function readMarketplaceConfig(file: string, localSource: boolean): MarketplaceConfig {
  if (!isAbsolute(file)) throw new Error("Absolute Marketplace configuration path required");
  const info = lstatSync(file);
  if (!info.isFile() || info.isSymbolicLink() || info.size > 16 * 1024)
    throw new Error("Invalid Marketplace configuration file");
  const data = parseJson(readFileSync(file), 16 * 1024) as Record<string, unknown>;
  if (
    !data ||
    typeof data !== "object" ||
    Array.isArray(data) ||
    typeof data.origin !== "string" ||
    typeof data.rootPublicKey !== "string" ||
    Object.keys(data).some((key) => !["origin", "rootPublicKey", "officialPublisher"].includes(key))
  )
    throw new Error("Invalid Marketplace configuration");
  const origin = new URL(data.origin);
  if (
    origin.username ||
    origin.password ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash ||
    (origin.protocol !== "https:" &&
      !(
        localSource &&
        origin.protocol === "http:" &&
        ["127.0.0.1", "[::1]"].includes(origin.hostname)
      ))
  )
    throw new Error("Invalid Marketplace origin");
  const der = Buffer.from(data.rootPublicKey, "base64");
  if (der.toString("base64") !== data.rootPublicKey)
    throw new Error("Invalid Marketplace root key encoding");
  const root = createPublicKey({ key: der, format: "der", type: "spki" });
  if (root.asymmetricKeyType !== "ed25519") throw new Error("Marketplace root must be Ed25519");
  const publisher = data.officialPublisher as Record<string, unknown> | undefined;
  if (
    !publisher ||
    typeof publisher.id !== "string" ||
    typeof publisher.lineage !== "string" ||
    !Array.isArray(publisher.keyIds) ||
    !publisher.keyIds.length ||
    publisher.keyIds.length > 8 ||
    publisher.keyIds.some((key) => typeof key !== "string" || !/^([0-9a-f]{64})$/.test(key)) ||
    Object.keys(publisher).some((key) => !["id", "lineage", "keyIds"].includes(key))
  )
    throw new Error("Invalid official publisher identity");
  return {
    origin,
    root,
    officialPublisher: {
      id: publisher.id,
      lineage: publisher.lineage,
      keyIds: [...publisher.keyIds] as string[],
    },
  };
}
export function isOfficialPublisher(
  config: MarketplaceConfig,
  identity: PublisherIdentity,
  verifiedPredecessors: readonly string[] = [],
): boolean {
  return (
    identity.policy === "ed25519" &&
    identity.publisherId === config.officialPublisher.id &&
    identity.lineageId === config.officialPublisher.lineage &&
    [identity.keyId, ...verifiedPredecessors].some((key) =>
      config.officialPublisher.keyIds.includes(key),
    )
  );
}
