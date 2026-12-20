import test from "node:test";
import assert from "node:assert/strict";
import {
  SECURITY,
  checkSignature,
  execRunner,
  findIdentity,
  parseIdentities,
  pinsCertificateName,
  signApp,
  nestedCode,
  findReleaseIdentity,
} from "../scripts/mac-signing.mjs";
import { readFileSync } from "node:fs";
import { link, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  appFixture,
  fakeSigner,
  OFFICIAL_ID,
  DEVELOPMENT,
  DEVELOPER_ID,
  requirementFor,
} from "./fixtures/mac-signing.mjs";

// The signing helpers of package-mac.mjs against fake `security` and `codesign`: nothing here runs either, reads the Keychain or signs
// anything. Every branch of the plan (identity choice, the build that fails rather than falls back, the checks after signing) has one.
const APP = "/tmp/fake/JAI.app";
const A = "A1".repeat(20);
const B = "B2".repeat(20);
const C = "C3".repeat(20);
const NICK = "Apple Development: Nick Example (ABCDE12345)";
const OTHER = "Apple Development: Other Person (ZYXWV98765)";
const DEVID = "Developer ID Application: Acme Inc (QWERTY1234)";
const MACDEV = "Mac Developer: Old Timer (MNBVC12345)";
const line = (n, sha, name, problem) => `  ${n}) ${sha} "${name}"${problem ? ` (${problem})` : ""}`;
const valid = (...lines) => `${lines.join("\n")}\n     ${lines.length} valid identities found\n`;

/** A fake runner: `script(file, args)` answers each call (an object, or a thrown Error); every call is recorded. */
function fake(script) {
  const calls = [];
  const run = async (file, args) => {
    calls.push([file, ...args]);
    const answer = await script(file, args);
    return { stdout: "", stderr: "", ...answer };
  };
  return { run, calls };
}
/** `security`: the list with -v and the one without. */
const security =
  (validList, allList = validList) =>
  (file, args) => {
    assert.equal(file, SECURITY);
    assert.deepEqual(args.slice(0, 1), ["find-identity"]);
    assert.deepEqual(args.slice(-2), ["-p", "codesigning"]);
    return { stdout: args.includes("-v") ? validList : allList };
  };
const silent = { log: () => {}, warn: () => {} };

/* ---------- Reading the list ---------- */

test("parseIdentities reads the lines of find-identity and nothing else, once per certificate", () => {
  const output = [
    "Policy: Code Signing",
    "  Matching identities",
    line(1, A, NICK),
    line(2, B, OTHER, "CSSMERR_TP_CERT_EXPIRED"),
    "     2 identities found",
    "",
    "  Valid identities only",
    line(1, A, NICK),
    "     1 valid identities found",
    "",
  ].join("\r\n");
  assert.deepEqual(parseIdentities(output), [
    { sha1: A, name: NICK, problem: null },
    { sha1: B, name: OTHER, problem: "CSSMERR_TP_CERT_EXPIRED" },
  ]);
  assert.deepEqual(parseIdentities("     0 valid identities found\n"), []);
  assert.deepEqual(parseIdentities(""), []);
  // A name with parentheses and a team in it is one name; the hash is read in any case.
  assert.equal(parseIdentities(line(1, A.toLowerCase(), NICK))[0].sha1, A);
});

/* ---------- Choosing the identity ---------- */

test("the one Apple Development identity is used, and only the valid list is read", async () => {
  const { run, calls } = fake(security(valid(line(1, A, NICK), line(2, B, DEVID))));
  assert.deepEqual(await findIdentity({ env: {}, run }), { sha1: A, name: NICK });
  assert.deepEqual(calls, [[SECURITY, "find-identity", "-v", "-p", "codesigning"]]);
});

test("no identity at all: null, so the caller signs ad hoc, after reading both lists", async () => {
  const { run, calls } = fake(security(valid(line(1, B, DEVID)), valid(line(1, B, DEVID))));
  assert.equal(await findIdentity({ env: {}, run }), null);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].includes("-v"), false);
  const none = fake(security("     0 valid identities found\n"));
  assert.equal(await findIdentity({ env: {}, run: none.run }), null);
});

