// Produce a dependency inventory for the installed, frozen workspace. No package paths or registry URLs are emitted.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const graph = JSON.parse(
  execFileSync("pnpm", ["list", "--recursive", "--depth", "Infinity", "--json"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 128 * 1024 * 1024,
  }),
);
const components = new Map();
const edges = new Map();
const uninstalled = new Set();
function collect(name, info) {
  if (!info.path || !info.version) throw Error(`Missing installed dependency metadata for ${name}`);
  const file = path.join(info.path, "package.json");
  // pnpm lists lockfile entries for optional packages on other platforms, even when absent locally.
  if (!existsSync(file)) {
    uninstalled.add(`${name}@${info.version}`);
    return null;
  }
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  const ref = `${manifest.name}@${manifest.version}`;
  if (!components.has(ref)) {
    components.set(ref, {
      type: "library",
      "bom-ref": ref,
      name: manifest.name,
      version: manifest.version,
      ...(typeof manifest.license === "string"
        ? { licenses: [{ license: { name: manifest.license } }] }
        : {}),
    });
    edges.set(ref, new Set());
  }
  const links = edges.get(ref);
  for (const [dependency, child] of Object.entries({
    ...info.dependencies,
    ...info.devDependencies,
    ...info.optionalDependencies,
  })) {
    const target = collect(dependency, child);
    if (target) links.add(target);
  }
  return ref;
}
for (const project of graph) collect(project.name, project);
const byRef = (a, b) => a["bom-ref"].localeCompare(b["bom-ref"]);
const componentsList = [...components.values()].sort(byRef);
const dependencies = [...edges]
  .sort(([a], [b]) => a.localeCompare(b))
  .map(([ref, dependsOn]) => ({ ref, dependsOn: [...dependsOn].sort() }));
const lockHash = createHash("sha256")
  .update(readFileSync(path.join(root, "pnpm-lock.yaml")))
  .digest("hex");
console.log(
  JSON.stringify(
    {
      bomFormat: "CycloneDX",
      specVersion: "1.6",
      version: 1,
      metadata: {
        properties: [
          { name: "jai:pnpm-lock-sha256", value: lockHash },
          {
            name: "jai:uninstalled-lockfile-entries",
            value: JSON.stringify([...uninstalled].sort()),
          },
        ],
      },
      components: componentsList,
      dependencies,
    },
    null,
    2,
  ),
);
