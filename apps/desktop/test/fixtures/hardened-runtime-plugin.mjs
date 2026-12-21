// A self-contained ESM fixture packaged using the same M2 archive path as a third-party plugin.
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";

export async function activate(_services, input) {
  if (input !== "fixture-rpc") throw Error("Unexpected request");
  const db = new DatabaseSync(":memory:");
  let sqlite;
  try {
    sqlite = db.prepare("SELECT 42 AS result").get().result;
  } finally {
    db.close();
  }
  // (module (func (export "x") (result i32) i32.const 42))
  const wasmBytes = Buffer.from(
    "0061736d010000000105016000017f03020100070501017800000a06010400412a0b",
    "hex",
  );
  const wasm = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes)).exports.x();
  const child = spawn("/usr/bin/printf", ["fixture-subprocess"], {
    env: Object.fromEntries(
      ["PATH", "HOME", "TMPDIR", "LANG", "USER"].map((key) => [key, process.env[key]]),
    ),
    stdio: ["ignore", "pipe", "pipe"],
    signal: AbortSignal.timeout(5000),
  });
  let text = "";
  child.stdout.on("data", (chunk) => {
    text += chunk.toString();
  });
  const code = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  if (code !== 0 || text !== "fixture-subprocess") throw Error("Fixture subprocess failed");
  return { sqlite, wasm, text, childPid: child.pid };
}
