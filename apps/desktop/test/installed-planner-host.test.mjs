import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { ChatEngine } from "@jai/engine";
import { createHostAccounts } from "@jai/core-host/accounts";
import { encode } from "@jai/accounts/account-session";
import { guardedFetch } from "@jai/accounts/provider-request";
import { buildPlanner } from "../../../plugins/jai/build-planner.mjs";
import { stageVerifiedFixture } from "../../../packages/plugin-host/test/signed-fixture.mjs";
import { nodeLauncher } from "@jai/plugin-host/node-launcher";
import { PluginSupervisor } from "@jai/plugin-host/supervisor";
import { plannerProxy, plannerMethods } from "@jai/plugin-host/planner-proxy";
import { createInstalledPlannerHost } from "../src/installed-planner-host.ts";
import { registerPlanner } from "../src/planner-ipc.ts";
import { G, M, gEvent, mEvent, provider, zone } from "./fixtures/planner-provider.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const admission = { apiVersion: "1.1.0" };

test("verified installed Planner uses real host accounts, native writes and the exact Core Apply/Undo gate", async (t) => {
  const profile = await realpath(await mkdtemp(join(tmpdir(), "jai-installed-planner-")));
  const fake = provider({
    memory: true,
    google: {
      events: [gEvent("E-fixture", { summary: "Fixture appointment" })],
      tasks: [
        {
          id: "T-fixture",
          title: "Fixture todo",
          status: "needsAction",
          due: "2026-12-11T00:00:00Z",
        },
      ],
    },
    microsoft: { events: [mEvent("M-fixture", { subject: "Fixture Microsoft" })] },
  });
  const engine = new ChatEngine({
    dbPath: ":memory:",
    transport: { run: async () => "fixture" },
    pluginInvocationStorage: new AsyncLocalStorage(),
  });
  const records = new Map([
    [
      `google:${G}`,
      encode({
        refreshToken: "synthetic-g",
        email: G,
        scope: ["calendar.readonly", "calendar.events", "tasks", "gmail.modify"],
      }),
    ],
    [
      "microsoft:fixture",
      encode({
        refreshToken: "synthetic-m",
        email: M,
        scope: ["calendars.readwrite", "tasks.readwrite", "mail.readwrite"],
      }),
    ],
  ]);
  let refreshes = 0;
  const store = {
    async getKey(id) {
      return records.get(id) ?? null;
    },
    async setKey(id, value) {
      records.set(id, value);
    },
    async removeKey(id) {
      records.delete(id);
    },
    async list() {
      return [...records.keys()];
    },
  };
  const accounts = createHostAccounts(() => engine, {
    store,
    googleClient: () => ({
      clientId: "synthetic-google-client",
      clientSecret: "synthetic-google-secret",
    }),
    microsoftClient: () => ({ clientId: "synthetic-microsoft-client" }),
    async fetch(url, options) {
      if (new URL(url).pathname.endsWith("/token")) {
        refreshes++;
        return Response.json({ access_token: "synthetic-access", expires_in: 3600 });
      }
      assert.equal(new Headers(options.headers).get("authorization"), "Bearer synthetic-access");
      assert.equal(options.check, undefined, "host authority must not reach network transport");
      return fake.fetch(url, options);
    },
  });
  let selected;
  const host = createInstalledPlannerHost({
    engine: () => engine,
    accounts,
    organizer: () => selected,
    zone: () => zone,
    now: () => Date.parse("2026-12-11T10:00:00Z"),
  });
  await host.refreshAccounts();
  assert.equal(refreshes, 0);
  assert.equal((await host.window.windowWrite("todo_create", { title: "No organizer" })).ok, false);
  assert.deepEqual((await host.window.windowChoices()).calendars, []);

  const artifact = await buildPlanner(admission);
  const staged = await stageVerifiedFixture(artifact, admission, profile);
  const data = join(profile, "organizer-data");
  await mkdir(data, { mode: 0o700 });
  const binding = { ...staged, cwd: data, environment: { HOME: data, TMPDIR: data } };
  const supervisor = new PluginSupervisor(
    nodeLauncher(join(root, "packages/plugin-host/src/node-bootstrap.ts")),
    {
      current: (candidate) =>
        candidate.sha256 === binding.sha256 && candidate.principal === binding.principal,
      outbound: () => plannerMethods,
      services: () => host.planner.services.services(),
      onStatus() {},
    },
  );
  t.after(async () => {
    selected = undefined;
    await supervisor.close();
    await engine.shutdown();
    engine.close();
    await rm(profile, { recursive: true, force: true });
  });
  await supervisor.activate(binding);
  selected = plannerProxy({ supervisor, binding, ...host.planner });
  engine.planner = selected.factory;
  await host.refresh();
  const handlers = new Map();
  registerPlanner(host.window, (channel, fn) => handlers.set(channel, fn));
  const invoke = (channel, ...args) => handlers.get("jai:planner-" + channel)({}, ...args);
  const card = await invoke("card", "calendar_read", { from: "2026-12-11", timeZone: zone });
  assert.ok(card.events.some((event) => event.title === "Fixture appointment"));
  assert.ok(card.events.some((event) => event.title === "Fixture Microsoft"));
  assert.ok(refreshes >= 2);
  const key = card.events.find((event) => event.title === "Fixture appointment").key;
  const initial = await invoke("item", key);
  assert.equal(initial.ok, true);
  const todo = (await invoke("card", "todo_read", { from: "2026-12-11" })).todos.find(
    (row) => row.title === "Fixture todo",
  );
  const changed = await invoke("write", "todo_change", { todo: todo.key, done: true });
  assert.equal(changed.ok, true, changed.message);
  assert.ok(changed.todoReceipt.revision > 0);
  const readDone = await invoke("card", "todo_read", { from: "2026-12-11", done: true });
  assert.equal(
    readDone.todos.find((row) => row.key === todo.key).doneRevision,
    changed.todoReceipt.revision,
  );
  assert.equal(fake.state.tasks.get("T-fixture").status, "completed");

  // A dry proposal from an ordinary Core chat is backed by verified reads only. A direct commit
  // from any caller without the Core Apply state is rejected.
  const chat = engine.createChat("Fixture");
  const signal = new AbortController().signal;
  const call = { chatId: chat.id, role: "chat", signal };
  const op = { op: "event.change", key, fields: { title: "Approved edit" } };
  const proposal = await engine.withPluginInvocation(
    {
      chatId: chat.id,
      workspaceChatId: chat.id,
      turnId: randomUUID(),
      signal,
      purpose: "turn",
      userTurn: true,
      preferred: "automatic",
    },
    () => selected.factory(call).write(op, { dry: true }),
  );
  assert.equal(proposal.state, "asking");
  const count = fake.writes().length;
  await assert.rejects(selected.factory(call).write(op, { expect: proposal }), {
    code: "PERMISSION_DENIED",
  });
  assert.equal(fake.writes().length, count);
  const toolCallId = randomUUID();
  engine.askPlannerCard(chat.id, toolCallId, op, proposal);
  const stored = engine.plannerStore.ofChat(chat.id)[0];
  await engine.applyPlannerCard(stored.id, stored.decisionId);
  assert.equal(engine.plannerStore.ofChat(chat.id)[0].state, "saved");
  assert.equal(fake.state.events.get("E-fixture").summary, "Approved edit");
  assert.equal(fake.writes().length, count + 1);
  await engine.undoPlannerChange(chat.id, toolCallId);
  assert.equal(fake.state.events.get("E-fixture").summary, "Fixture appointment");
  assert.equal(fake.writes().length, count + 2);
  await assert.rejects(selected.factory(call).write(op, { expect: proposal }), {
    code: "PERMISSION_DENIED",
  });

  // The host refuses the old item when that exact account is disconnected, even if a stale card remains.
  records.delete(`google:${G}`);
  await host.refresh();
  const before = fake.writes().length;
  const stale = await invoke("write", "todo_change", { todo: todo.key, done: false });
  assert.equal(stale.ok, false);
  assert.equal(fake.writes().length, before);
  selected = undefined;
  assert.equal((await invoke("write", "todo_create", { title: "No plugin" })).ok, false);
});

test("the guarded host checks a live approval after asynchronous Graph destination lookup and before the mutation", async () => {
  let permitted = true,
    writes = 0;
  const check = () => {
    if (!permitted) throw new Error("approval revoked");
  };
  const fetch = guardedFetch("microsoft", async (url, init) => {
    if (init.method === "GET") {
      permitted = false;
      return Response.json({ id: new URL(url).pathname.split("/").at(-1) });
    }
    writes++;
    return Response.json({});
  });
  await assert.rejects(
    fetch("https://graph.microsoft.com/v1.0/me/messages/example/move", {
      method: "POST",
      body: JSON.stringify({ destinationId: "safe" }),
      check,
    }),
    /approval revoked/,
  );
  assert.equal(writes, 0);
});