test("an Apple Development identity that is listed but not valid fails the build, with what to do", async () => {
  const all = [
    "  Matching identities",
    line(1, A, NICK, "CSSMERR_TP_NOT_TRUSTED"),
    "     1 identities found",
    "  Valid identities only",
    "     0 valid identities found",
  ].join("\n");
  const { run } = fake(security("     0 valid identities found\n", all));
  await assert.rejects(findIdentity({ env: {}, run }), (error) => {
    assert.match(error.message, /present but not valid/);
    assert.match(error.message, /Apple WWDR intermediate/);
    assert.match(error.message, /expired/);
    assert.ok(error.message.includes(NICK) && error.message.includes(A));
    assert.match(error.message, /CSSMERR_TP_NOT_TRUSTED/);
    return true;
  });
});

test("several Apple Development identities and no JAI_SIGN_IDENTITY fails with the list", async () => {
  const { run } = fake(security(valid(line(1, A, NICK), line(2, B, OTHER), line(3, C, DEVID))));
  await assert.rejects(findIdentity({ env: {}, run }), (error) => {
    assert.match(error.message, /More than one Apple Development identity/);
    assert.match(error.message, /JAI_SIGN_IDENTITY/);
    for (const text of [A, B, NICK, OTHER]) assert.ok(error.message.includes(text), text);
    assert.equal(error.message.includes(C), false, "the Developer ID identity is not a candidate");
    return true;
  });
});

test("JAI_SIGN_IDENTITY picks by SHA-1 (any case) or by exact name, and resolves a hash to its name", async () => {
  const list = valid(line(1, A, NICK), line(2, B, OTHER), line(3, C, DEVID));
  const { run } = fake(security(list));
  assert.deepEqual(await findIdentity({ env: { JAI_SIGN_IDENTITY: B.toLowerCase() }, run }), {
    sha1: B,
    name: OTHER,
  });
  assert.deepEqual(await findIdentity({ env: { JAI_SIGN_IDENTITY: ` ${NICK} ` }, run }), {
    sha1: A,
    name: NICK,
  });
  // It chooses among several, by hash or name, and the older Mac Developer name is as good as an Apple Development one.
  const older = fake(security(valid(line(1, C, MACDEV), line(2, A, NICK))));
  for (const wanted of [C, MACDEV])
    assert.deepEqual(await findIdentity({ env: { JAI_SIGN_IDENTITY: wanted }, run: older.run }), {
      sha1: C,
      name: MACDEV,
    });
  // Blank is unset.
  const one = fake(security(valid(line(1, A, NICK))));
  assert.deepEqual(await findIdentity({ env: { JAI_SIGN_IDENTITY: "   " }, run: one.run }), {
    sha1: A,
    name: NICK,
  });
});

test("JAI_SIGN_IDENTITY must be an Apple Development (or Mac Developer) identity, and is refused before anything else happens", async () => {
  // By name: refused before any list is read, so the build has deleted and copied nothing.
  const untouched = fake(security(valid(line(1, B, DEVID))));
  await assert.rejects(
    findIdentity({ env: { JAI_SIGN_IDENTITY: DEVID }, run: untouched.run }),
    (error) => {
      assert.match(error.message, /is not an Apple Development identity/);
      assert.match(error.message, /"Apple Development:" or "Mac Developer:"/);
      assert.ok(error.message.includes(DEVID));
      return true;
    },
  );
  assert.deepEqual(untouched.calls, [], "not even `security` was asked");
  // By SHA-1 of a valid identity of another kind: refused once the hash is resolved, with the name it resolved to.
  const list = fake(security(valid(line(1, B, DEVID), line(2, A, NICK))));
  await assert.rejects(findIdentity({ env: { JAI_SIGN_IDENTITY: B }, run: list.run }), (error) => {
    assert.match(error.message, /is not an Apple Development identity/);
    assert.ok(error.message.includes(DEVID) && error.message.includes(B));
    return true;
  });
  // A name that only contains the prefix, or differs in case, is not one of them.
  for (const wanted of [
    "My Apple Development: x",
    "apple development: x (ABC)",
    "Developer ID Application:",
  ])
    await assert.rejects(
      findIdentity({ env: { JAI_SIGN_IDENTITY: wanted }, run: untouched.run }),
      /not an Apple Development identity/,
      wanted,
    );
  // Without the variable nothing else is picked either: a Developer ID identity alone is "none".
  assert.equal(
    await findIdentity({ env: {}, run: fake(security(valid(line(1, B, DEVID)))).run }),
    null,
  );
});

