import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { createMacTools } from "../../core/src/mac-tools.ts";
import { createManagedBashTool } from "@jai/bash-plugin/bash-jobs";

const route = { id: "one", provider: "test", account: "a", model: "model" };
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(fn, timeout = 5000) {
  const end = Date.now() + timeout;
  let result;
  do {
    result = await fn();
    if (result) return result;
    await delay(50);
  } while (Date.now() < end);
  throw Error("Timed out waiting for job");
}
// A process group is alive while signalling it finds a member. ESRCH means it is empty; macOS reports EPERM
// when its members have all exited but are not yet reaped.
function groupAlive(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH" || error.code === "EPERM") return false;
    throw error;
  }
}

// These are real calls through the same registry and turn bridge used by a chat.
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "jai-jobs-"));
  const registry = createMacTools({ workspaceRoot: join(dir, "workspaces") });
  let next, response;
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "chats.sqlite"),
    routes: [route],
    toolRegistry: registry,
    transport: {
      async run({ tools }) {
        response = Array.isArray(next)
          ? await Promise.all(
              next.map((args, i) =>
                tools.call({ id: `fixture-${i}`, name: "bash", arguments: args }),
              ),
            )
          : await tools.call({ id: "fixture", name: "bash", arguments: next });
        return "done";
      },
    },
  });
  t.after(async () => {
    await engine.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    engine,
    registry,
    dir,
    async call(chatId, args) {
      next = args;
      await engine.send(chatId, "run fixture");
      return response;
    },
  };
}
function json(response) {
  assert.equal(response.isError, false, response.content);
  return JSON.parse(response.content);
}

function canConnect(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

test(
  "managed jobs persist between turns, isolate chats and follow UTF-8 output",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const f = fixture(t),
      a = f.engine.createChat(),
      b = f.engine.createChat();
    const start = json(
      await f.call(a.id, {
        action: "start",
        command:
          "printf 'out-😀\\n'; printf 'err-é\\n' >&2; while [ ! -f follow-marker ]; do sleep 0.05; done; printf 'later-follow\\n'; sleep 10",
      }),
    );
    assert.ok(start.jobId);
    const listed = json(await f.call(a.id, { action: "list" }));
    assert.ok(listed.jobs.some((job) => job.jobId === start.jobId));
    assert.ok(
      !json(await f.call(b.id, { action: "list" })).jobs.some((job) => job.jobId === start.jobId),
    );
    assert.equal((await f.call(b.id, { action: "tail", jobId: start.jobId })).isError, true);
    assert.equal((await f.call(b.id, { action: "kill", jobId: start.jobId })).isError, true);
    const tail = await until(async () => {
      const value = json(await f.call(a.id, { action: "tail", jobId: start.jobId }));
      return value.output.includes("out-😀") && value.output.includes("err-é") && value;
    });
    assert.equal(typeof tail.nextCursor, "number");
    assert.equal(typeof tail.truncated, "boolean");
    const release = await f.call(a.id, { command: "touch follow-marker" });
    assert.equal(release.isError, false);
    const follow = await until(async () => {
      const page = json(
        await f.call(a.id, { action: "tail", jobId: start.jobId, cursor: tail.nextCursor }),
      );
      return page.output.includes("later-follow") && page;
    });
    assert.ok(follow.nextCursor > tail.nextCursor);
    json(await f.call(a.id, { action: "stop", jobId: start.jobId }));
    await until(
      async () =>
        json(await f.call(a.id, { action: "status", jobId: start.jobId })).status !== "running",
    );
  },
);

const serverRuby = `require "socket"; STDOUT.sync=true; s=TCPServer.new("127.0.0.1",0); puts "server:#{Process.pid}:#{s.addr[1]}"; loop { c=s.accept; c.gets; body="jai-server-marker"; c.write("HTTP/1.0 200 OK\\r\\nContent-Length: #{body.length}\\r\\n\\r\\n#{body}"); c.close }`;
const serverCommand = `/usr/bin/ruby --disable-gems -e '${serverRuby}'`;
async function startServer(f, chatId) {
  const job = json(await f.call(chatId, { action: "start", command: serverCommand }));
  const match = await until(async () =>
    json(await f.call(chatId, { action: "tail", jobId: job.jobId })).output.match(
      /server:(\d+):(\d+)/,
    ),
  );
  const pid = Number(match[1]),
    port = Number(match[2]),
    url = `http://127.0.0.1:${port}`;
  await until(async () => {
    try {
      return (
        (await (await fetch(url, { signal: AbortSignal.timeout(500) })).text()) ===
        "jai-server-marker"
      );
    } catch {
      return false;
    }
  });
  return { ...job, pid, port, url };
}

