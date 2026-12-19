// The check of an ID token's signature on a phone, through the web view's `crypto.subtle` (Node's `verify` is not there). It takes what
// `createChatGPTAccounts` asks of a verifier (docs/mobile-step-3-plan.md, P5-a): the algorithm, the key as a JWK, the signed text and
// the signature; it answers in a promise. A signature that does not match answers false; a key that cannot be used, or a check that does
// not end in `timeoutMs`, throws, which the caller turns into "OpenAI identity validation failed".
import type { SignatureCheck } from "@jai/providers/chatgpt-accounts";

export const VERIFY_TIMEOUT_MS = 10_000;

const unbase64url = (text: unknown): Uint8Array => {
  const binary = atob(
    String(text ?? "")
      .replaceAll("-", "+")
      .replaceAll("_", "/"),
  );
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
};
function strongRsa(key: { n?: string; e?: string }): boolean {
  try {
    const n = unbase64url(key.n);
    const first = n.findIndex((byte) => byte !== 0);
    const bits = first < 0 ? 0 : (n.length - first) * 8 - Math.clz32(n[first]!) + 24;
    const e = unbase64url(key.e).reduce((total, byte) => total * 256 + byte, 0);
    return bits >= 2048 && e >= 3 && e % 2 === 1;
  } catch {
    return false;
  }
}

export function createSubtleVerifier(
  subtle: SubtleCrypto = globalThis.crypto.subtle,
  timeoutMs = VERIFY_TIMEOUT_MS,
): (check: SignatureCheck) => Promise<boolean> {
  return async ({ alg, key, data, signature }) => {
    const rsa = alg === "RS256";
    if (key.kty !== (rsa ? "RSA" : "EC") || (!rsa && key.crv !== "P-256"))
      throw new Error("The signing key does not fit the token's algorithm.");
    // A modulus under 2048 bits or an exponent under 3 is not a signing key JWKS would publish; the check the hand-written one made.
    if (rsa && !strongRsa(key)) throw new Error("The signing key is too weak.");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("The signature check took too long.")), timeoutMs);
    });
    try {
      return await Promise.race([
        (async () => {
          const imported = await subtle.importKey(
            "jwk",
            key as JsonWebKey,
            rsa
              ? { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }
              : { name: "ECDSA", namedCurve: "P-256" },
            false,
            ["verify"],
          );
          // A JWS signature for ECDSA is r and s joined (IEEE P1363), which is the form WebCrypto takes.
          return subtle.verify(
            rsa ? { name: "RSASSA-PKCS1-v1_5" } : { name: "ECDSA", hash: "SHA-256" },
            imported,
            new Uint8Array(signature),
            new Uint8Array(data),
          );
        })(),
        limit,
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
}
