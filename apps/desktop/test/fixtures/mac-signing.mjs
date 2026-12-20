import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export const OFFICIAL_ID = "io.tntfx.jai.desktop";
export const DEVELOPMENT = {
  sha1: "A1".repeat(20),
  name: "Apple Development: Nick Example (ABCDE12345)",
};
export const DEVELOPER_ID = {
  sha1: "B2".repeat(20),
  name: "Developer ID Application: Acme Inc (QWERTY1234)",
};
const helpers = [
  "Electron Helper",
  "Electron Helper (GPU)",
  "Electron Helper (Plugin)",
  "Electron Helper (Renderer)",
];

/** Synthetic Mach-O inventory for the pinned Electron layout. No executable is run or signed. */
export async function appFixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), "jai-signing-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = path.join(root, "JAI.app");
  const code = async (relative) => {
    const file = path.join(app, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, Buffer.from("cffaedfe00000000", "hex"));
    return file;
  };
  const primary = [await code("Contents/MacOS/Electron")];
  for (const name of helpers)
    primary.push(await code(`Contents/Frameworks/${name}.app/Contents/MacOS/${name}`));
  for (const name of ["Electron Framework", "Mantle", "ReactiveObjC", "Squirrel"]) {
    const relative = `Contents/Frameworks/${name}.framework`;
    const folder = path.join(app, relative);
    primary.push(await code(`${relative}/Versions/A/${name}`));
    const items = [name, "Resources"];
    if (name === "Electron Framework") items.push("Libraries", "Helpers");
    await mkdir(path.join(folder, "Versions/A/Resources"));
    await symlink("A", path.join(folder, "Versions/Current"));
    for (const item of items) await symlink(`Versions/Current/${item}`, path.join(folder, item));
  }
  const standalone = [];
  for (const relative of [
    "Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libffmpeg.dylib",
    "Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libvk_swiftshader.dylib",
    "Contents/Frameworks/Electron Framework.framework/Versions/A/Helpers/app_shim_loader",
    "Contents/Frameworks/Electron Framework.framework/Versions/A/Helpers/chrome_crashpad_handler",
    "Contents/Frameworks/Squirrel.framework/Versions/A/Resources/ShipIt",
    "Contents/Resources/app/dist/file-move",
    "Contents/Resources/app/dist/reminders-helper",
    "Contents/Resources/app/dist/speech-helper",
    "Contents/Resources/app/node_modules/node-pty/prebuilds/darwin-arm64/pty.node",
    "Contents/Resources/app/node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper",
  ])
    standalone.push(await code(relative));
  return { app, root, code, standalone, primary };
}

export const requirementFor = (identity, bundleId) =>
  `designated => identifier "${bundleId}" and anchor apple generic and ${
    identity.name.startsWith("Developer ID Application:")
      ? "certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */ and certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */ and certificate leaf[subject.OU] = QWERTY1234"
      : `certificate leaf[subject.CN] = "${identity.name.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}" and certificate 1[field.1.2.840.113635.100.6.2.1] /* exists */`
  }`;

export function fakeSigner({
  app,
  identity = DEVELOPMENT,
  bundleId = OFFICIAL_ID,
  replies = {},
  notaryStatus = "Accepted",
}) {
  const team = identity.name.startsWith("Developer ID Application:") ? "QWERTY1234" : "ABCDE12345";
  const calls = [];
  const signed = new Map();
  const run = async (file, args, options) => {
    calls.push([file, ...args]);
    const target = args.at(-1);
    if (file === "/usr/bin/security") return { stdout: `  1) ${identity.sha1} "${identity.name}"` };
    if (file === "/usr/bin/codesign") {
      const step = args.includes("--sign")
        ? "sign"
        : args.includes("-r-")
          ? "requirement"
          : args.includes("-dv")
            ? "info"
            : args.includes("--entitlements")
              ? "entitlements"
              : "verify";
      const override = replies[step]?.(target, args);
      if (override !== undefined) return override;
      const suffix = ["helper", "helper.gpu", "helper.plugin", "helper.renderer"][
        helpers.findIndex((name) => path.basename(target) === `${name}.app`)
      ];
      const identifier =
        target === app ? bundleId : suffix ? `${bundleId}.${suffix}` : path.basename(target);
      if (step === "sign") {
        const i = args.indexOf("--entitlements");
        signed.set(target, i === -1 ? "" : readFileSync(args[i + 1], "utf8"));
      } else if (step === "requirement") return { stdout: requirementFor(identity, identifier) };
      else if (step === "info")
        return {
          stderr: `Identifier=${identifier}\nTeamIdentifier=${team}\nAuthority=${identity.name}\nCodeDirectory v=20500 size=669 flags=0x10000(runtime) hashes=1+1 location=embedded\nTimestamp=20 Dec 2026\n`,
        };
      else if (step === "entitlements") return { stdout: signed.get(target) };
    }
    if (file === "/usr/bin/plutil")
      return {
        stdout: JSON.stringify(
          Object.fromEntries(
            [...options.input.matchAll(/<key>([^<]+)<\/key>\s*<true\/>/g)].map((match) => [
              match[1],
              true,
            ]),
          ),
        ),
      };
    if (args.includes("submit")) return { stdout: JSON.stringify({ status: notaryStatus }) };
    return {};
  };
  return { run, calls, signed };
}
