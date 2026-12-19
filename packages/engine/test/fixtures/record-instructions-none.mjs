// Records the requests of instructions-scenarios.mjs into instructions-none.json, with the commit they were recorded on. Run it on a tree whose
// requests are the reference (the commit before a change meant to alter them):
//   node --no-warnings packages/engine/test/fixtures/record-instructions-none.mjs <commit>
import { writeFileSync } from "node:fs";
import { SCENARIOS, requestFor } from "./instructions-scenarios.mjs";

const commit = process.argv[2];
if (!commit) {
  console.error("usage: record-instructions-none.mjs <commit>");
  process.exit(2);
}
const scenarios = {};
for (const name of Object.keys(SCENARIOS)) {
  const { messages, tools } = await requestFor(name);
  scenarios[name] = { commit, messages, tools };
}
writeFileSync(
  new URL("./instructions-none.json", import.meta.url),
  JSON.stringify({ scenarios }, null, 1) + "\n",
);
console.log(`${Object.keys(scenarios).length} scenarios recorded for ${commit}`);
