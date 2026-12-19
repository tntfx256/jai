#!/usr/bin/env node
import { open } from "node:fs/promises";
import { parseTheme, resolveTheme, THEME_MAX_BYTES } from "./index.ts";

const [command, file, ...extra] = process.argv.slice(2);
if (command !== "validate" || !file || extra.length) {
  console.error("Usage: jai-theme validate <file.jaitheme>");
  process.exitCode = 1;
} else {
  try {
    const descriptor = await open(file, "r");
    let text: string;
    try {
      const stat = await descriptor.stat();
      if (!stat.isFile()) throw new Error("Choose a theme file.");
      if (stat.size > THEME_MAX_BYTES) throw new Error("Theme exceeds the 64 KiB limit.");
      // The file can change after stat, so still bound the actual read.
      const buffer = Buffer.alloc(THEME_MAX_BYTES + 1);
      let used = 0;
      while (used < buffer.byteLength) {
        const { bytesRead } = await descriptor.read(buffer, used, buffer.byteLength - used, null);
        if (!bytesRead) break;
        used += bytesRead;
      }
      if (used > THEME_MAX_BYTES) throw new Error("Theme exceeds the 64 KiB limit.");
      text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, used));
    } finally {
      await descriptor.close();
    }
    const theme = parseTheme(text);
    console.log(`${theme.name} ${theme.version} (${theme.id}) is valid.`);
    for (const mode of ["light", "dark"] as const) {
      const resolved = resolveTheme(theme, mode);
      for (const issue of resolved.substitutions)
        console.log(`Protected color fallback: ${issue.message}`);
      for (const issue of resolved.warnings) console.log(`Contrast warning: ${issue.message}`);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Cannot validate theme.");
    process.exitCode = 1;
  }
}