test("JAI_SIGN_IDENTITY naming two certificates asks for the SHA-1", async () => {
  const { run } = fake(security(valid(line(1, A, NICK), line(2, B, NICK))));
  await assert.rejects(findIdentity({ env: { JAI_SIGN_IDENTITY: NICK }, run }), (error) => {
    assert.match(error.message, /names 2 identities; set it to one SHA-1/);
    assert.ok(error.message.includes(A) && error.message.includes(B));
    return true;
  });
  // The hash of either one is unambiguous.
  assert.equal((await findIdentity({ env: { JAI_SIGN_IDENTITY: B }, run })).sha1, B);
});

test("JAI_SIGN_IDENTITY that is not in the list, or only in the not-valid list, fails the build", async () => {
  const missing = fake(security(valid(line(1, A, NICK))));
  for (const wanted of [C, "Apple Development: Nobody (00000)"])
    await assert.rejects(
      findIdentity({ env: { JAI_SIGN_IDENTITY: wanted }, run: missing.run }),
      (error) => {
        assert.match(error.message, /not one of the valid code signing identities/);
        assert.ok(error.message.includes(NICK), "it lists the valid ones");
        return true;
      },
    );
  const stale = fake(
    security(
      "     0 valid identities found\n",
      `${line(1, B, OTHER, "CSSMERR_TP_CERT_EXPIRED")}\n     1 identities found\n`,
    ),
  );
  await assert.rejects(findIdentity({ env: { JAI_SIGN_IDENTITY: B }, run: stale.run }), (error) => {
    assert.match(error.message, /in the keychain but is not valid \(CSSMERR_TP_CERT_EXPIRED\)/);
    assert.match(error.message, /WWDR/);
    return true;
  });
  const none = fake(security("     0 valid identities found\n"));
  await assert.rejects(
    findIdentity({ env: { JAI_SIGN_IDENTITY: A }, run: none.run }),
    /\(there are none\)/,
  );
});

test("a security command that fails is an error, never a quiet ad-hoc build", async () => {
  const { run } = fake(() => {
    throw new Error("security failed: the keychain could not be opened");
  });
  await assert.rejects(
    findIdentity({ env: {}, run }),
    /Could not list the code signing identities: security failed/,
  );
});

/* ---------- Signing ---------- */

test("development signs inside-out by SHA-1, with hardened runtime and narrowly assigned entitlements", async (t) => {
  const { app, standalone, primary } = await appFixture(t);
  const { run, calls, signed } = fakeSigner({ app });
  const result = await signApp(app, DEVELOPMENT, { bundleId: OFFICIAL_ID, run, log: silent });
  assert.deepEqual(result, { adhoc: false, team: "ABCDE12345" });
  const signs = calls.filter((call) => call.includes("--sign"));
  const targets = signs.map((call) => call.at(-1));
  assert.deepEqual(targets, [...(await nestedCode(app)), app]);
  assert.equal(new Set(targets).size, targets.length);
  for (const file of standalone) assert.ok(targets.includes(file));
  for (const file of primary)
    assert.ok(!targets.includes(file), "bundle signs its primary executable exactly once");
  for (const call of signs) {
    assert.ok(call.includes("runtime"));
    assert.ok(call.includes("--timestamp=none"));
    assert.ok(call.includes(DEVELOPMENT.sha1));
    assert.ok(!call.includes("--deep"));
  }
  const entitlement = (file) => signed.get(file);
  const jit = /com\.apple\.security\.cs\.allow-jit/;
  const audio = /com\.apple\.security\.device\.audio-input/;
  const events = /com\.apple\.security\.automation\.apple-events/;
  for (const pattern of [jit, audio, events]) assert.match(entitlement(app), pattern);
  for (const name of ["Electron Helper.app", "Electron Helper (Renderer).app"]) {
    const xml = entitlement(path.join(app, "Contents/Frameworks", name));
    assert.match(xml, jit);
    assert.doesNotMatch(xml, audio);
    assert.doesNotMatch(xml, events);
  }
  for (const name of ["Electron Helper (Plugin).app", "Electron Helper (GPU).app"])
    assert.equal(entitlement(path.join(app, "Contents/Frameworks", name)), "");
  assert.match(entitlement(path.join(app, "Contents/Resources/app/dist/speech-helper")), audio);
  assert.doesNotMatch(
    entitlement(path.join(app, "Contents/Resources/app/dist/speech-helper")),
    jit,
  );
  for (const xml of signed.values())
    assert.doesNotMatch(xml, /disable-library-validation|allow-unsigned-executable-memory/);
  for (const file of standalone.filter((name) => !name.endsWith("speech-helper")))
    assert.equal(entitlement(file), "");
  for (const file of targets) {
    const sign = calls.findIndex((call) => call.includes("--sign") && call.at(-1) === file);
    const verify = calls.findIndex((call) => call.includes("--verify") && call.at(-1) === file);
    assert.ok(sign < verify && calls[verify].includes("--strict"));
    assert.equal(calls[verify].includes("--deep"), file === app);
    for (const child of targets.filter((other) => other.startsWith(`${file}/`)))
      assert.ok(targets.indexOf(child) < targets.indexOf(file));
  }
});

