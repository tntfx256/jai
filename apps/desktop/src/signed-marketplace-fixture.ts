import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";

/** Native edges for the isolated signed acceptance fork. The official package excludes this module. */
export function signedMarketplaceFixture(profile: string, marker: string) {
  const actual = realpathSync(profile);
  const temporary = realpathSync(tmpdir());
  const rel = relative(temporary, actual);
  if (
    marker !== "jai-signed-fixture-adapter-v1" ||
    !rel.split(sep)[0]?.startsWith("jai-signed-marketplace-") ||
    isAbsolute(rel) ||
    lstatSync(actual).mode & 0o077
  )
    throw new Error("Signed fixture requires its isolated temporary profile");

  const control = () => {
    const path = join(actual, "fixture-control.json");
    const info = lstatSync(path);
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      info.nlink !== 1 ||
      info.mode & 0o077 ||
      info.size > 16_384
    )
      throw new Error("Unsafe signed fixture control");
    const value = JSON.parse(readFileSync(path, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("Invalid fixture control");
    return value as {
      now?: number;
      allow?: string[];
      local?: string;
      offline?: string[];
      crashAt?: string;
    };
  };
  const selected = (name: string) => {
    if (typeof name !== "string" || !name || isAbsolute(name))
      throw new Error("Invalid fixture selection");
    const root = realpathSync(join(actual, "fixture-input"));
    const target = realpathSync(join(root, name));
    const path = relative(root, target);
    if (!path || isAbsolute(path) || path === ".." || path.startsWith(".." + sep))
      throw new Error("Fixture selection escapes its input folder");
    return target;
  };
  return {
    now() {
      const value = control().now;
      if (value === undefined) return Date.now();
      if (!Number.isSafeInteger(value) || value <= 0) throw new Error("Invalid fixture clock");
      return value;
    },
    allow(operation: string) {
      const list = control().allow;
      return Array.isArray(list) && list.includes(operation);
    },
    pickLocal() {
      const name = control().local;
      return name === undefined ? null : selected(name);
    },
    pickOffline() {
      const names = control().offline;
      if (!names) return null;
      if (!Array.isArray(names) || names.length > 1024)
        throw new Error("Invalid fixture offline selection");
      return names.map(selected);
    },
    fault(phase: string) {
      if (control().crashAt === phase) {
        console.error(`Signed fixture crash at ${phase}`);
        process.kill(process.pid, "SIGKILL");
      }
    },
  };
}
