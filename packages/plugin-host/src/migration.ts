import type { PluginMigrationRequest } from "@jai/plugin-store/lifecycle";
import { PluginSupervisor, type InstalledBinding } from "./supervisor.ts";
import type { PluginOutput } from "./developer-log.ts";
import type { PluginLauncher } from "./node-launcher.ts";
import type { Method } from "./rpc.ts";

/** A fresh process runs only the declared migration method and has no reverse host capabilities. */
export async function runPluginMigration(
  launcher: PluginLauncher,
  request: PluginMigrationRequest,
  output?: PluginOutput,
): Promise<void> {
  const binding: InstalledBinding = {
    id: request.id,
    version: request.to,
    principal: request.lineage,
    sha256: request.sha256,
    entry: request.entry,
    cwd: request.workingDirectory,
    environment: { HOME: request.workingDirectory, TMPDIR: request.workingDirectory },
    output,
  };
  const method: Method = {
    args: (value) =>
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Object.keys(value).length === 2 &&
      value.from === request.from &&
      value.to === request.to,
    result: (value) => value === true,
    mutates: true,
    timeoutMs: 120_000,
  };
  const supervisor = new PluginSupervisor(launcher, {
    current: (candidate) =>
      candidate.id === binding.id &&
      candidate.principal === binding.principal &&
      candidate.sha256 === binding.sha256,
    outbound: () => new Map([["migration.apply", method]]),
    services: () => new Map(),
    onStatus: () => {},
  });
  try {
    await supervisor.activate(binding);
    const lease = supervisor.acquire(binding.id, binding);
    try {
      await lease.call(
        "migration.apply",
        { from: request.from, to: request.to },
        {
          chatId: request.operation,
          ownerChatId: request.operation,
          turnId: request.operation,
          permissions: new Set(),
        },
      );
    } finally {
      lease.release();
    }
  } finally {
    await supervisor.close();
  }
}
