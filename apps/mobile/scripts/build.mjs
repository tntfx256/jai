// `pnpm --filter @jai/mobile build`: the web part of the phone app into dist/www (not committed): the page, the Worker, SQLite's
// wasm file and the page's HTML. `scripts/native-prepare.mjs` then puts it into the iOS and Android projects.
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { bundle, root } from "./bundle.mjs";

const out = join(root, "dist/www");
mkdirSync(out, { recursive: true });
const require = createRequire(import.meta.url);
// Public builds must not embed developer-owned account credentials.
const localConfig = join(root, "mobile.config.local.json");
const config = JSON.parse(
  readFileSync(
    existsSync(localConfig) ? localConfig : join(root, "mobile.config.example.json"),
    "utf8",
  ),
);
const applicationName =
  typeof config.appName === "string" && config.appName.trim() ? config.appName.trim() : "JAI";
const result = await bundle({ minify: true, clients: null, applicationName });
copyFileSync(
  join(dirname(require.resolve("@sqlite.org/sqlite-wasm/package.json")), "dist/sqlite3.wasm"),
  join(out, "sqlite3.wasm"),
);
copyFileSync(join(root, "src/app/index.html"), join(out, "index.html"));
// The screens' stylesheet: Tailwind over @jai/ui's registry and the sources that use its classes, then the tokens (as the Mac's renderer's).
const temp = mkdtempSync(join(tmpdir(), "jai-phone-css-"));
try {
  const built = join(temp, "ui.css");
  execFileSync(
    join(root, "node_modules/.bin/tailwindcss"),
    ["-i", "src/ui/app.css", "-o", built, "--minify"],
    {
      cwd: root,
      stdio: "inherit",
    },
  );
  writeFileSync(
    join(out, "app.css"),
    [
      built,
      require.resolve("@jai/ui/tokens.css"),
      require.resolve("@jai/working-sign/working-sign.css"),
    ]
      .map((file) => readFileSync(file, "utf8"))
      .join("\n"),
  );
} finally {
  rmSync(temp, { recursive: true, force: true });
}
const size = (name) => result.metafile.outputs[`dist/www/${name}`]?.bytes ?? 0;
console.log(
  `Built the phone app: worker ${(size("worker.js") / 1024 / 1024).toFixed(2)} MB, page ${(size("main.js") / 1024).toFixed(0)} KB, screens ${(size("ui.js") / 1024).toFixed(0)} KB (minified), in ${out}`,
);
