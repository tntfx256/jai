// Records the raw accessibility tree (Accessibility.getFullAXTree) of each page of the local test site under the real Electron,
// through the driver's own CDP session, into test/fixtures/ax/<page>.json. The snapshot renderer's golden tests render those files, so
// they must come from the Electron the app ships with. Run it again after an Electron upgrade, and review the diff:
//   pnpm --filter @jai/desktop capture:ax          (all pages)
//   pnpm --filter @jai/desktop capture:ax form     (pages whose name contains "form")
// Hidden window, own temporary user-data folder; nothing else on the Mac is touched.
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { BOOTSTRAP } from "../test/fixtures/run-electron.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const electron = createRequire(join(root, "package.json"))("electron");
const only = process.argv.slice(2);

const temp = await mkdtemp(join(tmpdir(), "jai-capture-ax-"));
try {
  const app = join(temp, "app");
  const report = join(temp, "report.txt");
  await mkdir(app);
  await build({
    entryPoints: [join(root, "src", "browser-cdp.ts")],
    bundle: true,
    format: "cjs",
    platform: "node",
    outfile: join(app, "browser-cdp.cjs"),
    logLevel: "silent",
  });
  // As the Electron tests start theirs: a crash must not put up Electron's error box in front of whoever is working.
  await copyFile(join(root, "scripts", "capture-ax-main.cjs"), join(app, "fixture.cjs"));
  await writeFile(join(app, "main.cjs"), BOOTSTRAP);
  await writeFile(
    join(app, "package.json"),
    JSON.stringify({ name: "capture-ax", main: "main.cjs" }),
  );
  const child = spawn(
    electron,
    [
      app,
      `--user-data-dir=${join(temp, "data")}`,
      "--no-sandbox-warnings",
      ...only.map((name) => `--only=${name}`),
    ],
    {
      stdio: "inherit",
      env: {
        ...process.env,
        JAI_AX_OUT: join(root, "test", "fixtures", "ax"),
        JAI_FIXTURES: join(root, "test", "fixtures"),
        // Where a crash or a violation leaves its note before the app exits (what it prints can be lost: see BOOTSTRAP).
        JAI_FIXTURE_REPORT: report,
      },
    },
  );
  const code = await new Promise((done) => child.on("exit", done));
  const notes = (await readFile(report, "utf8").catch(() => "")).trimEnd();
  if (notes) console.error(notes);
  process.exitCode = code ?? 1;
  if (notes && !process.exitCode) process.exitCode = 1;
} finally {
  await rm(temp, { recursive: true, force: true });
}