test("unexpected native code, missing expected code and symlinks fail before signing", async (t) => {
  for (const mutate of [
    async ({ code }) => code("Contents/Resources/unexpected.node"),
    async ({ app }) => rm(path.join(app, "Contents/MacOS/Electron")),
    async ({ app }) => symlink("/tmp", path.join(app, "Contents/Resources/untrusted")),
    async ({ app }) => {
      const alias = path.join(
        app,
        "Contents/Frameworks/Electron Framework.framework/Versions/Current",
      );
      await rm(alias);
      await symlink("/tmp", alias);
    },
    async ({ app, standalone }) => {
      const original = standalone[0];
      await link(original, path.join(app, "unexpected-link"));
    },
    async ({ standalone }) => writeFile(standalone[0], "not Mach-O"),
    async ({ app }) =>
      rm(
        path.join(
          app,
          "Contents/Resources/app/node_modules/node-pty/prebuilds/darwin-arm64/pty.node",
        ),
      ),
  ]) {
    const fixture = await appFixture(t);
    await mutate(fixture);
    const { run, calls } = fakeSigner({ app: fixture.app });
    await assert.rejects(
      signApp(fixture.app, DEVELOPMENT, { bundleId: OFFICIAL_ID, run, log: silent }),
      /Unexpected|Missing|Expected|Incomplete/,
    );
    assert.equal(calls.length, 0);
  }
});

test("codesign failures and entitlement mismatches fail without a fallback", async (t) => {
  const { app } = await appFixture(t);
  for (const replies of [
    {
      sign: () => {
        throw Error("errSecInternalComponent");
      },
    },
    {
      entitlements: () => ({
        stdout:
          "<plist><dict><key>com.apple.security.cs.disable-library-validation</key><true/></dict></plist>",
      }),
    },
    {
      verify: () => {
        throw Error("a sealed resource is missing or invalid");
      },
    },
  ]) {
    const { run, calls } = fakeSigner({ app, replies });
    await assert.rejects(
      signApp(app, DEVELOPMENT, { bundleId: OFFICIAL_ID, run, log: silent }),
      /errSecInternalComponent|Unexpected entitlements|sealed resource/,
    );
    assert.ok(!calls.some((call) => call.includes("--sign") && call.includes("-")));
    assert.equal(calls.filter((call) => call.includes("--sign")).length, 1);
  }
});

test("the development app requirement pins the certificate name and exact bundle ID with an Apple anchor", async () => {
  const good = requirementFor(DEVELOPMENT, OFFICIAL_ID);
  const cases = [
    good.replace("anchor apple generic and ", ""),
    `${good} and cdhash H"01"`,
    good.replace(NICK, OTHER),
    good.replace(OFFICIAL_ID, "com.example.other"),
  ];
  for (const requirement of cases) {
    const { run } = fakeSigner({
      app: APP,
      replies: { requirement: () => ({ stdout: requirement }) },
    });
    await assert.rejects(
      checkSignature(APP, DEVELOPMENT, { bundleId: OFFICIAL_ID, run }),
      /not the stable one/,
    );
  }
  const nothing = fakeSigner({ app: APP, replies: { requirement: () => ({ stdout: "" }) } });
  await assert.rejects(
    checkSignature(APP, DEVELOPMENT, { bundleId: OFFICIAL_ID, run: nothing.run }),
    /no designated requirement/,
  );
});

