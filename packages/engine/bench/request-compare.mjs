import { readFileSync } from "node:fs";
const [a, b] = process.argv.slice(2).map((p) => JSON.parse(readFileSync(p, "utf8")));
// Two agents run at once in delegate-2, so their requests arrive in either order.
for (const all of [a, b])
  for (const [k, v] of Object.entries(all))
    if (k.includes("|delegate-2|")) {
      v.requests.sort();
      v.exchanges.sort();
      v.flags?.sort();
    }
const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])];
const bad = keys.filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
console.log("cases", keys.length, "differ", bad.length);
for (const k of bad.slice(0, 8)) {
  const x = a[k]?.requests ?? [],
    y = b[k]?.requests ?? [];
  console.log(
    k,
    "| requests",
    x.length,
    y.length,
    "| first differing",
    x.findIndex((r, n) => r !== y[n]),
  );
}
