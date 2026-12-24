import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, realpath, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { buildPlanner } from "../../../plugins/jai/build-planner.mjs";
import { stageVerifiedFixture } from "./signed-fixture.mjs";
import { nodeLauncher } from "../src/node-launcher.ts";
import { PluginSupervisor } from "../src/supervisor.ts";
import {
  plannerMethods,
  PlannerHostServices,
  plannerProxy,
  plannerReadBlock,
} from "../src/planner-proxy.ts";
const admission = { apiVersion: "1.1.0" };
const bootstrap = fileURLToPath(new URL("../src/node-bootstrap.ts", import.meta.url));
const account = {
  id: "google:fixture@example.test",
  provider: "google",
  address: "fixture@example.test",
  state: "connected",
  blocks: { calendar: true, tasks: true, mail: true },
  missing: [],
};
const foreign = { ...account, id: "google:other@example.test", address: "other@example.test" };
const authority = {
  chatId: "chat-fixture",
  ownerChatId: "chat-fixture",
  turnId: "turn-fixture",
  permissions: new Set([
    "planner.accounts",
    "planner.accountRead",
    "planner.defaults",
    "planner.approved",
  ]),
};
const context = { chatId: authority.chatId, role: "chat", signal: new AbortController().signal };
const event = {
  id: "event-fixture",
  summary: "Synthetic seminar",
  description: "fixture-note-never-in-cache",
  status: "confirmed",
  start: { date: "2030-04-10" },
  end: { date: "2030-04-11" },
  organizer: { self: true },
  etag: '"1"',
};
const task = {
  id: "task-fixture",
  title: "Synthetic task",
  status: "needsAction",
  due: "2030-04-10T00:00:00.000Z",
  notes: "private-task-note",
};
const calendars = {
  items: [
    {
      id: "calendar-fixture",
      summary: "Fixture Calendar",
      accessRole: "owner",
      selected: true,
      primary: true,
    },
  ],
};
const lists = { items: [{ id: "list-fixture", title: "Fixture List" }] };
const op = {
  op: "event.create",
  account: account.address,
  calendar: "calendar-fixture",
  fields: { title: "Synthetic addition", date: "2030-04-10", lastDate: "2030-04-10", allDay: true },
};
async function setup(t, launcher = nodeLauncher(bootstrap)) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "jai-planner-fixture-")));
  const data = join(dir, "plugin-data");
  await mkdir(data, { mode: 0o700 });
  const artifact = await buildPlanner(admission);
  assert.deepEqual((await buildPlanner(admission)).bytes, artifact.bytes);
  // OAuth clients and account token stores are excluded from the downloaded code.
  assert.ok(!artifact.inputs.includes("packages/accounts/src/google.ts"));
  assert.ok(!artifact.inputs.includes("packages/accounts/src/microsoft.ts"));
  assert.ok(!artifact.inputs.includes("packages/accounts/src/provider-request.ts"));
  const staged = await stageVerifiedFixture(artifact, admission, dir);
  const binding = { ...staged, cwd: data, environment: { HOME: data, TMPDIR: data } };
  const reads = [];
  const services = new PlannerHostServices({
    accounts: async () => [account, foreign],
    defaults: async () => ({
      order: [account.id, foreign.id],
      provider: "google",
      google: account.id,
    }),
    read: async (view, request, scope) => {
      scope.check();
      assert.equal(view.id, account.id);
      reads.push(request);
      const path = new URL(request.url).pathname;
      if (path.endsWith("/calendarList")) return { status: 200, body: calendars };
      if (path.endsWith("/events")) return { status: 200, body: { items: [event] } };
      if (path.endsWith("/lists")) return { status: 200, body: lists };
      if (path.endsWith("/tasks")) return { status: 200, body: { items: [task] } };
      if (path.endsWith("/messages")) return { status: 200, body: { messages: [] } };
      throw Error("Unexpected fixture route: " + path);
    },
  });
  const supervisors = [];
  const start = async (launcher = nodeLauncher(bootstrap)) => {
    const supervisor = new PluginSupervisor(launcher, {
      current: (c) => c.sha256 === binding.sha256 && c.principal === binding.principal,
      outbound: () => plannerMethods,
      services: () => services.services(),
      onStatus: () => {},
    });
    supervisors.push(supervisor);
    await supervisor.activate(binding);
    return supervisor;
  };
  t.after(async () => {
    for (const sup of supervisors.reverse()) await sup.close();
    await rm(dir, { recursive: true, force: true });
  });
  const supervisor = await start(launcher);
  const progress = [];
  const proxy = (approve, active = supervisor) =>
    plannerProxy({
      supervisor: active,
      binding,
      services,
      authorize: (call) =>
        call.chatId === authority.chatId
          ? { authority, accountIds: new Set([account.id]) }
          : undefined,
      approve,
      onProgress: (_call, event) => {
        progress.push(event.phase);
      },
    });
  return { data, binding, reads, services, supervisor, proxy, progress, start };
}
test("verified Planner package runs real reads, card rendering, owned cache and a dry proposal", async (t) => {
  const { data, reads, proxy, progress } = await setup(t);
  const remote = proxy();
  const planner = remote.factory(context);
  const input = { from: "2030-04-10", to: "2030-04-10", timeZone: "UTC" };
  // Parallel tools each have a distinct broker scope in the same turn.
  const [calendar, todos] = await Promise.all([
    planner.calendar(input, context.signal),
    planner.todos({ from: input.from, to: input.to }, context.signal),
  ]);
  assert.match(calendar.text, /Synthetic seminar/);
  assert.match(todos.text, /Synthetic task/);
  assert.match(todos.text, /Apple Reminders was not searched/);
  assert.equal(JSON.parse(calendar.record).events.length, 1);
  assert.equal(JSON.parse(todos.record).todos.length, 1);
  assert.ok(!calendar.record.includes(event.summary));
  assert.ok(!todos.record.includes(task.title));
  assert.ok(reads.every((r) => r.account === account.address));
  const mail = await planner.mailSearch({}, context.signal);
  assert.match(mail.text, /No email found/);
  const card = await remote.card(context, "calendar_read", { from: input.from, timeZone: "UTC" });
  assert.equal(card.kind, "day");
  assert.equal(card.events[0].title, event.summary);
  const cached = await readFile(join(data, "planner", "cache.json"), "utf8");
  assert.match(cached, /Synthetic seminar/);
  assert.ok(!cached.includes(event.description));
  assert.ok(!cached.includes(task.notes));
  assert.ok(!cached.includes(foreign.address));
  const proposal = await planner.write(op, { dry: true });
  assert.equal(proposal.state, "asking");
  assert.equal(proposal.after.title, op.fields.title);
  // The unapproved proxy cannot apply even the unchanged proposal.
  await assert.rejects(planner.write(op, { expect: proposal }), { code: "PERMISSION_DENIED" });
  assert.ok(
    progress.includes("reading") && progress.includes("ready") && progress.includes("proposing"),
  );
});

