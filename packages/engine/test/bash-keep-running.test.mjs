import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createBashTool } from "@jai/bash-plugin/bash";
import { createManagedBashTool } from "@jai/bash-plugin/bash-jobs";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { runRounds } from "../src/rounds.ts";
import { createMacTools } from "../../core/src/mac-tools.ts";
import { TurnTools } from "../src/tools/run.ts";

const mac = { skip: process.platform !== "darwin" && "jobs need macOS" };
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};
function world(t, options = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jai-keep-")));
  const bash = createManagedBashTool({
    workspaceRoot: dir,
    keepRunning: true,
    wakeOnEnd: true,
    foregroundMs: 150,
    ...options,
  });
  const ended = [];
  bash.onJobEnded((end) => ended.push(end.job.id));
  t.after(async () => {
    await bash.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  const call = (args, more = {}) => bash.execute(args, { chatId: "a", ownerChatId: "a", ...more });
  const said = async (args, more) => JSON.parse((await call(args, more)).content);
  return { dir, bash, ended, call, said };
}
const jobOf = (result) => result.content.match(/background job ([0-9a-f-]{36})/)?.[1];

test(
  "a command that ends in time gives its result and leaves no job; one that does not goes on, and says what it printed and its job",
  mac,
  async (t) => {
    // Two marks, so that process start-up on a loaded machine races neither: one far off for the commands that end in time, and a
    // short one for a command that cannot end until this test says so.
    {
      const { bash, call, said, ended } = world(t, { foregroundMs: 30_000 });
      let told = 0;
      bash.onJobs(() => told++);
      const quick = await call({ command: "printf out; printf err >&2; exit 4" });
      assert.deepEqual(quick, { content: "out\n[stderr]\nerr\n[exit 4]", isError: true });
      assert.deepEqual(bash.listJobs("a"), []);
      assert.deepEqual([told, ended], [0, []], "nobody hears of it");
      const waited = call({ command: "sleep 0.5" });
      await delay(50);
      assert.deepEqual(
        (await said({ action: "list" })).jobs,
        [],
        "a command a call waits for is no job",
      );
      assert.equal((await waited).content, "\n[exit 0]");
    }
    const { dir, bash, call, said, ended } = world(t, { foregroundMs: 2_000 });
    // The command's folder is not the test's to assume: the file it waits for is named in full.
    const go = join(dir, "go");
    const slow = await call({
      command: `echo first; while [ ! -e '${go}' ]; do sleep 0.05; done; echo second; exit 3`,
    });
    assert.equal(slow.isError, undefined);
    assert.match(
      slow.content,
      /^first\n\n?\[Still running after 2 seconds\. It goes on as background job/,
    );
    const jobId = jobOf(slow);
    assert.equal(bash.listJobs("a")[0].id, jobId);
    writeFileSync(go, "");
    const done = await said({ action: "wait", jobId });
    assert.deepEqual([done.status, done.exitCode, done.output], ["exited", 3, "first\nsecond\n"]);
    assert.deepEqual(ended, [], "the call that waited was told, so nobody is woken");
  },
);

test(
  "a job nobody waits for wakes the chat when it ends, and a wait gives up after its time",
  mac,
  async (t) => {
    const { call, said, ended } = world(t, { waitMs: 100 });
    const jobId = jobOf(await call({ command: "sleep 0.6" }));
    const before = Date.now();
    assert.equal((await said({ action: "wait", jobId })).status, "running");
    assert.ok(Date.now() - before < 350);
    while (!ended.length) await delay(20);
    assert.deepEqual(ended, [jobId]);
  },
);

test("wait returns as soon as the job ends", mac, async (t) => {
  const { call, said } = world(t);
  const jobId = jobOf(await call({ command: "sleep 0.4; date +%s%N | cut -c1-13" }));
  const { output } = await said({ action: "wait", jobId });
  assert.ok(Date.now() - Number(output) < 1000);
  await assert.rejects(call({ action: "wait", jobId: "nope" }), /Unknown job/);
});

test(
  "the whole output of a command that went on is in a file once it has ended",
  mac,
  async (t) => {
    const { call, said } = world(t);
    const jobId = jobOf(await call({ command: `sleep 0.3; seq 1 150000; echo problem >&2` }));
    const done = await said({ action: "wait", jobId });
    assert.ok(done.truncated);
    const text = readFileSync(done.outputFile, "utf8");
    assert.ok(text.length > 1_000_000 - 100_000, String(text.length));
    assert.ok(text.startsWith("1\n2\n3\n"));
    assert.ok(text.endsWith("149999\n150000\n\n[stderr]\nproblem\n"));
    // One that printed little has no file: a tail holds all of it.
    const small = jobOf(await call({ command: "sleep 0.3; echo little" }));
    assert.equal((await said({ action: "wait", jobId: small })).outputFile, undefined);
  },
);

test(
  "a command that ends around the mark is told once: as ended, or as a job that then ends",
  mac,
  async (t) => {
    const { call, said } = world(t, { foregroundMs: 60 });
    let kept = 0;
    for (let batch = 0; batch < 20; batch++) {
      const results = await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          call({ command: `sleep ${(0.02 + i * 0.006).toFixed(3)}; echo done` }),
        ),
      );
      for (const result of results) {
        const jobId = jobOf(result);
        if (!jobId) {
          assert.equal(result.content, "done\n\n[exit 0]");
          continue;
        }
        kept++;
        const end = await said({ action: "wait", jobId });
        assert.deepEqual([end.status, end.exitCode, end.output], ["exited", 0, "done\n"]);
      }
    }
    assert.ok(kept > 0 && kept < 200, `${kept} of 200 went on`);
  },
);

test(
  "the limit counts jobs, not commands a call waits for, and refuses only a start",
  mac,
  async (t) => {
    const { call } = world(t);
    const started = await Promise.all(
      Array.from({ length: 12 }, () => call({ action: "start", command: "sleep 20" })),
    );
    assert.equal(started.length, 12);
    await assert.rejects(call({ action: "start", command: "sleep 20" }), /Job limit reached/);
    assert.equal((await call({ command: "echo fine" })).content, "fine\n\n[exit 0]");
    assert.ok(
      jobOf(await call({ command: "sleep 20" })),
      "a running command is never killed for going over",
    );
  },
);

test(
  "stopping the turn ends what its plain commands left running, and not a job that was started on purpose",
  mac,
  async (t) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "jai-keep-turn-")));
    const registry = createMacTools({ workspaceRoot: dir, keepRunning: true });
    t.after(async () => {
      await registry.shutdown();
      rmSync(dir, { recursive: true, force: true });
    });
    const original = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...args) => original(fn, ms === 30_000 ? 120 : ms, ...args);
    t.after(() => (globalThis.setTimeout = original));
    const turn = async (stop) => {
      const controller = new AbortController();
      const tools = new TurnTools({
        bindings: registry.snapshot(),
        history: { start: { run() {} }, finish: { run() {} } },
        chatId: "a",
        messageId: "m",
        signal: controller.signal,
      });
      const pids = {};
      await tools
        .withTools({ id: "r", provider: "p", model: "m" }, async (bridge) => {
          for (const [name, args] of Object.entries({
            plain: { command: "echo $$ > plain.pid; exec sleep 20" },
            started: { action: "start", command: "echo $$ > started.pid; exec sleep 20" },
          }))
            await bridge.call({ id: name, name: "bash", arguments: args });
          for (const name of ["plain", "started"]) {
            const file = join(dir, "a", `${name}.pid`);
            while (!existsSync(file) || !readFileSync(file, "utf8").trim()) await delay(10);
            pids[name] = Number(readFileSync(file, "utf8"));
            rmSync(file);
          }
          if (stop) controller.abort();
          return "done";
        })
        .catch((error) => assert.ok(stop, error));
      await delay(300);
      return { plain: alive(pids.plain), started: alive(pids.started), controller, pids };
    };
    const ended = await turn(false);
    assert.deepEqual([ended.plain, ended.started], [true, true], "a turn that ends leaves both");
    // An agent's signal still ends, at its deadline, after the turn is over.
    ended.controller.abort();
    await delay(200);
    assert.equal(alive(ended.pids.plain), true);
    const stopped = await turn(true);
    assert.deepEqual([stopped.plain, stopped.started], [false, true]);
  },
);

