// Usage: node bench/run.mjs [--json out.json] [--select tool=id@version] [task ...]
import { writeFileSync } from "node:fs";
import { runTask } from "./harness.mjs";
import { tasks } from "./tasks.mjs";

const args = process.argv.slice(2);
const jsonAt = args.indexOf("--json"),
  jsonPath = jsonAt >= 0 ? args.splice(jsonAt, 2)[1] : null;
const toolSelection = {};
for (let at; (at = args.indexOf("--select")) >= 0;) {
  const [, option] = args.splice(at, 2);
  const match = /^([a-z_]+)=([\w.-]+@[\w.-]+)$/.exec(option ?? "");
  if (
    !match ||
    !["read_file", "search_files", "find_paths", "edit_file", "skill_read"].includes(match[1])
  )
    throw Error("Expected --select <tool>=<id>@<version>.");
  toolSelection[match[1]] = match[2];
}
const chosen = args.length ? tasks.filter((task) => args.includes(task.name)) : tasks;
const results = [];
for (const task of chosen) results.push(await runTask(task, { toolSelection }));
console.table(Object.fromEntries(results.map(({ task, ...rest }) => [task, rest])));
for (const task of chosen) console.log(`${task.name}: ${task.about}`);
if (jsonPath) writeFileSync(jsonPath, JSON.stringify(results, null, 2) + "\n");