test("native approval executes one exact proposal once, with no child provider write", async (t) => {
  const { proxy, reads } = await setup(t);
  const proposing = proxy().factory(context);
  const proposal = await proposing.write(op, { dry: true });
  let pending = { kind: "write", op, expect: proposal };
  const mutations = [];
  const sending = [];
  const remote = proxy((request, call, _admission, callbacks) => {
    if (call.role !== "chat" || !pending || !isDeepStrictEqual(request, pending)) return undefined;
    const selected = pending;
    pending = null;
    return async (native) => {
      native.check();
      callbacks.sending?.({ ...proposal, state: "sending" });
      mutations.push(selected);
      return { ...proposal, state: "done", id: "fake-result", key: "fake-key" };
    };
  });
  const planner = remote.factory(context);
  await assert.rejects(
    planner.write({ ...op, fields: { ...op.fields, title: "Widened" } }, { expect: proposal }),
    { code: "PERMISSION_DENIED" },
  );
  await assert.rejects(
    remote.factory({ ...context, role: "agent" }).write(op, { expect: proposal }),
    { code: "PERMISSION_DENIED" },
  );
  const committed = await planner.write(op, {
    expect: proposal,
    sending: (change) => sending.push(change.state),
  });
  assert.equal(committed.state, "done");
  assert.deepEqual(sending, ["sending"]);
  assert.equal(mutations.length, 1);
  await assert.rejects(planner.write(op, { expect: proposal }), { code: "PERMISSION_DENIED" });
  assert.ok(reads.every((r) => plannerReadBlock(r) !== undefined));
});

