import test from "node:test";
import assert from "node:assert/strict";
import {
  CODESIGN,
  SECURITY,
  checkSignature,
  execRunner,
  findIdentity,
  parseIdentities,
  pinsCertificateName,
  signApp,
  signHelper,
} from "../scripts/mac-signing.mjs";
import { readFileSync } from "node:fs";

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

const REQUIREMENT = (name = NICK) =>
  `designated => anchor apple generic and certificate leaf[subject.CN] = "${name}" and certificate 1[field.1.2.840.113635.100.6.2.1] /* exists */`;
/** `codesign`, as the real one answers after a good signature, with parts replaced to break it. */
function codesign({
  requirement = REQUIREMENT(),
  team = "TeamIdentifier=ABCDE12345",
  fail = {},
} = {}) {
  return (file, args) => {
    assert.equal(file, CODESIGN);
    const step = args.includes("--sign")
      ? "sign"
      : args.includes("-r-")
        ? "requirement"
        : args.includes("-dv")
          ? "info"
          : "verify";
    if (fail[step]) throw new Error(`codesign failed: ${fail[step]}`);
    // The requirement goes to stdout and the rest of -d to stderr, as codesign does it.
    if (step === "requirement")
      return { stdout: requirement, stderr: `Executable=${APP}/Contents/MacOS/Electron\n` };
    if (step === "info")
      return {
        stderr: `Identifier=io.tntfx.jai.desktop\n${team}\nSealed Resources version=2\n`,
      };
    return {};
  };
}

test("it signs by SHA-1 with no hardened runtime and no entitlements, then checks the result", async () => {
  const { run, calls } = fake(codesign());
  const logged = [];
  const result = await signApp(
    APP,
    { sha1: A, name: NICK },
    { run, log: { log: (m) => logged.push(m), warn: () => {} } },
  );
  assert.deepEqual(result, { adhoc: false, team: "ABCDE12345" });
  assert.deepEqual(calls, [
    [CODESIGN, "--force", "--deep", "--timestamp=none", "--sign", A, APP],
    [CODESIGN, "-d", "-r-", APP],
    [CODESIGN, "-dv", APP],
    [CODESIGN, "--verify", "--deep", "--strict", APP],
  ]);
  for (const flag of ["-o", "--options", "--entitlements", "runtime"])
    assert.equal(
      calls[0].some((arg) => arg.includes(flag)),
      false,
      flag,
    );
  assert.ok(logged.some((m) => m.includes(NICK)));
});

test("a codesign failure fails the build and never falls back to ad hoc", async () => {
  const { run, calls } = fake(codesign({ fail: { sign: "errSecInternalComponent" } }));
  await assert.rejects(
    signApp(APP, { sha1: A, name: NICK }, { run, log: silent }),
    /errSecInternalComponent/,
  );
  assert.equal(calls.length, 1, "nothing after the failure");
  assert.equal(
    calls.some((call) => call.includes("-")),
    false,
    "no ad-hoc sign",
  );
});

test("the requirement must be anchored at Apple, name the certificate and hold no cdhash", async () => {
  const cases = [
    ["a cdhash", `designated => cdhash H"0123456789abcdef0123456789abcdef01234567"`],
    ["a cdhash beside the certificate", `${REQUIREMENT()} and cdhash H"01"`],
    ["another certificate", REQUIREMENT(OTHER)],
    ["no Apple anchor", `designated => certificate leaf[subject.CN] = "${NICK}"`],
  ];
  for (const [label, requirement] of cases) {
    const { run } = fake(codesign({ requirement }));
    await assert.rejects(
      signApp(APP, { sha1: A, name: NICK }, { run, log: silent }),
      /not the stable one/,
      label,
    );
  }
  const nothing = fake(codesign({ requirement: "Executable=/x\n" }));
  await assert.rejects(
    signApp(APP, { sha1: A, name: NICK }, { run: nothing.run, log: silent }),
    /no designated requirement/,
  );
  // A name with a quote in it is written escaped in a requirement.
  const quirky = 'Apple Development: A "Quoted" Name (ABC)';
  const ok = fake(
    codesign({ requirement: REQUIREMENT('Apple Development: A \\"Quoted\\" Name (ABC)') }),
  );
  await signApp(APP, { sha1: A, name: quirky }, { run: ok.run, log: silent });
});

