// Compiles dictation's Swift helper (packages/engine/src/speech-helper.swift) to dist/speech-helper, next to main.js, which is where
// main.ts looks for it and what the Mac package ships (docs/voice-plan.md, Step 2). `pnpm build` runs this, so a run from source and
// the package both use a binary built here; the app never compiles at run time. A build whose source and target are unchanged keeps
// the binary it has. Without the Command Line Tools, or on a Mac whose SDK has no SpeechAnalyzer, the build goes on without it and
// dictation says it is not available; `pnpm package:mac` refuses to package without it.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { arch } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  SPEECH_HELPER_MIN_MACOS,
  compileSpeechHelper,
  speechHelperSource,
} from "@jai/engine/speech-helper";

export const speechHelperPath = path.join(import.meta.dirname, "..", "dist", "speech-helper");

/** Builds the helper unless the one in dist/ was built from the same source for the same target. True when a binary is there. */
export async function buildSpeechHelper({ output = speechHelperPath, log = console } = {}) {
  if (process.platform !== "darwin") return false;
  const target = `${arch() === "x64" ? "x86_64" : "arm64"}-apple-macos${SPEECH_HELPER_MIN_MACOS}`;
  const stamp = `${output}.sha256`;
  const hash = createHash("sha256")
    .update(readFileSync(speechHelperSource()))
    .update(target)
    .digest("hex");
  if (existsSync(output) && existsSync(stamp) && readFileSync(stamp, "utf8") === hash) return true;
  rmSync(stamp, { force: true });
  if (!(await compileSpeechHelper(output))) {
    rmSync(output, { force: true });
    log.warn(
      "Dictation's helper was not built (no /usr/bin/swiftc, or an SDK without SpeechAnalyzer): dictation will say it is not available.",
    );
    return false;
  }
  writeFileSync(stamp, hash);
  log.log(`Built the dictation helper for ${target}.`);
  return true;
}

// Only when run as the script, as package-mac.mjs checks it (the real path: argv[1] keeps symlinks).
const runAsScript = () => {
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
};
if (runAsScript()) await buildSpeechHelper();
