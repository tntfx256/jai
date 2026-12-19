import { execFileSync } from "node:child_process";
import { join } from "node:path";

if (process.platform === "darwin") {
  const desktop = join(import.meta.dirname, "..");
  execFileSync(
    "/usr/bin/clang",
    [
      "-Wall",
      "-Wextra",
      "-Werror",
      "-O2",
      join(desktop, "file-helper/move.c"),
      "-o",
      join(desktop, "dist/file-move"),
    ],
    { stdio: "inherit" },
  );
}