test("a name with non-ASCII characters is pinned as a quoted string or as the hex of its UTF-8 bytes", async () => {
  const name = "Apple Development: Nikoo Çağ (ABCDE12345)";
  const hex = Buffer.from(name, "utf8").toString("hex");
  const quotedForm = `designated => anchor apple generic and certificate leaf[subject.CN] = "${name}" and certificate 1[field.1.2.840.113635.100.6.2.1] /* exists */`;
  const hexForm = `designated => anchor apple generic and certificate leaf[subject.CN] = 0x${hex} and certificate 1[field.1.2.840.113635.100.6.2.1] /* exists */`;
  for (const [label, requirement] of [
    ["quoted", quotedForm],
    ["hex", hexForm],
    ["hex, in capitals", hexForm.replace(hex, hex.toUpperCase())],
    [
      "hex, last in the requirement",
      `designated => anchor apple generic and certificate leaf[subject.CN] = 0x${hex}`,
    ],
  ]) {
    const { run } = fake(codesign({ requirement }));
    const result = await signApp(APP, { sha1: A, name }, { run, log: silent });
    assert.equal(result.team, "ABCDE12345", label);
  }
  // Another name, a longer name that starts with these bytes, and the wrong form of a non-ASCII name all fail.
  const wrong = [
    [
      "another name's hex",
      hexForm.replace(hex, Buffer.from(`${name}x`.replace("Ç", "C"), "utf8").toString("hex")),
    ],
    ["a longer name", hexForm.replace(hex, `${hex}41`)],
    ["a cdhash beside it", `${hexForm} and cdhash H"01"`],
    ["no hex digits", `designated => anchor apple generic and certificate leaf[subject.CN] = 0x`],
  ];
  for (const [label, requirement] of wrong) {
    const { run } = fake(codesign({ requirement }));
    await assert.rejects(
      signApp(APP, { sha1: A, name }, { run, log: silent }),
      /not the stable one/,
      label,
    );
  }
  // The hex form is for names that need it: an ASCII name is never printed as hex, so it is not accepted.
  const ascii = "Apple Development: Nick Example (ABCDE12345)";
  const asciiHex = Buffer.from(ascii, "utf8").toString("hex");
  assert.equal(pinsCertificateName(`certificate leaf[subject.CN] = 0x${asciiHex}`, ascii), false);
  assert.equal(pinsCertificateName(`certificate leaf[subject.CN] = "${ascii}"`, ascii), true);
  assert.equal(pinsCertificateName(`certificate leaf[subject.CN] = 0x${hex}`, name), true);
});

test("the signed app must have a Team ID, and the bundle must verify", async () => {
  for (const team of ["TeamIdentifier=not set", "Authority=nobody"]) {
    const { run } = fake(codesign({ team }));
    await assert.rejects(
      signApp(APP, { sha1: A, name: NICK }, { run, log: silent }),
      /has no Team ID/,
      team,
    );
  }
  const broken = fake(codesign({ fail: { verify: "a sealed resource is missing or invalid" } }));
  await assert.rejects(
    signApp(APP, { sha1: A, name: NICK }, { run: broken.run, log: silent }),
    /a sealed resource is missing/,
  );
  // checkSignature stands alone too, and returns the team.
  assert.equal(
    await checkSignature(APP, { sha1: A, name: NICK }, { run: fake(codesign()).run }),
    "ABCDE12345",
  );
});

test("with no identity it signs ad hoc, as before, with a loud warning, and verifies the bundle", async () => {
  const { run, calls } = fake(codesign());
  const warned = [];
  const result = await signApp(APP, null, {
    run,
    log: { log: () => {}, warn: (m) => warned.push(m) },
  });
  assert.deepEqual(result, { adhoc: true });
  assert.deepEqual(calls, [
    [CODESIGN, "--force", "--deep", "--sign", "-", APP],
    [CODESIGN, "--verify", "--deep", "--strict", APP],
  ]);
  assert.equal(warned.length, 1);
  assert.match(warned[0], /AD HOC/);
  assert.match(warned[0], /Safe Storage Keychain item again/);
  assert.match(warned[0], /Apple Development/);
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

test("dictation's helper is signed on its own with the app's identity (or ad hoc), and verified", async () => {
  const HELPER = `${APP}/Contents/Resources/app/dist/speech-helper`;
  const signed = fake(codesign());
  await signHelper(HELPER, { sha1: A, name: NICK }, { run: signed.run });
  assert.deepEqual(signed.calls, [
    [CODESIGN, "--force", "--timestamp=none", "--sign", A, HELPER],
    [CODESIGN, "--verify", "--strict", HELPER],
  ]);
  const adhoc = fake(codesign());
  await signHelper(HELPER, null, { run: adhoc.run });
  assert.deepEqual(adhoc.calls, [
    [CODESIGN, "--force", "--sign", "-", HELPER],
    [CODESIGN, "--verify", "--strict", HELPER],
  ]);
});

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
    const helper = source.indexOf(`signHelper(path.join(target, "dist/${name}"), identity)`);
    assert.ok(helper > 0 && helper < source.indexOf("signApp(destination, identity)"));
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
