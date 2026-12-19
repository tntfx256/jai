// The OAuth clients a build carries (docs/mobile-step-3-plan.md, P5-a): built into the Worker only. The page and the screens never hold
// them, a build with none says so, and a client read from the local config must be whole to count.
import { test } from "node:test";
import assert from "node:assert/strict";
import { bundle } from "../scripts/bundle.mjs";
import { readClients } from "../scripts/clients.mjs";

const SECRET = "SENTINEL-SECRET-4c1d9e07";
const GOOGLE_ID = "sentinel-google-id.apps.example";
const MICROSOFT_ID = "sentinel-microsoft-id-5b2";
const text = (built, name) => built.outputFiles.find((f) => f.path.endsWith(`/${name}`)).text;
const clients = {
  google: { clientId: GOOGLE_ID, clientSecret: SECRET },
  microsoft: { clientId: MICROSOFT_ID },
};

test("the secret and both ids are in the Worker's file and in no other", async () => {
  const built = await bundle({ write: false, minify: true, clients });
  assert.deepEqual(built.errors, []);
  for (const name of ["main.js", "ui.js"])
    for (const sentinel of [SECRET, GOOGLE_ID, MICROSOFT_ID])
      assert.ok(!text(built, name).includes(sentinel), `${sentinel} is in ${name}`);
  for (const sentinel of [SECRET, GOOGLE_ID, MICROSOFT_ID])
    assert.ok(text(built, "worker.js").includes(sentinel), `${sentinel} is not in worker.js`);
  assert.equal(
    built.outputFiles.filter((f) => f.text.includes(SECRET)).length,
    1,
    "the secret is in more than one output file",
  );
});

test("a build with no clients carries none, and the Worker has the words for it", async () => {
  const built = await bundle({
    write: false,
    minify: true,
    applicationName: "Example Mobile Fork",
  });
  assert.ok(text(built, "worker.js").includes("Example Mobile Fork"));
  for (const output of built.outputFiles) assert.ok(!output.text.includes(SECRET));
  assert.match(text(built, "worker.js"), /sign-in is not set up in this build/);
});

test("readClients takes only whole clients, trimmed", () => {
  assert.equal(readClients(undefined), null);
  assert.equal(readClients({}), null);
  assert.equal(readClients({ clients: "x" }), null);
  assert.equal(readClients({ clients: { google: { clientId: "id" } } }), null, "no secret");
  assert.equal(readClients({ clients: { google: { clientId: "", clientSecret: "s" } } }), null);
  assert.deepEqual(
    readClients({
      clients: {
        google: { clientId: " g ", clientSecret: " s " },
        microsoft: { clientId: " m " },
      },
    }),
    { google: { clientId: "g", clientSecret: "s" }, microsoft: { clientId: "m" } },
  );
  assert.deepEqual(readClients({ clients: { microsoft: { clientId: "m" } } }), {
    microsoft: { clientId: "m" },
  });
});
