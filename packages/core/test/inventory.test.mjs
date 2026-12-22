import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CORE_METHODS } from "@tntfx/jai-core-client";
const read = (file) => readFileSync(new URL(`../../../${file}`, import.meta.url), "utf8");
function names(text, marker) {
  const groups = [];
  const found = [];
  for (const line of text.slice(text.indexOf(marker)).split("\n")) {
    if (/^[})]/.test(line)) break;
    const indent = /^ */.exec(line)[0].length;
    if (indent < 2) continue;
    while (groups.length && indent <= groups.at(-1).indent) groups.pop();
    if (indent !== 2 + groups.length * 2) continue;
    const member = /^ +([\w]+)(?::|\()/.exec(line);
    if (!member) continue;
    const name = member[1];
    if (/^ +\w+: \{$/.test(line)) groups.push({ name, indent });
    else found.push([...groups.map((group) => group.name), name].join("."));
  }
  return found;
}
test("each official bridge and public Core operation has a documented owner", () => {
  const document = read("docs/public/developers/core-api.md").split("## Interface inventory")[1];
  const phone = read("apps/mobile/src/host/bridge.ts");
  const declared = names(phone, "export interface PhoneBridge");
  const tuple = /export const PHONE_BRIDGE_METHODS = \[([\s\S]*?)\] as const;/.exec(phone);
  assert.ok(tuple, "The phone's reviewed Worker method tuple is present");
  const exposed = [...tuple[1].matchAll(/"([\w.]+)"/g)].map((match) => match[1]);
  assert.deepEqual(
    [...new Set(exposed)].sort(),
    [...new Set(declared)].sort(),
    "Declared and actually exposed phone methods agree",
  );
  const methods = [
    ...new Set([
      ...CORE_METHODS,
      ...names(read("apps/desktop/src/preload.cts"), 'exposeInMainWorld("jai", {'),
      ...exposed,
    ]),
  ];
  assert.ok(methods.length > 205);
  const rows = new Set([...document.matchAll(/^\| `([^`]+)` \|/gm)].map((match) => match[1]));
  for (const method of methods) assert.ok(rows.has(method), `Missing ownership for ${method}`);
});
