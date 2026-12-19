import { createRequire } from "node:module";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
const root = resolve(import.meta.dirname, "..");
const destination = resolve(process.argv[2] ?? join(root, "release/core-packages"));
mkdirSync(destination, { recursive: true });
const work = mkdtempSync(join(tmpdir(), "jai-core-pack-"));
const desktopRequire = createRequire(join(root, "apps/desktop/package.json"));
const esbuild = desktopRequire("esbuild");
const writeManifest = (dir, manifest) =>
  writeFileSync(join(dir, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
const common = {
  version: "0.1.0",
  license: "Apache-2.0",
  type: "module",
  engines: { node: "26.15.1" },
  files: ["dist", "LICENSE", "NOTICE", "THIRD_PARTY_NOTICES.md"],
};
const legal = (dir) => {
  for (const file of ["LICENSE", "NOTICE", "THIRD_PARTY_NOTICES.md"])
    cpSync(join(root, file), join(dir, file));
};
const pack = (dir) =>
  execFileSync("pnpm", ["pack", "--pack-destination", destination], { cwd: dir, stdio: "inherit" });
const exports = {
  "./schema.json": "./schema.json",
  ".": "./dist/index.js",
  "./protocol": "./dist/protocol.js",
  "./types": { types: "./dist/types.d.ts" },
  "./node": "./dist/node.js",
};
try {
  const client = join(work, "client");
  mkdirSync(client);
  cpSync(join(root, "packages/core-client/dist"), join(client, "dist"), {
    recursive: true,
    filter: (path) => !path.endsWith(".tsbuildinfo"),
  });
  cpSync(join(root, "packages/core-client/schema.json"), join(client, "schema.json"));
  legal(client);
  writeManifest(client, {
    ...common,
    name: "@tntfx/jai-core-client",
    files: [...common.files, "schema.json"],
    exports,
  });
  pack(client);
  for (const fixture of [false, true]) {
    const dir = join(work, fixture ? "fixture" : "core");
    const dist = join(dir, "dist");
    mkdirSync(dist, { recursive: true });
    const entries = fixture
      ? { "fixture-cli": join(root, "packages/core/src/fixture-cli.ts") }
      : {
          index: join(root, "packages/core/src/index.ts"),
          cli: join(root, "packages/core/src/cli.ts"),
        };
    await esbuild.build({
      entryPoints: entries,
      outdir: dist,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node26",
      external: ["@tntfx/jai-core-client", "@tntfx/jai-core-client/*", "ignore"],
      banner: {
        js: 'import { createRequire as __jaiRequire } from "node:module"; const require = __jaiRequire(import.meta.url);',
      },
      legalComments: "linked",
    });
    for (const file of ["embedding.swift", "pdf-extract.swift", "speech-helper.swift"])
      cpSync(join(root, "packages/engine/src", file), join(dist, file));
    if (!fixture) {
      for (const file of ["index.d.ts", "keychain.d.ts"])
        cpSync(join(root, "packages/core/dist", file), join(dist, file));
      if (process.platform === "darwin")
        execFileSync(
          "swiftc",
          [
            "-O",
            join(root, "packages/core/native/keychain.swift"),
            "-o",
            join(dist, "keychain-helper"),
          ],
          { stdio: "inherit" },
        );
    }
    const command = fixture ? "jai-core-fixture" : "jai-core";
    const entry = fixture ? "fixture-cli.js" : "cli.js";
    chmodSync(join(dist, entry), 0o755);
    const ignoreVersion = JSON.parse(
      readFileSync(join(root, "packages/plugins/files/package.json"), "utf8"),
    ).dependencies.ignore;
    legal(dir);
    writeManifest(dir, {
      ...common,
      name: fixture ? "@tntfx/jai-core-fixture" : "@tntfx/jai-core",
      ...(!fixture
        ? { exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } } }
        : {}),
      bin: { [command]: `./dist/${entry}` },
      dependencies: { "@tntfx/jai-core-client": "0.1.0", ignore: ignoreVersion },
    });
    pack(dir);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
