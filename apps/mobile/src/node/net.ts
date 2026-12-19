// The two things `web-url.ts` asks of `node:net` to keep a model's page fetch off private addresses: `isIP` and `BlockList`. Written out
// (not stubbed), because a stub that cannot answer turns the check into a hole. A test compares both with Node's on a table of addresses.
type Family = "ipv4" | "ipv6";

function parseV4(text: string): bigint | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  let value = 0n;
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part) || Number(part) > 255) return null;
    value = (value << 8n) | BigInt(part);
  }
  return value;
}

function parseV6(input: string): bigint | null {
  const zone = /%(.*)$/.exec(input);
  if (zone && zone[1] === "") return null;
  const text = input.replace(/%.*$/, "");
  if (!/^[0-9a-f:.]+$/i.test(text) || text.includes(":::")) return null;
  const halves = text.split("::");
  if (halves.length > 2) return null;
  // A dotted IPv4 tail is the end of the whole address: the last group of the last part.
  const groups = (half: string, last: boolean): number[] | null => {
    if (half === "") return [];
    const out: number[] = [];
    const parts = half.split(":");
    for (const [i, part] of parts.entries()) {
      if (part.includes(".")) {
        const v4 = last && i === parts.length - 1 ? parseV4(part) : null;
        if (v4 === null) return null;
        out.push(Number(v4 >> 16n), Number(v4 & 0xffffn));
      } else if (/^[0-9a-f]{1,4}$/i.test(part)) out.push(parseInt(part, 16));
      else return null;
    }
    return out;
  };
  const head = groups(halves[0]!, halves.length === 1);
  const tail = halves.length === 2 ? groups(halves[1]!, true) : [];
  if (!head || !tail) return null;
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const all = halves.length === 2 ? [...head, ...Array(missing).fill(0), ...tail] : head;
  return all.reduce((value, group) => (value << 16n) | BigInt(group), 0n);
}

export function isIP(text: string): 0 | 4 | 6 {
  if (typeof text !== "string") return 0;
  if (parseV4(text) !== null) return 4;
  return parseV6(text) !== null ? 6 : 0;
}

const MAPPED = 0xffffn << 32n;
const ALL = (1n << 128n) - 1n;
const address = (text: string, family: Family): bigint | null => {
  if (family === "ipv4") {
    const v4 = parseV4(text);
    return v4 === null ? null : MAPPED | v4;
  }
  return parseV6(text);
};

export class BlockList {
  private rules: [bigint, bigint][] = [];
  addAddress(text: string, family: Family = "ipv4"): void {
    const value = address(text, family);
    if (value === null) throw new TypeError(`Invalid IP address: ${text}`);
    this.rules.push([value, value]);
  }
  addRange(start: string, end: string, family: Family = "ipv4"): void {
    const lo = address(start, family);
    const hi = address(end, family);
    if (lo === null || hi === null || lo > hi) throw new TypeError("Invalid IP range");
    this.rules.push([lo, hi]);
  }
  addSubnet(network: string, prefix: number, family: Family = "ipv4"): void {
    const base = address(network, family);
    const bits = family === "ipv4" ? 32 : 128;
    if (base === null || !Number.isInteger(prefix) || prefix < 0 || prefix > bits)
      throw new TypeError("Invalid subnet");
    const host = BigInt(bits - prefix);
    const mask = ALL ^ ((1n << host) - 1n);
    const lo = base & mask;
    this.rules.push([lo, lo | ((1n << host) - 1n)]);
  }
  check(text: string, family: Family = "ipv4"): boolean {
    const value = address(text, family);
    return value !== null && this.rules.some(([lo, hi]) => lo <= value && value <= hi);
  }
}
export default { isIP, BlockList };