test(
  "ordinary managed server binds its own port and closes on stop and kill",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const f = fixture(t),
      chat = f.engine.createChat();
    for (const action of ["stop", "kill"]) {
      const job = await startServer(f, chat.id);
      assert.equal(
        json(await f.call(chat.id, { action, jobId: job.jobId })).status,
        action === "stop" ? "stopped" : "killed",
      );
      await until(async () => !(await canConnect(job.port)));
    }
  },
);

test(
  "managed commands inherit PATH and HOME, access outside files and connect locally",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const f = fixture(t),
      chat = f.engine.createChat();
    const server = await startServer(f, chat.id);
    const outside = join(f.dir, "outside-managed.txt");
    const command = `printf 'outside-managed' > '${outside}'; cat '${outside}'; printf '\\nPATH=%s\\nHOME=%s\\n' "$PATH" "$HOME"; /usr/bin/curl -fsS '${server.url}'`;
    const job = json(await f.call(chat.id, { action: "start", command }));
    await until(
      async () =>
        json(await f.call(chat.id, { action: "status", jobId: job.jobId })).status !== "running",
    );
    const output = json(await f.call(chat.id, { action: "tail", jobId: job.jobId })).output;
    assert.ok(output.includes(`PATH=${process.env.PATH}`));
    assert.ok(output.includes(`HOME=${process.env.HOME}`));
    assert.match(output, /outside-managed/);
    assert.match(output, /jai-server-marker/);
  },
);

test(
  "normal shutdown closes an ordinary server",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const f = fixture(t),
      chat = f.engine.createChat();
    const server = await startServer(f, chat.id);
    await f.registry.shutdown();
    await until(async () => !(await canConnect(server.port)));
  },
);

test("engine shutdown stops a running job", { skip: process.platform !== "darwin" }, async (t) => {
  const f = fixture(t),
    chat = f.engine.createChat();
  const job = json(
    await f.call(chat.id, {
      action: "start",
      command: "trap '' TERM; printf 'child-pid:%s\\n' $$; while :; do sleep 1; done",
    }),
  );
  const childPid = await until(async () => {
    const match = json(await f.call(chat.id, { action: "tail", jobId: job.jobId })).output.match(
      /child-pid:(\d+)/,
    );
    return match && Number(match[1]);
  });
  process.kill(childPid, 0);
  await f.registry.shutdown();
  for (const pid of [childPid, -job.pid]) {
    await until(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch (error) {
        if (error.code === "ESRCH") return true;
        if (error.code === "EPERM") return false;
        throw error;
      }
    });
  }
});

