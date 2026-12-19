import path from "node:path";
import { realpathSync } from "node:fs";

/** The engine calls Settings > Plugins reads (packages/engine/src/index.ts). */
type InstructionsEngine = {
  instructionsStatus(): {
    value: string;
    defaultTag: string;
    override?: string;
    unknownSaved?: string;
  };
  instructionsScope(): "global" | "local";
  instructionsFound(): Promise<{
    files: { source: string; kind: "guide" | "import" | "rule" }[];
    skipped: { source: string; reason: string }[];
  } | null>;
};

const notes = { import: "imported", rule: "a rule" } as const;

/** A path under home as `~/…`, as Codex's /status shows it; home is matched as given and as its real path. */
export function tildePath(file: string, home: string) {
  const homes = [home];
  try {
    homes.push(realpathSync(home));
  } catch {}
  for (const root of homes) {
    const relative = path.relative(root, file);
    if (relative && !relative.startsWith("..") && !path.isAbsolute(relative))
      return `~/${relative.split(path.sep).join("/")}`;
  }
  return file;
}

/**
 * What Settings > Plugins shows (`jai:instructions-status`): the choice in use, the default, the launch switch that fixes it, the scope,
 * and the files every chat gets with what was skipped. `files` is null when they couldn't be looked for.
 */
export async function instructionsStatusFor(engine: InstructionsEngine, home: string) {
  const { value, defaultTag, override, unknownSaved } = engine.instructionsStatus();
  const found = await engine.instructionsFound().catch(() => null);
  return {
    value,
    defaultTag,
    scope: engine.instructionsScope(),
    ...(override ? { launchSwitch: override } : {}),
    ...(unknownSaved ? { unknownSaved } : {}),
    files: found
      ? found.files.map(({ source, kind }) => ({
          path: tildePath(source, home),
          ...(kind === "guide" ? {} : { note: notes[kind] }),
        }))
      : null,
    skipped: (found?.skipped ?? []).map(({ source, reason }) => ({
      path: tildePath(source, home),
      reason,
    })),
  };
}
