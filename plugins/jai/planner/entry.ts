import { AsyncLocalStorage } from "node:async_hooks";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  definePlugin,
  type RuntimeContext,
  type RuntimeMethod,
} from "../../../packages/plugin-api/src/runtime.ts";
import {
  plannerWireMethods,
  plannerChangeOutcome,
  type PlannerChangeOutcome,
  type PlannerAccountView,
  type PlannerAccountRead,
  type PlannerApprovedRequest,
} from "../../../packages/plugin-api/src/planner-wire.ts";
import { toWire } from "../../../packages/plugin-api/src/wire-dto.ts";
import type { AccountDefaults, PlannerOp } from "../../../packages/plugin-api/src/contracts.ts";
import { createPlanner, type PlannerOptions } from "../../../packages/accounts/src/planner.ts";
import type { RemindersRead } from "../../../packages/accounts/src/reminders-types.ts";
import { createPlannerCache } from "../../../packages/accounts/src/planner-cache.ts";
import type {
  CalendarReadInput,
  TodoReadInput,
  EmailSearchInput,
} from "../../../packages/engine/src/tools/planner.ts";

const requests = new AsyncLocalStorage<RuntimeContext>();
const runtime = () => {
  const context = requests.getStore();
  if (!context) throw new Error("Planner request has ended");
  context.signal.throwIfAborted();
  return context;
};
const host = async <T>(method: string, value: unknown) =>
  (await runtime().host.call(method, toWire(value))) as unknown as T;
const accountViews = () => host<PlannerAccountView[]>("planner.accounts", null);
const list = async (provider: PlannerAccountView["provider"]) =>
  (await accountViews()).filter((v) => v.provider === provider);
const read = (args: PlannerAccountRead) =>
  host<{ status: number; body: any }>("planner.accountRead", args);
const send = (
  provider: PlannerAccountView["provider"],
  account: string,
  method: string,
  url: string,
  options?: { zone?: string; prefer?: string[] },
) => {
  if (method !== "GET") throw new Error("Planner mutations require host approval");
  return read({ provider, account, url, zone: options?.zone, prefer: options?.prefer });
};
const cacheDir = join(process.cwd(), "planner");
const cachePath = join(cacheDir, "cache.json");
const dirtyPath = join(cacheDir, "pending-native-change");
for (const path of [cacheDir, cachePath, `${cachePath}.${process.pid}.tmp`, dirtyPath]) {
  const status = lstatSync(path, { throwIfNoEntry: false });
  if (
    status &&
    (status.isSymbolicLink() ||
      (path === cacheDir ? !status.isDirectory() : !status.isFile() || status.nlink !== 1))
  )
    throw new Error("Unsafe Planner cache path");
}
const cache = createPlannerCache({ dir: cacheDir });
// If a child disappeared while its host was writing, no cached read is considered fresh on restart.
if (lstatSync(dirtyPath, { throwIfNoEntry: false })) {
  cache.clear();
  rmSync(dirtyPath);
}
let nativeWrites = 0;
function beginNativeWrite() {
  if (nativeWrites === 0) {
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    const marker = openSync(dirtyPath, "wx", 0o600);
    try {
      fsyncSync(marker);
    } finally {
      closeSync(marker);
    }
  }
  nativeWrites++;
}
function endNativeWrite() {
  if (--nativeWrites === 0) rmSync(dirtyPath, { force: true });
}
const options: PlannerOptions = {
  cache,
  google: {
    list: () => list("google"),
    getUrl: (account, url) => read({ provider: "google", account, url }),
    send: (account, method, url) => send("google", account, method, url),
  },
  microsoft: {
    list: () => list("microsoft"),
    get: (account, url, _signal, zone) => read({ provider: "microsoft", account, url, zone }),
    send: (account, method, url, options) => send("microsoft", account, method, url, options),
  },
  defaults: () => host<AccountDefaults>("planner.defaults", null),
  reminders: {
    read: async (options) => {
      try {
        return await host<RemindersRead>("planner.reminders", options ?? {});
      } catch {
        return {
          rows: [],
          counted: false,
          line: "Apple Reminders was not searched: unavailable.",
          problem: null,
          fetched: false,
          asOf: Date.now(),
        };
      }
    },
  },
};
const planner = createPlanner(options);
const capability = planner.capability();
const methods: Record<string, RuntimeMethod> = {};
function method<T>(
  name: string,
  run: (input: T, context: RuntimeContext) => unknown | Promise<unknown>,
  phase?: "reading" | "proposing" | "approved",
) {
  const schema = plannerWireMethods.get(`planner.${name}`)!;
  methods[`planner.${name}`] = {
    args: schema.args,
    result: schema.result,
    event: schema.event,
    run: (input, context) =>
      requests.run(context, async () => {
        context.signal.throwIfAborted();
        if (phase) await context.emit({ phase });
        const output = await run(input as T, context);
        if (phase) await context.emit({ phase: "ready" });
        return toWire(output);
      }),
  };
}
method<CalendarReadInput>(
  "calendar",
  (input, context) => capability.calendar(input, context.signal),
  "reading",
);
method<TodoReadInput>(
  "todos",
  (input, context) => capability.todos(input, context.signal),
  "reading",
);
method<EmailSearchInput>(
  "mailSearch",
  (input, context) => capability.mailSearch!(input, context.signal),
  "reading",
);
method<{ email: string }>(
  "mailRead",
  (input, context) => capability.mailRead!(input, context.signal),
  "reading",
);
method<PlannerOp>(
  "propose",
  (input, context) =>
    plannerChangeOutcome(() => capability.write!(input, { dry: true, signal: context.signal })),
  "proposing",
);
method<PlannerApprovedRequest>(
  "commit",
  async (input) => {
    // Mark reads stale before the native mutation and after it finishes. If this process is lost after a commit,
    // the stored cache is already stale on restart; concurrent reads cannot restore the pre-write view.
    const accounts = (await accountViews()).map((view) => view.id);
    beginNativeWrite();
    try {
      planner.invalidateAccounts(accounts);
      return await host<PlannerChangeOutcome>("planner.approved", input);
    } finally {
      planner.invalidateAccounts(accounts);
      endNativeWrite();
    }
  },
  "approved",
);
method<{ tool: string; args: Record<string, unknown>; freshTodos: string[] | null }>(
  "card",
  (input, context) =>
    planner.card(
      input.tool,
      input.args,
      context.signal,
      input.freshTodos ? new Set(input.freshTodos) : undefined,
    ),
  "reading",
);
method<string>("item", (input) => planner.windowItem(input));
method("choices", () => planner.windowChoices());
method("accountsChanged", async () => {
  await planner.accountsChanged();
  return null;
});
export const activate = definePlugin({
  version: 1,
  methods,
  hostMethods: [
    "planner.accounts",
    "planner.accountRead",
    "planner.defaults",
    "planner.approved",
    "planner.reminders",
  ],
});
