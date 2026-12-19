// Records what the engine sends with the kept-messages option off, for kept-messages.test.mjs: for each scenario of
// kept-messages-scenarios.mjs, a fingerprint of what the engine made of it, in kept-messages-off.json, with the commit it was recorded on.
//
// Run it on a tree whose requests are the reference (the commit before a change that is meant to alter them, with the scenarios as they
// are in the tree you are changing):
//   node --no-warnings packages/engine/test/fixtures/record-kept-messages-off.mjs <commit> [--only "scenario" ...] [--full out.json]
// With --only, only the named scenarios are recorded and the others stay as they were, with the commit they were recorded on, so a change
// that alters one kind of request costs one scenario and says so in the file. With --full, every recorded scenario's whole result is also
// written to out.json, to compare two recordings (before and after) with a JSON diff. Record only when the option-off requests are
// meant to change: the file is the proof that they did not.
import { readFileSync, writeFileSync } from "node:fs";
import { recordOff } from "./kept-messages-scenarios.mjs";

const args = process.argv.slice(2);
const commit = args[0];
const flag = (name) => {
  const at = args.indexOf(name);
  if (at < 0) return undefined;
  const values = [];
  for (let i = at + 1; i < args.length && !args[i].startsWith("--"); i++) values.push(args[i]);
  return values;
};
if (!commit || commit.startsWith("--")) {
  console.error(
    'usage: record-kept-messages-off.mjs <commit> [--only "scenario" ...] [--full out.json]',
  );
  process.exit(2);
}
const file = new URL("./kept-messages-off.json", import.meta.url);
const only = flag("--only");
let kept = {};
if (only) kept = JSON.parse(readFileSync(file, "utf8")).scenarios;
const [full] = flag("--full") ?? [];
const results = {};
const scenarios = await recordOff({ commit, only, kept, full: results });
writeFileSync(file, JSON.stringify({ scenarios }, null, 1) + "\n");
if (full) writeFileSync(full, JSON.stringify(results));
console.log(
  `${only ? only.length : Object.keys(scenarios).length} scenarios recorded for ${commit}, ${Object.keys(scenarios).length} in the file`,
);