test("certificate CN pinning accepts quotes and non-ASCII names in quoted or hex form", async () => {
  for (const name of [
    'Apple Development: A "Quoted" Name (ABC)',
    "Apple Development: Nikoo Çağ (ABCDE12345)",
  ]) {
    const identity = { sha1: A, name };
    const { run } = fakeSigner({ app: APP, identity });
    assert.equal(await checkSignature(APP, identity, { bundleId: OFFICIAL_ID, run }), "ABCDE12345");
  }
  const name = "Apple Development: Nikoo Çağ (ABCDE12345)";
  const hex = Buffer.from(name, "utf8").toString("hex");
  assert.ok(pinsCertificateName(`certificate leaf[subject.CN] = 0x${hex}`, name));
  assert.ok(pinsCertificateName(`certificate leaf[subject.CN] = 0x${hex.toUpperCase()}`, name));
  assert.ok(!pinsCertificateName(`certificate leaf[subject.CN] = 0x${hex}41`, name));
  assert.ok(
    !pinsCertificateName(
      `certificate leaf[subject.CN] = 0x${Buffer.from(NICK).toString("hex")}`,
      NICK,
    ),
  );
});

test("signature checks require team, hardening, and exact signed identity", async () => {
  const good = `Identifier=${OFFICIAL_ID}\nTeamIdentifier=ABCDE12345\nAuthority=${DEVELOPMENT.name}\nCodeDirectory v=20500 size=669 flags=0x10000(runtime) hashes=1+1 location=embedded\n`;
  for (const [info, pattern] of [
    [good.replace("ABCDE12345\n", "not set\n"), /no Team ID/],
    [good.replace(OFFICIAL_ID, "com.example.other"), /Wrong signed bundle identifier/],
    [good.replace("runtime", "none"), /Hardened runtime is missing/],
    [good.replace(DEVELOPMENT.name, OTHER), /Wrong signing certificate/],
  ]) {
    const { run } = fakeSigner({ app: APP, replies: { info: () => ({ stderr: info }) } });
    await assert.rejects(checkSignature(APP, DEVELOPMENT, { bundleId: OFFICIAL_ID, run }), pattern);
  }
});

test("release requires Developer ID category, team, and secure timestamp", async () => {
  const good = requirementFor(DEVELOPER_ID, OFFICIAL_ID);
  for (const requirement of [
    good.replace("QWERTY1234", "OTHERTEAM1"),
    good.replace("6.1.13", "6.1.12"),
    good.replace("6.2.6", "6.2.1"),
  ]) {
    const { run } = fakeSigner({
      app: APP,
      identity: DEVELOPER_ID,
      replies: { requirement: () => ({ stdout: requirement }) },
    });
    await assert.rejects(
      checkSignature(APP, DEVELOPER_ID, { bundleId: OFFICIAL_ID, release: true, run }),
      /not the stable one/,
    );
  }
  const { run } = fakeSigner({ app: APP, identity: DEVELOPER_ID });
  assert.equal(
    await checkSignature(APP, DEVELOPER_ID, { bundleId: OFFICIAL_ID, release: true, run }),
    "QWERTY1234",
  );
  assert.deepEqual(await findReleaseIdentity(DEVELOPER_ID.name, { run }), DEVELOPER_ID);
  const duplicate = fake(
    security(valid(line(1, B, DEVELOPER_ID.name), line(2, C, DEVELOPER_ID.name))),
  );
  await assert.rejects(
    findReleaseIdentity(DEVELOPER_ID.name, { run: duplicate.run }),
    /unambiguous/,
  );
  await assert.rejects(findReleaseIdentity(NICK, { run }), /Developer ID/);
  const missingTimestamp = fakeSigner({
    app: APP,
    identity: DEVELOPER_ID,
    replies: {
      info: () => ({
        stderr: `Identifier=${OFFICIAL_ID}\nTeamIdentifier=QWERTY1234\nAuthority=${DEVELOPER_ID.name}\nCodeDirectory v=20500 size=669 flags=0x10000(runtime) hashes=1+1`,
      }),
    },
  });
  await assert.rejects(
    checkSignature(APP, DEVELOPER_ID, {
      bundleId: OFFICIAL_ID,
      release: true,
      run: missingTimestamp.run,
    }),
    /Secure timestamp/,
  );
});

