import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { releaseMac, nestedCode } from "../scripts/release-mac.mjs";

const app = "/tmp/JAI.app";
const options = {
  app,
  nestedCode: [`${app}/Contents/MacOS/helper`],
  identity: "Developer ID Application: Example (ABCDEFGHIJ)",
  notaryProfile: "fixture",
  archive: "/tmp/JAI.zip",
};

test("release signing rejects invalid inputs before executing commands", async () => {
  const calls = [];
  await assert.rejects(
    releaseMac({
      ...options,
      identity: "Apple Development: Example",
      run: (...args) => calls.push(args),
    }),
  );
  assert.equal(calls.length, 0);
});

test("release signing verifies nested code and staples before making the final ZIP", async () => {
  const calls = [];
  await releaseMac({
    ...options,
    run: async (file, args) => {
      calls.push([file, ...args]);
      return { stdout: JSON.stringify({ status: "Accepted" }) };
    },
  });
  assert.deepEqual(calls[0].slice(1, 6), [
    "--force",
    "--options",
    "runtime",
    "--timestamp",
    "--sign",
  ]);
  const submit = calls.findIndex((call) => call.includes("submit"));
  const staple = calls.findIndex((call) => call.includes("staple"));
  const validate = calls.findIndex((call) => call.includes("validate"));
  assert.ok(submit < staple && staple < validate);
  assert.equal(calls.at(-1)[0], "/usr/bin/ditto");
});

test("notary failure stops release before stapling", async () => {
  const calls = [];
  await assert.rejects(
    releaseMac({
      ...options,
      run: async (file, args) => {
        calls.push([file, ...args]);
        if (args.includes("submit")) throw Error("notary failed");
      },
    }),
    /notary failed/,
  );
  assert.ok(!calls.some((call) => call.includes("staple")));
});

test("a completed but rejected notary submission never staples", async () => {
  const calls = [];
  await assert.rejects(
    releaseMac({
      ...options,
      run: async (file, args) => {
        calls.push([file, ...args]);
        return { stdout: JSON.stringify({ status: "Invalid" }) };
      },
    }),
    /did not accept/,
  );
  assert.ok(!calls.some((call) => call.includes("staple")));
});

test("nested code enumeration finds Mach-O and signs bundles after their contents", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "jai-code-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = path.join(root, "JAI.app");
  const helper = path.join(app, "Contents", "Frameworks", "Helper.app");
  await mkdir(path.join(helper, "Contents", "MacOS"), { recursive: true });
  const executable = path.join(helper, "Contents", "MacOS", "helper");
  await writeFile(executable, Buffer.from("cffaedfe00000000", "hex"));
  await symlink("/tmp", path.join(helper, "Contents", "external"));
  assert.deepEqual(await nestedCode(app), [executable, helper]);
});
