// Require one canonical spelling, including on case-insensitive and Unicode-normalizing filesystems.
export function archivePath(path: string): string {
  if (
    !path ||
    path.length > 512 ||
    path.normalize("NFC") !== path ||
    /[\\\x00-\x1f\x7f:*?"<>|]/u.test(path) ||
    path
      .split("/")
      .some(
        (part) =>
          !part ||
          part.length > 120 ||
          part === "." ||
          part === ".." ||
          /[. ]$/u.test(part) ||
          /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part) ||
          part === "__MACOSX" ||
          part === ".DS_Store",
      )
  )
    throw new Error("Unsafe archive path");
  return path;
}

export function pathKey(path: string): string {
  // A conservative key also catches expansion-based Unicode case aliases.
  return path.normalize("NFD").toUpperCase().toLowerCase();
}
