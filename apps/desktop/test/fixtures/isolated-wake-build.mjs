// Prepares sources only. It never compiles, signs, registers, starts or calls a system service.
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const source = fileURLToPath(new URL("../../wake-helper/", import.meta.url));
export async function prepareIsolatedWake() {
  const id = randomBytes(12).toString("hex");
  const bundle = `com.jai.waketest.t${id}`;
  const service = `${bundle}.wake`;
  const dir = await mkdtemp(path.join(tmpdir(), "jai-wake-sources-"));
  const transform = (text) =>
    text.replaceAll("io.tntfx.jai.desktop", bundle).replaceAll("io.tntfx.jai.wake", service);
  for (const [input, output] of [
    ["WakeProtocol.swift", "WakeProtocol.swift"],
    ["client.swift", "client.swift"],
    ["daemon.swift", "daemon.swift"],
    ["io.tntfx.jai.wake.plist", `${service}.plist`],
  ]) {
    const text = transform(await readFile(path.join(source, input), "utf8"));
    if (text.includes("io.tntfx.jai.wake") || text.includes("io.tntfx.jai.desktop"))
      throw new Error("Official wake identity remains in test sources.");
    await writeFile(path.join(dir, output), text, { flag: "wx" });
  }
  return { dir, bundle, service, owner: service };
}
