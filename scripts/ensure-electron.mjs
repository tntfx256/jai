// Electron's package has no install script: its program is fetched (from ~/Library/Caches/electron, or the network) the first time
// something loads the package. On a fresh install the test files would do that all at once and some would fail, because the copies being
// unpacked collide ("File exists"). So the test scripts load it once here, before any of them starts.
import { existsSync } from "node:fs";
import { createRequire } from "node:module";

try {
  // The desktop package's Electron: the copy its tests run.
  const path = createRequire(new URL("../apps/desktop/package.json", import.meta.url))("electron");
  if (!existsSync(path)) throw new Error(`${path} does not exist`);
} catch {
  // What went wrong is printed above by Electron's own installer; its advice (delete the package) is not needed.
  console.error(
    "Electron's program is missing and could not be fetched, so the tests that need it cannot run. " +
      "Run `pnpm exec install-electron` (it needs the network unless ~/Library/Caches/electron has it), then try again.",
  );
  process.exitCode = 1;
}
