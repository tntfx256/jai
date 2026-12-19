import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { cleanIpcErrorMessage } from "../renderer/src/mac/attachmentHelpers.ts";

test("Electron's IPC prefix is dropped from an error's message, and nothing else", () => {
  const wrapped = (inner) => new Error(`Error invoking remote method 'jai:do': ${inner}`);
  assert.equal(cleanIpcErrorMessage(wrapped("Error: Stopped.")), "Stopped.");
  assert.equal(cleanIpcErrorMessage(wrapped("TypeError: no")), "TypeError: no");
  assert.equal(cleanIpcErrorMessage(new Error("Stopped.")), "Stopped.");
  assert.equal(cleanIpcErrorMessage("Error invoking remote method 'a': Error: text"), "text");
});

test("the renderer strips that prefix in one place (the Planner files aside)", async () => {
  const folder = join(import.meta.dirname, "../renderer/src");
  const copies = [];
  for (const file of await readdir(folder, { recursive: true }))
    if (/\.tsx?$/.test(file) && !/(^|\/)[Pp]lanner/.test(file))
      if ((await readFile(join(folder, file), "utf8")).includes("invoking remote method"))
        copies.push(file);
  assert.deepEqual(copies, ["mac/attachmentHelpers.ts"]);
});
