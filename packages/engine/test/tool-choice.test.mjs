import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { ToolRegistry } from "../src/tools/registry.ts";
import { createMacTools } from "../../core/src/mac-tools.ts";

// The tool provider chosen per family (`tool.<family>`, Settings > Plugins): when it applies, and that a switch leaves nothing of the
// old provider running. Bash jobs here are real processes; the models and the other providers are fakes.

const route = { id: "one", provider: "test", account: "a", model: "model" };
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw Error("timeout");
    await pause(10);
  }
};
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** An engine whose model is `run(request)`, over `registry(dir)`. */
function fixture(t, registry, run = async () => "ok") {
  const dir = mkdtempSync(join(tmpdir(), "jai-tool-choice-"));
  const tools = registry(dir);
  const options = {
    dbPath: join(dir, "db.sqlite"),
    routes: [route],
    toolRegistry: tools,
    transport: { run: (request) => (request.purpose ? "{}" : run(request)) },
  };
  let engine = new FixtureChatEngine(options);
  t.after(async () => {
    engine.interruptRuns();
    await engine.whenIdle();
    if (!engine.closed) engine.close();
    await tools.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    engine,
    tools,
    reopen() {
      engine.close();
      return (engine = new FixtureChatEngine(options));
    },
  };
}

const webProvider = (id, execute) => ({
  family: "web",
  id,
  version: "1",
  label: id,
  line: id,
  create: () => ({
    web_search: { id: id + "-search", version: "1", execute },
    web_fetch: { id: id + "-fetch", version: "1", execute },
  }),
});
const host = { workspaceRoot: tmpdir(), secret: () => null };
const twoWebs = (execute = {}) =>
  new ToolRegistry()
    .registerPlugin(
      webProvider("first", execute.first ?? (async () => ({ content: "from first" }))),
      host,
    )
    .registerPlugin(
      webProvider("second", execute.second ?? (async () => ({ content: "from second" }))),
      host,
    );
const search = (tools, id) =>
  tools.call({ name: "web_search", id, arguments: { query: "anything" } });
const webStatus = (engine) => engine.toolChoicesStatus().find((s) => s.family === "web");

test("with nothing saved a turn takes the registry's selection as before", async (t) => {
  const selections = [];
  let sent;
  const { engine, tools } = fixture(
    t,
    (dir) => {
      const registry = createMacTools({ workspaceRoot: dir });
      const snapshot = registry.snapshot.bind(registry);
      registry.snapshot = (selection) => {
        selections.push(selection);
        return snapshot(selection);
      };
      return registry;
    },
    async ({ tools: turn }) => {
      sent = turn.definitions.map((d) => d.name);
      return "ok";
    },
  );
  const chat = engine.createChat();
  selections.length = 0;
  await engine.send(chat.id, "go", route.id);
  assert.ok(selections.length > 0);
  assert.ok(selections.every((s) => s === undefined));
  const offered = tools.snapshot().map((b) => b.definition.name);
  assert.deepEqual(
    sent,
    offered.filter((name) => sent.includes(name)),
  );
  assert.ok(sent.includes("web_search") && sent.includes("bash"));
});

test("a saved choice is checked, stays for the next start, and an unknown one is left as it is", async (t) => {
  const f = fixture(t, () => twoWebs());
  let { engine } = f;
  assert.deepEqual(
    [webStatus(engine).value, webStatus(engine).defaultKey, webStatus(engine).uses],
    ["first@1", "first@1", ["first@1"]],
  );
  assert.throws(() => engine.setSetting("tool.web", "third@1"), /Unknown tool plugin/);
  assert.throws(() => engine.setSetting("tool.maps", "first@1"), /Unknown setting/);
  assert.throws(() => engine.setSetting("tool.files", "mac-files@1"), /Unknown tool plugin/);
  engine.setSetting("tool.web", "second@1");
  engine = f.reopen();
  assert.equal(webStatus(engine).value, "second@1");
  // Saved by a version that has more: the default is used, the value stays, and the other families still save.
  engine.db.prepare("UPDATE settings SET value=? WHERE key='tool.web'").run('"later@9"');
  assert.deepEqual(
    [webStatus(engine).value, webStatus(engine).unknownSaved],
    ["first@1", "later@9"],
  );
  engine.setSetting("tool.bash", null);
  assert.equal(engine.getSettings()["tool.web"], "later@9");
});

test("a family the launch profile fixed keeps the profile's selection and refuses a change", async (t) => {
  let results = [];
  const { engine } = fixture(
    t,
    (dir) =>
      createMacTools({
        workspaceRoot: dir,
        selection: { web_search: "first-search@1" },
        plugins: [webProvider("first", async () => ({ content: "from the profile" }))],
      }),
    async ({ tools: turn }) => {
      results.push((await search(turn, "a")).content);
      return "ok";
    },
  );
  assert.deepEqual(webStatus(engine).fixed, ["first-search@1"]);
  assert.equal(webStatus(engine).value, null);
  // web_fetch is still Tavily's, so both are in use.
  assert.deepEqual(webStatus(engine).uses, ["tavily@1", "first@1"]);
  assert.throws(() => engine.setSetting("tool.web", "tavily@1"), /Web is fixed for this launch/);
  // A row left in the database from an earlier launch does not win over the profile.
  engine.db.prepare("INSERT INTO settings(key,value) VALUES('tool.web',?)").run('"tavily@1"');
  await engine.send(engine.createChat().id, "go", route.id);
  assert.match(results[0], /from the profile/);
});

test("a switch applies from the next turn; the running one ends on what it started with", async (t) => {
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const results = [];
  let turns = 0;
  const { engine } = fixture(
    t,
    () =>
      twoWebs({
        first: async () => {
          entered.resolve();
          await gate.promise;
          return { content: "from first" };
        },
      }),
    async ({ tools: turn }) => {
      const n = ++turns;
      results.push((await search(turn, "a" + n)).content);
      results.push((await search(turn, "b" + n)).content);
      return "ok";
    },
  );
  const chat = engine.createChat();
  const running = engine.send(chat.id, "go", route.id);
  await entered.promise;
  engine.setSetting("tool.web", "second@1");
  gate.resolve();
  await running;
  await engine.send(chat.id, "again", route.id);
  assert.deepEqual(
    results.map((r) => r.match(/from \w+/)[0]),
    ["from first", "from first", "from second", "from second"],
  );
  // What each call is stored as: the provider's implementation that ran it.
  assert.deepEqual(
    engine.db
      .prepare("SELECT implementation FROM tool_calls ORDER BY rowid")
      .all()
      .map((row) => row.implementation),
    ["first-search", "first-search", "second-search", "second-search"],
  );
});

const otherBash = {
  family: "bash",
  id: "other-bash",
  version: "1",
  label: "Other",
  line: "Another bash",
  create: () => ({
    bash: { id: "other-bash", version: "1", execute: async () => ({ content: "other" }) },
  }),
};

/**
 * The app's bash beside another one, with job wakes on. A chat's message is a command for `step`: each turn starts the jobs asked
 * for, and `hold` keeps it running until the test lets it go.
 */
function bashFixture(t) {
  const jobs = [];
  const holds = new Map();
  const turns = [];
  let n = 0;
  const start = async (turn) => {
    const id = "call" + ++n;
    const result = await turn.call({
      name: "bash",
      id,
      arguments: { action: "start", command: "sleep 30" },
    });
    const job = JSON.parse(result.content);
    jobs.push(job);
    return job;
  };
  const f = fixture(
    t,
    (dir) =>
      createMacTools({
        workspaceRoot: dir,
        wakeOnEnd: true,
        keepRunning: true,
        plugins: [otherBash],
      }),
    async ({ tools: turn, messages }) => {
      const text = messages.findLast((m) => m.role === "user").content;
      const name = text.split("\n").at(-1);
      turns.push(name);
      if (name.startsWith("hold")) {
        await start(turn);
        const hold = Promise.withResolvers();
        holds.set(name, { release: () => hold.resolve(), start: () => start(turn) });
        await hold.promise;
      }
      return "ok";
    },
  );
  const running = (chatId) =>
    f.engine.listJobs(chatId).filter((job) => job.state === "running").length;
  return { ...f, jobs, holds, turns, running };
}
const bashStatus = (engine) => engine.toolChoicesStatus().find((s) => s.family === "bash");

test("switching stops the old bash's jobs at the save, and what a holding turn started since when the last one ends", async (t) => {
  const { engine, jobs, holds, turns, running } = bashFixture(t);
  const one = engine.createChat(),
    two = engine.createChat();
  const first = engine.send(one.id, "hold one", route.id);
  const second = engine.send(two.id, "hold two", route.id);
  await until(() => holds.size === 2);
  assert.equal(bashStatus(engine).jobs, 2);

  engine.setSetting("tool.bash", "other-bash@1");
  // Process exit and the asynchronous job-status update can be observed on different ticks.
  await until(
    () => jobs.every((job) => !alive(job.pid)) && running(one.id) + running(two.id) === 0,
  );
  assert.equal(running(one.id) + running(two.id), 0);
  // The output of a stopped job can still be read, as after the user's own Stop.
  assert.equal(engine.listJobs(one.id)[0].state, "stopped");

  // Both turns still have the old bash, and start more with it.
  const late = [await holds.get("hold one").start(), await holds.get("hold two").start()];
  holds.get("hold one").release();
  await first;
  await pause(1300);
  assert.ok(
    late.every((job) => alive(job.pid)),
    "another turn still holds the old bash",
  );
  holds.get("hold two").release();
  await second;
  await until(() => late.every((job) => !alive(job.pid)));
  await pause(150);
  await engine.whenIdle();
  assert.deepEqual(turns, ["hold one", "hold two"], "a stopped job wakes nobody");
});

test("switching back before the holding turn ends stops nothing more", async (t) => {
  const { engine, holds, running } = bashFixture(t);
  const chat = engine.createChat();
  const turn = engine.send(chat.id, "hold", route.id);
  await until(() => holds.size === 1);
  engine.setSetting("tool.bash", "other-bash@1");
  await until(() => running(chat.id) === 0);
  const late = await holds.get("hold").start();
  engine.setSetting("tool.bash", "mac-bash@2");
  holds.get("hold").release();
  await turn;
  await pause(1300);
  assert.ok(alive(late.pid));
  assert.equal(running(chat.id), 1);
});

test("saving the choice already in use stops nothing", async (t) => {
  const { engine, holds, jobs, running } = bashFixture(t);
  const chat = engine.createChat();
  const turn = engine.send(chat.id, "hold", route.id);
  await until(() => holds.size === 1);
  engine.setSetting("tool.bash", "mac-bash@2");
  engine.setSetting("tool.bash", null);
  holds.get("hold").release();
  await turn;
  await pause(1300);
  assert.ok(alive(jobs[0].pid));
  assert.equal(running(chat.id), 1);
});

test("a command a turn is still waiting for is not a job: a switch leaves it to finish", async (t) => {
  let result, job;
  const entered = Promise.withResolvers();
  const { engine } = fixture(
    t,
    (dir) => createMacTools({ workspaceRoot: dir, keepRunning: true, plugins: [otherBash] }),
    async ({ tools: turn }) => {
      const call = (id, args) => turn.call({ name: "bash", id, arguments: args });
      job = JSON.parse((await call("a", { action: "start", command: "sleep 30" })).content);
      const plain = call("b", { command: "sleep 1; echo finished" });
      entered.resolve();
      result = await plain;
      return "ok";
    },
  );
  const chat = engine.createChat();
  const turn = engine.send(chat.id, "go", route.id);
  await entered.promise;
  await pause(200);
  engine.setSetting("tool.bash", "other-bash@1");
  await turn;
  assert.match(result.content, /finished\n+\[exit 0\]/);
  await until(() => !alive(job.pid));
});
