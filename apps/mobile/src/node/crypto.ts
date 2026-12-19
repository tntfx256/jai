// What the code asks of `node:crypto`: hashes, an HMAC, random bytes and a constant-time compare. A signed token's signature
// (`createPublicKey` and `verify`) is not checked here: `node:crypto`'s `verify` is synchronous and WebCrypto's is not, so the host
// passes a verifier built on `crypto.subtle` (src/host/subtle-verify.ts) and these two throw if the engine's default ever reaches them.
import { sha1, md5 } from "@noble/hashes/legacy.js";
import { sha256, sha512 } from "@noble/hashes/sha2.js";
import { hmac } from "@noble/hashes/hmac.js";
import { Buffer } from "./buffer.ts";

const algorithms: Record<string, any> = { sha1, md5, sha256, sha512 };
const algorithm = (name: string) => {
  const found = algorithms[name.toLowerCase()];
  if (!found) throw new Error(`Digest method not supported: ${name}`);
  return found;
};
const bytes = (data: string | Uint8Array, encoding?: any): Uint8Array =>
  typeof data === "string"
    ? new Uint8Array(Buffer.from(data, encoding || "utf8"))
    : new Uint8Array(data);
const hasher = (state: any) => ({
  update(data: string | Uint8Array, encoding?: any) {
    state.update(bytes(data, encoding));
    return this;
  },
  digest(encoding?: any): any {
    const out = Buffer.from(state.digest());
    return encoding ? out.toString(encoding) : out;
  },
});
export const createHash = (name: string) => hasher(algorithm(name).create());
export const createHmac = (name: string, key: string | Uint8Array) =>
  hasher(hmac.create(algorithm(name), bytes(key)));
export const randomUUID = (): string => globalThis.crypto.randomUUID();
export const randomBytes = (size: number) =>
  Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(size)));
export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (!ArrayBuffer.isView(a) || !ArrayBuffer.isView(b))
    throw Object.assign(new TypeError("The arguments must be buffers"), {
      code: "ERR_INVALID_ARG_TYPE",
    });
  if (a.length !== b.length)
    throw Object.assign(new RangeError("Input buffers must have the same byte length"), {
      code: "ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH",
    });
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a[i]! ^ b[i]!;
  return difference === 0;
}

const noSignatures = () => {
  throw new Error(
    "The phone checks signatures with crypto.subtle: the host passes its verifier (src/host/subtle-verify.ts).",
  );
};
/** Not here: Node's signature check is synchronous and the web view's is not. The engine's default for it is replaced by the host's. */
export const createPublicKey = (_input: { key: any; format: string }): never => noSignatures();
export const verify = (
  _algorithm: string,
  _data: Uint8Array,
  _key: any,
  _signature: Uint8Array,
): boolean => noSignatures();
export default {
  createHash,
  createHmac,
  createPublicKey,
  randomBytes,
  randomUUID,
  timingSafeEqual,
  verify,
};