test(
  "owner death kills its ordinary server and releases the listener",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "jai-owner-"));
    let job, childPid;
    const script = `
    import { FixtureChatEngine } from ${JSON.stringify(new URL("./fixtures/engine.mjs", import.meta.url).href)};
    import { createMacTools } from ${JSON.stringify(new URL("../../core/src/mac-tools.ts", import.meta.url).href)};
    const root = process.argv[1]; let args, response;
    const registry = createMacTools({workspaceRoot: root + '/work'});
    const engine = new FixtureChatEngine({dbPath: root + '/db', routes: [{id:'one',provider:'test',account:'a',model:'model'}], toolRegistry: registry,
      transport: {async run({tools}) { response = await tools.call({id:'one',name:'bash',arguments:args}); return 'done'; }} });
    const chat = engine.createChat();
    args = {action:'start',command:${JSON.stringify(serverCommand)}}; await engine.send(chat.id, 'start');
    const job = JSON.parse(response.content);
    let output = '';
    for (let i=0; i<100 && !output.includes('server:'); i++) { args = {action:'tail',jobId:job.jobId}; await engine.send(chat.id, 'tail'); output = JSON.parse(response.content).output; if (!output.includes('server:')) await new Promise(r => setTimeout(r,50)); }
    console.log(JSON.stringify({job,output})); setInterval(() => {}, 1000);
  `;
    const controller = spawn(process.execPath, ["--input-type=module", "-e", script, dir], {
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    t.after(() => {
      if (controller.exitCode === null && controller.signalCode === null)
        controller.kill("SIGKILL");
      if (job?.pid) {
        try {
          process.kill(-job.pid, "SIGKILL");
        } catch {}
      }
      rmSync(dir, { recursive: true, force: true });
    });
    let output = "";
    controller.stdout.on("data", (chunk) => {
      output += chunk;
    });
    await until(() => output.includes("\n"), 10000);
    const info = JSON.parse(output.trim());
    job = info.job;
    const match = info.output.match(/server:(\d+):(\d+)/);
    assert.ok(match);
    childPid = Number(match[1]);
    const port = Number(match[2]);
    assert.equal(await (await fetch(`http://127.0.0.1:${port}`)).text(), "jai-server-marker");
    process.kill(childPid, 0);
    controller.kill("SIGKILL");
    await once(controller, "exit");
    await until(async () => !(await canConnect(port)));
    await until(() => {
      try {
        process.kill(childPid, 0);
        return false;
      } catch (error) {
        return error.code === "ESRCH";
      }
    });
  },
);

test(
  "large escaped output and long command lists remain valid JSON in history",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const f = fixture(t),
      chat = f.engine.createChat();
    const script =
      'for (let i = 0; i < 18000; i++) { process.stdout.write("\\x01😀"); process.stderr.write("\\x02é") } setTimeout(() => console.log("later-marker"), 1000)';
    const command = `${JSON.stringify(process.execPath)} -e '${script}' # ${"x".repeat(7000)}`;
    const job = json(await f.call(chat.id, { action: "start", command }));
    const list = json(await f.call(chat.id, { action: "list" }));
    assert.ok(list.jobs.some((item) => item.jobId === job.jobId));
    await until(
      async () =>
        json(await f.call(chat.id, { action: "status", jobId: job.jobId })).status !== "running",
    );
    let cursor = 0,
      output = "",
      truncated = false;
    for (let i = 0; i < 50; i++) {
      const page = json(await f.call(chat.id, { action: "tail", jobId: job.jobId, cursor }));
      output += page.output;
      truncated ||= page.truncated;
      if (page.nextCursor === cursor || page.output.includes("later-marker")) break;
      assert.ok(page.nextCursor > cursor);
      cursor = page.nextCursor;
    }
    assert.equal(truncated, true);
    assert.ok(output.includes("later-marker"));
    assert.ok(/😀|é/.test(output));
    for (const item of f.engine.listToolCalls(chat.id))
      assert.doesNotThrow(() => JSON.parse(item.result));
  },
);

test(
  "stop delivers TERM and kill forcibly terminates an ignoring job",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const f = fixture(t),
      chat = f.engine.createChat();
    const graceful = json(
      await f.call(chat.id, {
        action: "start",
        // Let the shell deliver its trap even if the runner delays signal handling in an external command.
        command: "trap 'printf term-ack; exit 0' TERM; printf ready; while :; do sleep 0.05; done",
      }),
    );
    await until(async () =>
      json(await f.call(chat.id, { action: "tail", jobId: graceful.jobId })).output.includes(
        "ready",
      ),
    );
    assert.equal(
      json(await f.call(chat.id, { action: "stop", jobId: graceful.jobId })).status,
      "stopped",
    );
    assert.match(
      json(await f.call(chat.id, { action: "tail", jobId: graceful.jobId })).output,
      /term-ack/,
    );
    const forced = json(
      await f.call(chat.id, {
        action: "start",
        command: "trap '' TERM; printf ready; while :; do sleep 1; done",
      }),
    );
    await until(async () =>
      json(await f.call(chat.id, { action: "tail", jobId: forced.jobId })).output.includes("ready"),
    );
    assert.equal(
      json(await f.call(chat.id, { action: "kill", jobId: forced.jobId })).status,
      "killed",
    );
    assert.throws(
      () => process.kill(-forced.pid, 0),
      (error) => error.code === "ESRCH",
    );
  },
);