test("broker rejects foreign accounts, blocks, traversal, arbitrary hosts, send endpoints, and approval reuse", async (t) => {
  const { binding, services } = await setup(t);
  const request = {
    provider: "google",
    account: account.address,
    url: "https://www.googleapis.com/calendar/v3/users/me/calendarList",
  };
  const proof = { kind: "write", op };
  let applied = 0;
  const grant = services.register(
    binding,
    { authority, accountIds: new Set([account.id]) },
    new Set(["calendar"]),
    {
      request: proof,
      run: async () => {
        applied++;
        return {
          v: 1,
          action: "create",
          kind: "event",
          provider: "google",
          account: account.address,
          container: "c",
          containerName: "C",
          id: "x",
          key: "k",
          title: "Fixture",
          day: "2030-04-10",
          zone: "UTC",
          state: "done",
          undoable: true,
        };
      },
    },
  );
  const invoke = {
    check() {},
    signal: new AbortController().signal,
    handle: "fixture",
    emit: async () => {},
  };
  const broker = services.services();
  const get = broker.get("planner.accountRead"),
    apply = broker.get("planner.approved");
  assert.equal(get.allowed(binding, { ...grant.authority, turnId: "foreign" }), false);
  for (const bad of [
    { ...request, account: foreign.address },
    { ...request, url: "https://example.test/calendar" },
    { ...request, url: "https://www.googleapis.com/calendar/v3/calendars/%2e%2e/events" },
    { ...request, url: "https://gmail.googleapis.com/gmail/v1/users/me/messages" },
    { ...request, url: "https://gmail.googleapis.com/gmail/v1/users/me/messages/send" },
  ]) {
    await assert.rejects(get.run(bad, invoke, grant.authority, binding), {
      code: "PERMISSION_DENIED",
    });
  }
  assert.equal((await get.run(request, invoke, grant.authority, binding)).status, 200);
  await assert.rejects(
    apply.run(
      { ...proof, op: { ...op, fields: { ...op.fields, title: "modified" } } },
      invoke,
      grant.authority,
      binding,
    ),
    { code: "PERMISSION_DENIED" },
  );
  assert.equal((await apply.run(proof, invoke, grant.authority, binding)).change.state, "done");
  await assert.rejects(apply.run(proof, invoke, grant.authority, binding), {
    code: "PERMISSION_DENIED",
  });
  assert.equal(applied, 1);
  grant.close();
  assert.equal(get.allowed(binding, grant.authority), false);
});

test("native partial-write failure and dry refusal preserve Planner receipts and uncertainty", async (t) => {
  const { proxy } = await setup(t);
  const original = proxy().factory(context);
  await assert.rejects(
    original.write({ ...op, calendar: "missing" }, { dry: true }),
    (error) => typeof error.message === "string" && error.message !== "INTERNAL_ERROR",
  );
  const proposal = await original.write(op, { dry: true });
  let available = true;
  const remote = proxy(() => {
    if (!available) return undefined;
    available = false;
    return async (native) => {
      native.check();
      throw Object.assign(new Error("Synthetic provider response lost"), {
        unsure: true,
        change: { ...proposal, state: "failed", reason: "Synthetic provider response lost" },
      });
    };
  }).factory(context);
  await assert.rejects(
    remote.write(op, { expect: proposal }),
    (error) =>
      error.unsure === true &&
      error.change.state === "failed" &&
      error.message === "Synthetic provider response lost",
  );
});

test("lost native acknowledgement marks the result uncertain and discards stale cache on restart", async (t) => {
  const launcher = nodeLauncher(bootstrap);
  const interrupted = {
    launch(binding) {
      const child = launcher.launch(binding);
      let nativeRequest;
      const transport = child.transport;
      return {
        ...child,
        transport: {
          onMessage(listener) {
            return transport.onMessage((frame) => {
              if (frame.kind === "request" && frame.method === "planner.approved")
                nativeRequest = frame.id;
              listener(frame);
            });
          },
          send(frame) {
            if (frame.kind === "result" && frame.id === nativeRequest) {
              void child.stop();
              return;
            }
            return transport.send(frame);
          },
          onClose: transport.onClose.bind(transport),
          close: transport.close.bind(transport),
        },
      };
    },
  };
  const { proxy, data, supervisor, start } = await setup(t, interrupted);
  const first = proxy().factory(context);
  await first.calendar({ from: "2030-04-10", to: "2030-04-10" }, context.signal);
  await readFile(join(data, "planner", "cache.json"));
  const proposal = await first.write(op, { dry: true });
  let applied = 0;
  let available = true;
  const approve = () => {
    if (!available) return undefined;
    available = false;
    return async (native) => {
      native.check();
      applied++;
      return { ...proposal, state: "done" };
    };
  };
  const remote = proxy(approve).factory(context);
  await assert.rejects(remote.write(op, { expect: proposal }), (error) => error.unsure === true);
  assert.equal(applied, 1);
  await supervisor.close();
  await readFile(join(data, "planner", "pending-native-change"));
  const restarted = await start();
  await assert.rejects(readFile(join(data, "planner", "cache.json")), { code: "ENOENT" });
  await assert.rejects(proxy(approve, restarted).factory(context).write(op, { expect: proposal }), {
    code: "PERMISSION_DENIED",
  });
  assert.equal(applied, 1);
});