test(
  "a command that is cancelled while it is waited for ends at once, and JAI's quitting leaves nothing running",
  mac,
  async (t) => {
    const { dir, bash, call } = world(t, { foregroundMs: 5000 });
    const controller = new AbortController();
    const waiting = call(
      { command: "echo $$ > c.pid; exec sleep 20" },
      { signal: controller.signal },
    );
    const file = join(dir, "a", "c.pid");
    while (!existsSync(file) || !readFileSync(file, "utf8").trim()) await delay(10);
    controller.abort();
    assert.deepEqual(await waiting, { content: "\n[Cancelled]", isError: true });
    assert.equal(alive(Number(readFileSync(file, "utf8"))), false);
    rmSync(file);
    const quitting = call({ command: "echo $$ > c.pid; exec sleep 20" });
    while (!existsSync(file) || !readFileSync(file, "utf8").trim()) await delay(10);
    await bash.shutdown();
    assert.equal((await quitting).isError, true);
    assert.equal(alive(Number(readFileSync(file, "utf8"))), false);
  },
);

test("the tool says what it does: the version, the description and wait", () => {
  const of = (options) => {
    const registry = createMacTools({ workspaceRoot: "/tmp/jai-none", ...options });
    return registry.snapshot().find((b) => b.definition.name === "bash");
  };
  const kept = of({ keepRunning: true, wakeOnEnd: true }),
    plain = of({ wakeOnEnd: true });
  assert.equal(`${kept.id}@${kept.version}`, "mac-managed-bash@2");
  assert.equal(`${plain.id}@${plain.version}`, "mac-managed-bash@1");
  assert.match(kept.definition.description, /goes on as a background job.*JAI wakes this chat/s);
  assert.ok(!plain.definition.inputSchema.properties.action.enum.includes("wait"));
  assert.deepEqual(kept.parse({ action: "wait", jobId: "j1" }), { action: "wait", jobId: "j1" });
  for (const bad of [
    { action: "wait" },
    { action: "wait", jobId: "j", command: "x" },
    { action: "wait", jobId: "a b" },
  ])
    assert.throws(() => kept.parse(bad));
  assert.throws(() => plain.parse({ action: "wait", jobId: "j1" }));
});

