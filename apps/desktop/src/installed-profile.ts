import { lstatSync, mkdirSync } from "node:fs";

/** Makes the installed desktop's profile folder, or takes the one there is if only its owner can read it. */
export function preparePrivateProfile(profile: string) {
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  const info = lstatSync(profile);
  if (!info.isDirectory() || info.isSymbolicLink() || info.mode & 0o077)
    throw new Error(
      "Unsafe installed profile: the folder must not exist yet, or be a folder of your own with mode 0700",
    );
}
