import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { existsSync } from "node:fs";
import { CoreError } from "@tntfx/jai-core-client";
export interface ProtectedKeyStore {
  get(provider: string): Promise<string | null>;
  set(provider: string, value: string): Promise<void>;
  delete(provider: string): Promise<void>;
}
/** Private native helper receives keys through stdin, never arguments or logs. */
export function keychainStore(profile: string): ProtectedKeyStore {
  const service = `io.jai.core.${createHash("sha256").update(resolve(profile)).digest("hex")}`;
  const helper = resolve(import.meta.dirname, "keychain-helper");
  const unavailable = () =>
    new CoreError("CAPABILITY_UNAVAILABLE", "Protected key storage is unavailable on this host.");
  async function call(action: string, account: string, value?: string): Promise<string | null> {
    if (process.platform !== "darwin" || !existsSync(helper)) throw unavailable();
    return new Promise((resolve, reject) => {
      const child = spawn(helper, [], { stdio: ["pipe", "pipe", "ignore"] });
      let bytes = 0;
      const chunks: Buffer[] = [];
      child.stdout.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 4096) {
          child.kill();
          reject(unavailable());
        } else chunks.push(chunk);
      });
      child.once("error", () => reject(unavailable()));
      child.stdin.on("error", () => reject(unavailable()));
      child.once("close", (status) => {
        try {
          if (status !== 0) throw unavailable();
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")).value ?? null);
        } catch {
          reject(unavailable());
        } finally {
          for (const chunk of chunks) chunk.fill(0);
        }
      });
      child.stdin.end(JSON.stringify({ action, service, account, value }));
    });
  }
  return {
    get: (provider) => call("get", provider),
    set: async (provider, value) => {
      await call("set", provider, value);
    },
    delete: async (provider) => {
      await call("delete", provider);
    },
  };
}