test(
  "in a chat, a command that went on is shown as a job of the call, and one that only prints those words is not",
  mac,
  async (t) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "jai-keep-chat-")));
    const original = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...args) => original(fn, ms === 30_000 ? 120 : ms, ...args);
    const commands = [
      "sleep 5",
      "echo 'It goes on as background job 00000000-0000-0000-0000-000000000000: x. Do not run it again.]'",
    ];
    const route = { id: "r", provider: "p", model: "m", contextWindow: 100_000 };
    const registry = createMacTools({ workspaceRoot: dir, keepRunning: true });
    const engine = new FixtureChatEngine({
      dbPath: join(dir, "chats.sqlite"),
      routes: [route],
      retriever: null,
      toolRegistry: registry,
      transport: {
        run: (request) => {
          let at = 0;
          return runRounds(
            {
              size: 100,
              contextWindow: 100_000,
              async send({ onText }) {
                const command = commands[at++];
                if (!command) onText("Done.");
                const calls = command
                  ? [{ id: `c${at}`, name: "bash", arguments: { command } }]
                  : [];
                return { calls, chars: 1 };
              },
              results() {},
            },
            { ...request, retry: { attempts: 0 } },
          );
        },
      },
    });
    t.after(async () => {
      globalThis.setTimeout = original;
      engine.interruptRuns();
      await engine.shutdown();
      if (!engine.closed) engine.close();
      await registry.shutdown();
      rmSync(dir, { recursive: true, force: true });
    });
    const chat = engine.createChat();
    await engine.send(chat.id, "go", "r");
    const [kept, printed] = engine.toolActivity(chat.id);
    assert.equal(kept.jobCommand, "sleep 5");
    assert.equal(engine.listJobs(chat.id)[0].id, kept.jobId);
    assert.equal(printed.jobId, undefined);
  },
);

