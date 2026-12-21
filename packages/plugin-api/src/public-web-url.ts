import net from "node:net";

const block4 = new net.BlockList();
const block6 = new net.BlockList();
for (const [addr, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["192.88.99.0", 24],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as [string, number][])
  block4.addSubnet(addr, bits, "ipv4");
for (const [addr, bits] of [
  ["::ffff:0:0", 96],
  ["64:ff9b::", 96],
  ["100::", 64],
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as [string, number][])
  block6.addSubnet(addr, bits, "ipv6");

/** Returns the URL's normalized form if it is a credential-free HTTP(S) URL on a public host; throws otherwise. */
export function publicUrl(url: string): string {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw Error("Invalid URL.");
  }
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password)
    throw Error("Only credential-free HTTP(S) URLs are allowed.");
  const host = parsed.hostname
    .replace(/^\[|\]$/g, "")
    .toLowerCase()
    .replace(/\.$/, "");
  const family = net.isIP(host);
  let blocked: boolean;
  if (family === 4) blocked = block4.check(host, "ipv4");
  else if (family === 6) blocked = block6.check(host, "ipv6") || !/^[23][0-9a-f]{0,3}:/i.test(host);
  else
    blocked =
      !host.includes(".") ||
      host.split(".").includes("") ||
      /(^|\.)(localhost|local|localdomain|internal|test|invalid|example|onion|home\.arpa)$/.test(
        host,
      );
  if (blocked) throw Error("URL must be public.");
  return parsed.href;
}
