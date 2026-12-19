import test from "node:test";
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromeCookiesPath, chromeFolder, listChromeProfiles } from "../src/chrome-profiles.ts";

// A temporary folder stands in for the home folder. Nothing here looks at the real Chrome.
async function home(t, localState) {
  const root = await fsp.mkdtemp(path.join(tmpdir(), "jai-profiles-test-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const chrome = chromeFolder(root);
  await fsp.mkdir(chrome, { recursive: true });
  if (localState !== undefined) {
    await fsp.writeFile(path.join(chrome, "Local State"), localState);
  }
  const exists = (file) =>
    fsp.access(file).then(
      () => true,
      () => false,
    );
  return { root, chrome, env: { home: root, readFile: (file) => fsp.readFile(file), exists } };
}

test("profiles come from Local State's info_cache: folder as id, Chrome's name, Default first", async (t) => {
  const { env } = await home(
    t,
    JSON.stringify({
      profile: {
        info_cache: {
          "Profile 10": { name: "Ten" },
          "Profile 2": { name: "Work" },
          Default: { name: "Person 1" },
          "Guest Profile": {},
        },
      },
    }),
  );
  assert.deepEqual(await listChromeProfiles(env), [
    { id: "Default", name: "Person 1" },
    { id: "Profile 2", name: "Work" },
    { id: "Profile 10", name: "Ten" },
    { id: "Guest Profile", name: "Guest Profile" },
  ]);
});

test("a missing Local State is no profiles; an unreadable one is an error that quotes nothing", async (t) => {
  assert.deepEqual(await listChromeProfiles((await home(t)).env), []);
  const bad = await home(t, "{ not json SECRET-TEXT");
  const error = await listChromeProfiles(bad.env).catch((e) => e);
  assert.equal(error.code, "unreadable");
  assert.ok(!error.message.includes("SECRET-TEXT"));
  assert.ok(!("cause" in error));
  assert.deepEqual(await listChromeProfiles((await home(t, "[]")).env), []);
  assert.deepEqual(
    await listChromeProfiles((await home(t, '{"profile":{"info_cache":[1]}}')).env),
    [],
  );
});

test("an id that could leave Chrome's folder is not a profile", async (t) => {
  const { env } = await home(
    t,
    JSON.stringify({
      profile: {
        info_cache: {
          "../../etc": { name: "x" },
          "a/b": { name: "x" },
          "..": { name: "x" },
          ".hidden": { name: "x" },
          "Profile 1": { name: "Ok" },
        },
      },
    }),
  );
  assert.deepEqual(await listChromeProfiles(env), [{ id: "Profile 1", name: "Ok" }]);
  for (const id of ["../x", "a/b", "..", "Default/../../x"]) {
    await assert.rejects(chromeCookiesPath(env, id), { code: "bad-profile" });
  }
});

test("the cookie file is Network/Cookies, else Cookies, else none", async (t) => {
  const { env, chrome } = await home(t, "{}");
  assert.equal(await chromeCookiesPath(env, "Default"), null);
  await fsp.mkdir(path.join(chrome, "Default"), { recursive: true });
  await fsp.writeFile(path.join(chrome, "Default", "Cookies"), "");
  assert.equal(await chromeCookiesPath(env, "Default"), path.join(chrome, "Default", "Cookies"));
  await fsp.mkdir(path.join(chrome, "Default", "Network"));
  await fsp.writeFile(path.join(chrome, "Default", "Network", "Cookies"), "");
  assert.equal(
    await chromeCookiesPath(env, "Default"),
    path.join(chrome, "Default", "Network", "Cookies"),
  );
});
