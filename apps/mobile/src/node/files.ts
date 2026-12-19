// Which file stands in for which Node module. Data only: the build and the tests both read it, so they cannot disagree.
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));

export const aliasFiles: Record<string, string> = {
  "node:child_process": "child_process.ts",
  "node:crypto": "crypto.ts",
  "node:events": "events.ts",
  "node:fs": "fs.ts",
  "node:fs/promises": "fs-promises.ts",
  "node:http": "http.ts",
  "node:net": "net.ts",
  "node:os": "os.ts",
  "node:path": "path.ts",
  "node:sqlite": "sqlite.ts",
  "node:timers/promises": "timers-promises.ts",
  "node:url": "url.ts",
  "node:util": "util.ts",
  "node:zlib": "zlib.ts",
  // Not `node:` names: a dependency (yaml) imports these bare, and nothing in a Worker supplies them.
  buffer: "buffer.ts",
  process: "process.ts",
};

export const aliasPath = (module: string): string => `${here}${aliasFiles[module]}`;