test(
  "concurrent stops join the same TERM grace period",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const f = fixture(t),
      chat = f.engine.createChat();
    const job = json(
      await f.call(chat.id, {
        action: "start",
        command:
          // The two stop calls are dispatched together. A brief trap keeps them overlapping without consuming half of the real grace period on a loaded runner.
          "trap 'sleep 0.1; printf term-ack; exit 0' TERM; printf ready; while :; do sleep 0.05; done",
      }),
    );
    await until(async () =>
      json(await f.call(chat.id, { action: "tail", jobId: job.jobId })).output.includes("ready"),
    );
    const stops = await f.call(chat.id, [
      { action: "stop", jobId: job.jobId },
      { action: "stop", jobId: job.jobId },
    ]);
    for (const response of stops) {
      const result = json(response);
      assert.equal(result.status, "stopped");
      assert.notEqual(result.signal, "SIGKILL");
    }
    assert.match(
      json(await f.call(chat.id, { action: "tail", jobId: job.jobId })).output,
      /term-ack/,
    );
  },
);

test(
  "deleting a chat stops its managed jobs and clears their records",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const f = fixture(t),
      a = f.engine.createChat(),
      b = f.engine.createChat();
    const job = json(await f.call(a.id, { action: "start", command: "sleep 60" }));
    const survivor = json(await f.call(b.id, { action: "start", command: "sleep 60" }));
    await f.engine.deleteChat(a.id);
    const bash = f.registry.snapshot().find((binding) => binding.definition.name === "bash");
    const removed = await bash.execute({ action: "list" }, { chatId: a.id });
    assert.deepEqual(JSON.parse(removed.content).jobs, []);
    assert.throws(() => process.kill(job.pid, 0), { code: "ESRCH" });
    assert.equal(
      json(await f.call(b.id, { action: "status", jobId: survivor.jobId })).status,
      "running",
    );
  },
);

test(
  "a stop that arrives while a job is starting is not lost",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "jai-start-stop-"));
    const bash = createManagedBashTool({ workspaceRoot: dir });
    t.after(async () => {
      await bash.shutdown();
      rmSync(dir, { recursive: true, force: true });
    });
    const call = async (args, chatId) => JSON.parse((await bash.execute(args, { chatId })).content);
    const markers = [];
    // Stop each job 0 to 7 ms after it spawns, around the moment its command forks; each stop must prevent the marker.
    for (let i = 0; i < 100; i++) {
      const chatId = `start-stop-${i}`,
        marker = join(dir, `marker-${i}`),
        wait = (i % 50) * 0.15;
      markers.push(marker);
      const job = await call({ action: "start", command: `sleep 0.4; touch ${marker}` }, chatId);
      const end = performance.now() + wait;
      while (performance.now() < end) {
        /* spin: a timer would wait a whole millisecond or more */
      }
      await call({ action: "stop", jobId: job.jobId }, chatId);
      assert.equal(existsSync(marker), false, `the stop ${wait} ms after spawn was lost`);
    }
    await delay(600);
    assert.deepEqual(
      markers.filter((marker) => existsSync(marker)),
      [],
    );
  },
);

