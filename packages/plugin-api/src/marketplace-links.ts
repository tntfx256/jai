const PART = /^(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
export type InstallLink = { kind: "plugin" | "pack"; id: string };
function validPart(value: string): boolean {
  return value.length <= 64 && PART.test(value);
}
/** Strict canonical form. Encoding, queries, credentials, fragments and traversal have no use in an install intent. */
export function parseInstallLink(value: unknown): InstallLink | null {
  if (typeof value !== "string" || value.length > 160) return null;
  const match = /^jai:\/\/(install|install-pack)\/([^/]+)\/([^/]+)$/.exec(value);
  if (!match || !validPart(match[2]) || !validPart(match[3])) return null;
  return { kind: match[1] === "install" ? "plugin" : "pack", id: `${match[2]}/${match[3]}` };
}
export function installLink(intent: InstallLink): string {
  const path = `jai://${intent.kind === "plugin" ? "install" : "install-pack"}/${intent.id}`;
  if (!parseInstallLink(path)) throw new Error("Invalid Marketplace install link");
  return path;
}
