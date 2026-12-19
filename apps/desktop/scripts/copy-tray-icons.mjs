// Copies the menu bar icons (tray-icons/, cut by build-tray-icons.mjs) to dist/tray, beside main.js, where src/ghost-tray.ts reads them.
import { cpSync, mkdirSync } from "node:fs";
import path from "node:path";

const desktop = path.join(import.meta.dirname, "..");
mkdirSync(path.join(desktop, "dist"), { recursive: true });
cpSync(path.join(desktop, "tray-icons"), path.join(desktop, "dist/tray"), { recursive: true });
