// The installed desktop refuses a profile folder that others can read, and says what the folder has to be.
import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { preparePrivateProfile } from "../src/installed-profile.ts";

test("a new profile folder is private, and one that is open to others is refused with what it needs", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "jai-profile-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const profile = join(root, "new");
  preparePrivateProfile(profile);
  assert.equal((await stat(profile)).mode & 0o777, 0o700);
  await chmod(profile, 0o755);
  assert.throws(() => preparePrivateProfile(profile), /must not exist yet, or .* mode 0700/);
});
