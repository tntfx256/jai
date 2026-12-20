import type { CatalogEntry } from "./marketplace.ts";
export const STORE_PREFIX = "/store/v1";
export function metadataPath(
  kind: "delegation" | "index" | "revocations",
  extension: "json" | "sig",
) {
  return `${STORE_PREFIX}/${kind}.${extension}`;
}
/** Immutable URLs derived only from the verified catalog entry. */
export function artifactPath(entry: Pick<CatalogEntry, "kind" | "id" | "version" | "sha256">) {
  const [publisher, name] = entry.id.split("/");
  const version = entry.version;
  const category = entry.kind === "plugin" ? "packages" : "packs";
  const extension = entry.kind === "plugin" ? "jaiplugin" : "jaipack";
  return `${STORE_PREFIX}/${category}/${publisher}/${name}/${version}/${entry.sha256}.${extension}`;
}
export function publisherProofPath(entry: Pick<CatalogEntry, "proof">) {
  return `${STORE_PREFIX}/proofs/${entry.proof.sha256}.sig`;
}
export function continuityProofPath(entry: Pick<CatalogEntry, "proof">) {
  return entry.proof.continuitySha256
    ? `${STORE_PREFIX}/proofs/${entry.proof.continuitySha256}.sig`
    : null;
}
