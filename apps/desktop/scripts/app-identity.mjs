import { createHash } from "node:crypto";
import path from "node:path";

const checkoutRoot = path.resolve(import.meta.dirname, "../../..");

/** A checkout builds into its own application and keychain namespace unless the official identity is explicitly selected. */
export function packageIdentity(
  forkId = process.env.JAI_FORK_ID,
  { official = process.env.JAI_OFFICIAL_PACKAGE === "1", root = checkoutRoot } = {},
) {
  if (official) {
    if (forkId) throw Error("Choose an official package or a fork identifier.");
    return { bundle: "io.tntfx.jai.desktop", name: "jai-desktop", display: "JAI", official: true };
  }
  const id =
    forkId ||
    `com.jai.fork.f${createHash("sha256").update(path.resolve(root)).digest("hex").slice(0, 16)}`;
  if (!/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*){2,}$/.test(id) || id.startsWith("io.tntfx.jai"))
    throw Error(
      "JAI_FORK_ID must be a unique reverse-DNS identifier outside the official JAI namespace.",
    );
  return { bundle: id, name: `jai-fork-${id}`, display: `JAI Fork (${id})`, official: false };
}