// Runs `command` as a job and kills (or stops) it a few milliseconds after it spawns, `count` times, with
// `inFlight` jobs started at a time so that enough kills land in the window within a second or two. Each one
// comes `from` to `to` ms after its job spawns, while the command is forking. A kill that signals the whole
// group once misses a child that is half forked at that moment, and a kill that resolves when the first signal
// has landed can resolve while the group is still dying. Returns the process groups that were not empty when
// the kill or stop resolved.
async function killWhileForking(command, { count, inFlight, from, to, action = "kill" }) {
  const dir = mkdtempSync(join(tmpdir(), "jai-start-kill-"));
  const bash = createManagedBashTool({ workspaceRoot: dir });
  const call = async (args, chatId) => JSON.parse((await bash.execute(args, { chatId })).content);
  const leaked = [];
  try {
    for (let i = 0; i < count / inFlight && !leaked.length; i++) {
      const batch = [];
      for (let k = 0; k < inFlight; k++) {
        const chatId = `start-kill-${i}-${k}`,
          job = await call({ action: "start", command }, chatId);
        batch.push({
          chatId,
          job,
          due: performance.now() + from + (((i * inFlight + k) % 40) * (to - from)) / 40,
        });
      }
      batch.sort((a, b) => a.due - b.due);
      const results = [];
      for (const { chatId, job, due } of batch) {
        while (performance.now() < due) {
          /* spin: a timer would wait a whole millisecond or more */
        }
        results.push(bash.execute({ action, jobId: job.jobId }, { chatId }));
      }
      for (const result of await Promise.all(results))
        assert.equal(JSON.parse(result.content).status, action === "kill" ? "killed" : "stopped");
      for (const { job } of batch) if (groupAlive(job.pid)) leaked.push(job.pid);
    }
  } finally {
    for (const pid of leaked)
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    await bash.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
  return leaked;
}

test(
  "a kill that arrives while a job is starting leaves nothing running",
  { skip: process.platform !== "darwin" },
  async () => {
    // A pipeline: the guardian forks the shell and the shell forks each stage, so a kill can miss either child.
    assert.deepEqual(
      await killWhileForking("sleep 30 | sleep 30 | sleep 30", {
        count: 500,
        inFlight: 4,
        from: 3,
        to: 9,
      }),
      [],
      "a kill left part of its command running",
    );
  },
);

test(
  "a kill resolves only once the subshells its command was forking are gone",
  { skip: process.platform !== "darwin" },
  async () => {
    // The output is redirected, so no pipe outlives the first kill and nothing else delays the job's end.
    const command =
      "exec >/dev/null 2>&1; i=0; while [ $i -lt 30 ]; do (sleep 30; true) & i=$((i+1)); done; wait";
    assert.deepEqual(
      await killWhileForking(command, { count: 60, inFlight: 2, from: 3, to: 25 }),
      [],
      "a kill resolved while a subshell was still running",
    );
  },
);

test(
  "a stop that arrives while a command forks subshells leaves nothing running",
  { skip: process.platform !== "darwin" },
  async () => {
    // The guardian's own group kill at the end of a stop can miss a subshell that is half forked, so a stop is swept too.
    const command = "i=0; while [ $i -lt 30 ]; do (sleep 30; true) & i=$((i+1)); done; wait";
    assert.deepEqual(
      await killWhileForking(command, {
        count: 200,
        inFlight: 4,
        from: 10,
        to: 30,
        action: "stop",
      }),
      [],
      "a stop left a subshell running",
    );
  },
);

test(
  "a kill that lands after the command has ended reports how it ended",
  { skip: process.platform !== "darwin" },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "jai-late-kill-"));
    const bash = createManagedBashTool({ workspaceRoot: dir });
    try {
      const call = async (args) =>
        JSON.parse((await bash.execute(args, { chatId: "late" })).content);
      const job = await call({ action: "start", command: "exit 7" });
      // Block the event loop until the group is empty: the command has ended and the guardian has died, but Node has not handled its exit yet.
      const end = performance.now() + 10000;
      while (groupAlive(job.pid)) assert.ok(performance.now() < end, "the job did not end");
      const killed = await call({ action: "kill", jobId: job.jobId });
      assert.deepEqual(
        { status: killed.status, exitCode: killed.exitCode, signal: killed.signal },
        { status: "exited", exitCode: 7, signal: undefined },
      );
    } finally {
      await bash.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  "a kill that follows a stop before the exit is handled leaves the job stopped",
  { skip: process.platform !== "darwin" },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "jai-stop-kill-"));
    const bash = createManagedBashTool({ workspaceRoot: dir });
    try {
      const call = async (args) =>
        JSON.parse((await bash.execute(args, { chatId: "stopkill" })).content);
      const job = await call({ action: "start", command: "sleep 5" });
      await delay(100);
      // The stop's TERM ends the command; block the event loop until the group is empty, then kill before Node handles the exit.
      const stopping = call({ action: "stop", jobId: job.jobId });
      const end = performance.now() + 10000;
      while (groupAlive(job.pid)) assert.ok(performance.now() < end, "the job did not end");
      const killing = call({ action: "kill", jobId: job.jobId });
      for (const result of [await stopping, await killing])
        assert.deepEqual(
          { status: result.status, exitCode: result.exitCode },
          { status: "stopped", exitCode: 143 },
        );
    } finally {
      await bash.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
