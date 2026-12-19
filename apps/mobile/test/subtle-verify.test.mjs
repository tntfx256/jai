// The phone's signature check (src/host/subtle-verify.ts) against what Node signs: RSA and P-256 keys as a JWKS publishes them (kty, kid,
// alg, use), good and tampered, the wrong key, a key that does not fit the algorithm, and a check that never ends.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { createSubtleVerifier } from "../src/host/subtle-verify.ts";

const data = Buffer.from("header.payload");
function signed(alg) {
  const pair =
    alg === "RS256"
      ? generateKeyPairSync("rsa", { modulusLength: 2048 })
      : generateKeyPairSync("ec", { namedCurve: "P-256" });
  const key = { ...pair.publicKey.export({ format: "jwk" }), kid: "k1", alg, use: "sig" };
  const signature =
    alg === "RS256"
      ? sign("sha256", data, pair.privateKey)
      : sign("sha256", data, { key: pair.privateKey, dsaEncoding: "ieee-p1363" });
  return { alg, key, data, signature };
}

for (const alg of ["RS256", "ES256"])
  test(`${alg}: a good signature is true; a tampered signature, other text or another key is false`, async () => {
    const verify = createSubtleVerifier();
    const good = signed(alg);
    assert.equal(await verify(good), true);
    const flipped = Buffer.from(good.signature);
    flipped[7] ^= 1;
    assert.equal(await verify({ ...good, signature: flipped }), false);
    assert.equal(await verify({ ...good, data: Buffer.from("header.other") }), false);
    assert.equal(await verify({ ...good, key: signed(alg).key }), false);
  });

test("a key that does not fit the algorithm, or is not a key, is an error, not a false", async () => {
  const verify = createSubtleVerifier();
  const rs = signed("RS256"),
    es = signed("ES256");
  await assert.rejects(verify({ ...rs, alg: "ES256" }), /does not fit/);
  await assert.rejects(verify({ ...es, alg: "RS256" }), /does not fit/);
  await assert.rejects(verify({ ...es, key: { ...es.key, crv: "P-384" } }), /does not fit/);
  await assert.rejects(verify({ ...rs, key: { kty: "RSA", e: "AQAB" } }));
});

test("a check that never ends is an error after its limit, and nothing is left waiting", async () => {
  const never = { importKey: () => new Promise(() => {}), verify: () => new Promise(() => {}) };
  const verify = createSubtleVerifier(never, 30);
  const started = Date.now();
  await assert.rejects(verify(signed("ES256")), /too long/);
  assert.ok(Date.now() - started < 1000);
});

test("an RSA key under 2048 bits, or with a tiny or even exponent, is refused as too weak", async () => {
  const verify = createSubtleVerifier();
  const weak = generateKeyPairSync("rsa", { modulusLength: 1024 });
  const signature = sign("sha256", data, weak.privateKey);
  const key = { ...weak.publicKey.export({ format: "jwk" }), kid: "k", alg: "RS256", use: "sig" };
  await assert.rejects(verify({ alg: "RS256", key, data, signature }), /too weak/);
  const strong = signed("RS256");
  await assert.rejects(verify({ ...strong, key: { ...strong.key, e: "AQ" } }), /too weak/);
  await assert.rejects(verify({ ...strong, key: { ...strong.key, e: "AAAC" } }), /too weak/);
  assert.equal(await verify(strong), true, "a 2048-bit key still verifies");
});
