// The `buffer` package, with the one encoding it lacks and the sign-in code uses: "base64url".
import { Buffer } from "buffer";

const toString = Buffer.prototype.toString;
Buffer.prototype.toString = function (this: Buffer, encoding?: any, ...rest: any[]) {
  if (encoding !== "base64url") return toString.call(this, encoding, ...rest);
  return (toString.call(this, "base64", ...rest) as string)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
} as typeof Buffer.prototype.toString;
const from = Buffer.from;
Buffer.from = ((value: any, encoding?: any, length?: any) =>
  encoding === "base64url" && typeof value === "string"
    ? from(value.replaceAll("-", "+").replaceAll("_", "/"), "base64")
    : from(value, encoding, length)) as typeof Buffer.from;

export { Buffer };
export default { Buffer };
