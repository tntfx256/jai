// Cuts the menu bar icons (src/ghost-tray.ts) from the logo: renderer/src/bird.svg is the one source. Run `pnpm --filter @jai/desktop tray-icons`
// after the logo changes and commit the PNGs in tray-icons/; `pnpm build` copies them to dist/tray (scripts/copy-tray-icons.mjs).
//   jaiTemplate.png       the bird knocked out of a filled rounded square: Ghost mode off
//   jai-ghostTemplate.png the bird alone, stroke only: Ghost mode on
// Each is 18 pt, with an @2x beside it. They are template images (black and alpha): macOS tints them for the light and dark bar. The forms and
// the stroke weight (72 in the logo's 1064-unit box, the logo's own is 56) are those drawn in docs/design/ghost-mode.md (JaiMark).
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";

const desktop = path.join(import.meta.dirname, "..");
const electron = createRequire(path.join(desktop, "package.json"))("electron");
execFileSync(electron, [path.join(import.meta.dirname, "tray-icons-main.cjs")], {
  stdio: "inherit",
  env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined },
});