test(
  "a command that ends in time gives what the plain tool gives, also with signals and when one ends it",
  mac,
  async (t) => {
    const { dir, call } = world(t, { foregroundMs: 5000 });
    const plain = createBashTool({ workspaceRoot: dir });
    for (const command of [
      "kill -TERM $$",
      "kill -9 $$",
      "kill 0",
      "exit 143",
      "/bin/sh -c 'kill -INT $$; echo survived'",
      "trap 'echo got' INT; kill -INT $$; echo after",
      `perl -e 'print $SIG{INT} || "default", $SIG{QUIT} || "default"'`,
      "cat; echo no input",
      "sleep 5 & echo left one behind",
    ])
      assert.deepEqual(
        await call({ command }),
        await plain.execute({ command }, { chatId: "a" }),
        command,
      );
  },
);

test(
  "a stop that cannot signal the command kills it, and nothing is left unhandled",
  mac,
  async (t) => {
    const { dir, call } = world(t);
    const unhandled = [];
    const hear = (error) => unhandled.push(error);
    process.on("unhandledRejection", hear);
    t.after(() => process.off("unhandledRejection", hear));
    const turn = new AbortController();
    const kept = await call(
      { command: "echo $$ > k.pid; exec sleep 20" },
      { signal: new AbortController().signal, turnSignal: turn.signal },
    );
    assert.ok(jobOf(kept));
    const pid = Number(readFileSync(join(dir, "a", "k.pid"), "utf8"));
    const real = process.kill;
    t.mock.method(process, "kill", (id, signal) => {
      if (signal === "SIGTERM") throw Object.assign(new Error("not now"), { code: "EPERM" });
      return real.call(process, id, signal);
    });
    turn.abort();
    await delay(200);
    assert.equal(alive(pid), false);
    assert.deepEqual(unhandled, []);
  },
);

test("a command that went on ends when JAI dies", mac, async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jai-keep-dies-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const jai = spawn(
    process.execPath,
    [
      "--no-warnings",
      "--input-type=module",
      "-e",
      `import { createManagedBashTool } from ${JSON.stringify(import.meta.resolve("@jai/bash-plugin/bash-jobs"))};
const bash = createManagedBashTool({ workspaceRoot: ${JSON.stringify(dir)}, keepRunning: true, foregroundMs: 100 });
await bash.execute({ command: "echo $$ > d.pid; trap '' TERM; sleep 20 & wait" }, { chatId: "a", ownerChatId: "a" });
console.log("kept");
setInterval(() => {}, 1000);`,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  await new Promise((resolve) => jai.stdout.once("data", resolve));
  const pid = Number(readFileSync(join(dir, "a", "d.pid"), "utf8"));
  assert.equal(alive(pid), true);
  jai.kill("SIGKILL");
  for (let i = 0; i < 100 && alive(pid); i++) await delay(20);
  assert.equal(alive(pid), false);
});

test(
  "a command goes on, and its call says so, also when nothing can be started to watch over it",
  mac,
  async (t) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "jai-keep-full-")));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    // In a process of its own, which then has no file descriptor left.
    const run = spawn(
      "/bin/sh",
      [
        "-c",
        'ulimit -n 64; exec "$@"',
        "sh",
        process.execPath,
        "--no-warnings",
        "--input-type=module",
        "-e",
        `import { closeSync, existsSync, openSync } from "node:fs";
import { createManagedBashTool } from ${JSON.stringify(import.meta.resolve("@jai/bash-plugin/bash-jobs"))};
const bash = createManagedBashTool({ workspaceRoot: ${JSON.stringify(dir)}, keepRunning: true, foregroundMs: 2000 });
const call = bash.execute({ command: "echo > started; sleep 20" }, { chatId: "a", ownerChatId: "a" });
const held = [];
while (!existsSync("${dir}/a/started")) await new Promise((r) => setTimeout(r, 10));
try { for (;;) held.push(openSync("/dev/null")); } catch {}
const said = await call.then((r) => r.content, (e) => "threw " + e.message);
for (const fd of held) closeSync(fd);
console.log(said.trim());
await bash.shutdown();
process.exit(0);`,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    let out = "";
    for await (const chunk of run.stdout) out += chunk;
    assert.match(out, /^\[Still running after 2 seconds\. It goes on as background job/);
  },
);
