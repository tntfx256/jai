import type { PublisherIdentity } from "@jai/plugin-api/marketplace";
import { parseJson } from "@jai/plugin-store/json";

/** JAI's own publisher identity, pinned by the website. Listings that match it are labelled "By JAI". */
export interface OfficialPublisher {
  id: string;
  lineage: string;
  keyIds: readonly string[];
}

export function parseOfficialPublisher(bytes: Uint8Array): OfficialPublisher {
  const data = parseJson(bytes, 16 * 1024) as Record<string, unknown> | null;
  if (
    !data ||
    typeof data !== "object" ||
    Array.isArray(data) ||
    Object.keys(data).some((key) => !["id", "lineage", "keyIds"].includes(key)) ||
    typeof data.id !== "string" ||
    !data.id ||
    typeof data.lineage !== "string" ||
    !data.lineage ||
    !Array.isArray(data.keyIds) ||
    !data.keyIds.length ||
    data.keyIds.length > 8 ||
    data.keyIds.some((key) => typeof key !== "string" || !/^[0-9a-f]{64}$/.test(key))
  )
    throw new Error("Invalid official publisher identity");
  return { id: data.id, lineage: data.lineage, keyIds: data.keyIds as string[] };
}

/**
 * Call only for an identity whose publisher proof has been verified. The publisher name and the
 * package ID prefix never count. Predecessor keys do not count either, so after a key change the
 * pinned file must list the new key.
 */
export function isOfficialPublisher(
  pinned: OfficialPublisher | undefined,
  identity: PublisherIdentity,
): boolean {
  return (
    !!pinned &&
    identity.policy === "ed25519" &&
    identity.publisherId === pinned.id &&
    identity.lineageId === pinned.lineage &&
    pinned.keyIds.includes(identity.keyId)
  );
}
