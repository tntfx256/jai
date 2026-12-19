// A disposable wake owner for tests. It has no OS wake or ServiceManagement access.
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const [file, command, ...times] = process.argv.slice(2);
if (!file || !path.isAbsolute(file) || path.basename(file) !== "test-wakes.json") process.exit(2);
const state = JSON.parse(await readFile(file, "utf8"));
if (state.owner !== "jai-disposable-wake-test") process.exit(2);
let answer;
switch (command) {
  case "status":
    answer = { status: state.registered ? "enabled" : "not-registered" };
    break;
  case "register":
    state.registered = true;
    answer = { status: "enabled" };
    break;
  case "unregister":
    if (state.wakes.length) process.exit(3);
    state.registered = false;
    answer = { status: "not-registered" };
    break;
  case "set":
    if (!state.registered || times.some((time) => !Number.isFinite(Date.parse(time))))
      process.exit(3);
    state.wakes = times;
    answer = { scheduled: times.length };
    break;
  default:
    process.exit(2);
}
await writeFile(file, JSON.stringify(state));
console.log(JSON.stringify(answer));