test("ad hoc is marked as local development and release cannot select it", async (t) => {
  const { app } = await appFixture(t);
  const { run, calls } = fakeSigner({ app });
  const warnings = [];
  const result = await signApp(app, null, {
    bundleId: OFFICIAL_ID,
    run,
    log: { log: () => {}, warn: (m) => warnings.push(m) },
  });
  assert.deepEqual(result, { adhoc: true });
  assert.match(warnings[0], /AD HOC for local development/);
  assert.match(warnings[0], /Safe Storage Keychain item/);
  for (const call of calls.filter((item) => item.includes("--sign")))
    assert.ok(call.includes("-") && !call.includes("--deep"));
  await assert.rejects(
    signApp(app, null, { bundleId: OFFICIAL_ID, release: true, run, log: silent }),
    /Developer ID/,
  );
});

test("the real runner returns stdout and stderr, and rejects with the tool's own words", async () => {
  const done = await execRunner("/bin/echo", ["hello"]);
  assert.equal(done.stdout, "hello\n");
  await assert.rejects(
    execRunner("/bin/ls", ["/definitely/not/here"]),
    /ls failed: .*No such file/,
  );
});

/* ---------- Helpers inside the app ---------- */

test("the package requires the built helper and signs it before the app", () => {
  const source = readFileSync(
    new URL("../scripts/package-mac.mjs", import.meta.url),
    "utf8",
  ).replace(/\/\/.*$/gm, "");
  const requirements = source.slice(
    source.indexOf("for (const required of ["),
    source.indexOf("if (!existsSync(required))"),
  );
  const build = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
    .scripts.build;
  for (const [name, script] of [
    ["speech-helper", "build-speech-helper"],
    ["file-move", "build-file-helper"],
  ]) {
    assert.ok(requirements.includes(`path.join(desktop, "dist/${name}")`));
    assert.ok(source.includes("signApp(destination, identity,"));
    assert.match(
      readFileSync(new URL("../scripts/mac-signing.mjs", import.meta.url), "utf8"),
      new RegExp(`"${name}"`),
    );
    assert.ok(build.includes(`node scripts/${script}.mjs`));
  }
});

test("the Terminal's pty is copied for the app: its lib and the macOS prebuilds only, the helper executable, both programs listed to sign", async (t) => {
  const { copyNodePty } = await import("../scripts/package-mac.mjs");
  const { mkdtemp, rm, stat, readdir } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const target = await mkdtemp(join(tmpdir(), "jai-pty-package-"));
  t.after(() => rm(target, { recursive: true, force: true }));
  const programs = copyNodePty(target);
  assert.ok(programs.length >= 2 && programs.length % 2 === 0);
  for (const program of programs)
    assert.ok(program.startsWith(join(target, "node_modules", "node-pty", "prebuilds", "darwin-")));
  for (const program of programs.filter((p) => p.endsWith("spawn-helper")))
    assert.ok(((await stat(program)).mode & 0o111) !== 0, `${program} is executable`);
  const top = (await readdir(join(target, "node_modules", "node-pty"))).sort();
  assert.deepEqual(
    top.filter((name) => !["LICENSE", "lib", "package.json", "prebuilds"].includes(name)),
    [],
    "nothing else of the 64 MB",
  );
  const prebuilds = await readdir(join(target, "node_modules", "node-pty", "prebuilds"));
  assert.ok(
    prebuilds.every((name) => name.startsWith("darwin-")),
    "no Windows binaries",
  );
});

test("the packaged app does not embed the developer's OAuth configuration", () => {
  const source = readFileSync(new URL("../scripts/package-mac.mjs", import.meta.url), "utf8");
  const body = source.slice(
    source.indexOf("async function packageMac()"),
    source.indexOf("// Only when run as the script"),
  );
  assert.doesNotMatch(body, /writeGoogleClient\s*\(/);
  assert.doesNotMatch(body, /writeMicrosoftClient\s*\(/);
});

test("fork package identities are separate from the official data namespace and wake service", async () => {
  const { packageIdentity } = await import("../scripts/package-mac.mjs");
  const official = packageIdentity("", { official: true });
  const fork = packageIdentity("com.example.independent");
  assert.equal(official.official, true);
  assert.equal(fork.official, false);
  assert.notEqual(
    packageIdentity("", { official: false, root: "/tmp/clone-a" }).bundle,
    packageIdentity("", { official: false, root: "/tmp/clone-b" }).bundle,
  );
  assert.notEqual(official.bundle, fork.bundle);
  assert.notEqual(official.name, fork.name);
  assert.throws(() => packageIdentity("io.tntfx.jai.fork"), /unique reverse-DNS/);
  assert.throws(() => packageIdentity("../not-an-id"), /unique reverse-DNS/);
});
