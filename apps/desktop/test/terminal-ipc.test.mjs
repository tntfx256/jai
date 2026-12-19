import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createTerminalPermissions,
  createTerminals,
  registerTerminalIpc,
  shellEnv,
  terminalLimits,
} from "../src/terminal-ipc.ts";
import { ensureSpawnHelper } from "../src/terminal-pty.ts";

/** A pty that records what is done to it. */
function fakePty(pid) {
  const pty = {
    pid,
    written: [],
    resized: [],
    kills: [],
    paused: 0,
    resumed: 0,
    emitData: (text) => pty._data.forEach((fn) => fn(text)),
    emitExit: (event) => pty._exit.forEach((fn) => fn(event)),
    _data: [],
    _exit: [],
    onData(fn) {
      pty._data.push(fn);
    },
    onExit(fn) {
      pty._exit.push(fn);
    },
    write: (data) => pty.written.push(data),
    resize: (c, r) => pty.resized.push([c, r]),
    pause: () => pty.paused++,
    resume: () => pty.resumed++,
    kill: (signal) => pty.kills.push(signal),
  };
  return pty;
}

function setup(extra = {}) {
  const spawned = [];
  const sent = [];
  const killed = [];
  let pid = 1000;
  const folders = { chat: "/work/project" };
  const terminals = createTerminals({
    approve: async () => true,
    resolveFolder: (chatId) => {
      if (chatId === "boom") throw new Error("unknown chat");
      return folders[chatId] ?? null;
    },
    loadPty: async () => (file, args, options) => {
      const pty = fakePty(++pid);
      spawned.push({ file, args, options, pty });
      return pty;
    },
    send: (channel, payload) => sent.push({ channel, ...payload }),
    home: () => "/Users/nick",
    shell: () => "/bin/zsh",
    env: () => ({
      PATH: "/usr/bin",
      HOME: "/Users/nick",
      ELECTRON_RUN_AS_NODE: "1",
      JAI_DEBUG: "1",
      NODE_OPTIONS: "--x",
      LANG: "C",
    }),
    isFolder: async (path) => path !== "/gone",
    ttyPids: async () => [],
    kill: (target, signal) => killed.push([target, signal]),
    graceMs: 5,
    batchMs: 5,
    ...extra,
  });
  return { terminals, spawned, sent, killed, folders };
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("a shell opens in the chat's folder, else in the home folder, and says which", async () => {
  const { terminals, spawned, folders } = setup();
  const a = await terminals.open("chat", { cols: 100, rows: 30 });
  assert.deepEqual(
    [a.ok, a.folder, a.fellBack, a.shell],
    [true, "/work/project", false, "/bin/zsh"],
  );
  assert.deepEqual(spawned[0].args, ["-l"]);
  assert.deepEqual(
    [spawned[0].options.cwd, spawned[0].options.cols, spawned[0].options.rows],
    ["/work/project", 100, 30],
  );
  const none = await terminals.open("other", {});
  assert.deepEqual([none.folder, none.fellBack], ["/Users/nick", false]);
  assert.deepEqual([spawned[1].options.cols, spawned[1].options.rows], [80, 24]);
  folders.gone = "/gone";
  const gone = await terminals.open("gone", {});
  assert.deepEqual([gone.folder, gone.fellBack], ["/Users/nick", true]);
  const unknown = await terminals.open("boom", {});
  assert.deepEqual([unknown.folder, unknown.fellBack], ["/Users/nick", false]);
});

test("the shell's environment: the app's own variables out, the terminal's in", async () => {
  const { terminals, spawned } = setup();
  await terminals.open("chat", {});
  const env = spawned[0].options.env;
  assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(env.JAI_DEBUG, undefined);
  assert.equal(env.NODE_OPTIONS, undefined);
  assert.deepEqual(
    [env.PATH, env.HOME, env.TERM, env.COLORTERM, env.TERM_PROGRAM, env.LANG],
    ["/usr/bin", "/Users/nick", "xterm-256color", "truecolor", "JAI", "en_US.UTF-8"],
  );
  assert.equal(shellEnv({ LANG: "tr_TR.UTF-8" }).LANG, "tr_TR.UTF-8");
});

test("the pty is loaded when the first shell opens, and a load that fails is an answer, not a throw", async () => {
  let loads = 0;
  const { terminals } = setup({
    loadPty: async () => {
      loads++;
      throw new Error("the helper is not executable");
    },
  });
  assert.equal(loads, 0);
  const answer = await terminals.open("chat", {});
  assert.equal(answer.ok, false);
  assert.equal(answer.code, "failed");
  assert.match(answer.message, /could not be started: the helper is not executable/);
  assert.equal(terminals.count(), 0);
});

test("eight shells in a chat and twenty-four in all; an ended shell does not count", async () => {
  const { terminals, spawned } = setup();
  for (let i = 0; i < terminalLimits.perChat; i++)
    assert.equal((await terminals.open("chat", {})).ok, true);
  const ninth = await terminals.open("chat", {});
  assert.deepEqual([ninth.ok, ninth.code], [false, "too-many"]);
  assert.match(ninth.message, /8 shells is the most in a chat/);
  spawned[0].pty.emitExit({ exitCode: 0 });
  assert.equal((await terminals.open("chat", {})).ok, true);
  for (const chat of ["c2", "c3"]) for (let i = 0; i < 8; i++) await terminals.open(chat, {});
  const over = await terminals.open("c4", {});
  assert.deepEqual([over.ok, over.code], [false, "too-many"]);
  assert.match(over.message, /24 shells is the most\./);
});

test("output is batched, and a shell that ends sends its code, or the signal's name", async () => {
  const { terminals, spawned, sent } = setup();
  const { id } = await terminals.open("chat", {});
  const { pty } = spawned[0];
  pty.emitData("a");
  pty.emitData("b");
  pty.emitData("c");
  await wait(30);
  assert.deepEqual(
    sent.filter((e) => e.channel === "jai:term-data"),
    [{ channel: "jai:term-data", id, data: "abc" }],
  );
  pty.emitData("last");
  pty.emitExit({ exitCode: 1 });
  assert.deepEqual(sent.slice(-2), [
    { channel: "jai:term-data", id, data: "last" },
    { channel: "jai:term-exit", id, code: 1, signal: null },
  ]);
  const other = await terminals.open("chat", {});
  spawned[1].pty.emitExit({ exitCode: 0, signal: 9 });
  assert.deepEqual(sent.at(-1), {
    channel: "jai:term-exit",
    id: other.id,
    code: null,
    signal: "SIGKILL",
  });
});

test("flow control: past the high mark the pty is paused, and the page's acks let it run again", async () => {
  const { terminals, spawned } = setup();
  const { id } = await terminals.open("chat", {});
  const { pty } = spawned[0];
  const chunk = "x".repeat(terminalLimits.batchBytes);
  for (let i = 0; i < 17; i++) pty.emitData(chunk);
  assert.equal(pty.paused, 1, "paused once, past 1 MB sent and not written");
  terminals.ack(id, 600 * 1024);
  assert.equal(pty.resumed, 0, "still over the low mark");
  terminals.ack(id, 600 * 1024);
  assert.equal(pty.resumed, 1);
  terminals.ack(id, -5);
  terminals.ack("nobody", 10);
});

test("writes and resizes: only to a live shell, only strings under the cap, sizes clamped", async () => {
  const { terminals, spawned } = setup();
  const { id } = await terminals.open("chat", {});
  const { pty } = spawned[0];
  terminals.write(id, "ls\r");
  terminals.write(id, "x".repeat(terminalLimits.write + 1));
  terminals.write(id, 42);
  terminals.write("nobody", "ls");
  assert.deepEqual(pty.written, ["ls\r"]);
  terminals.resize(id, 120, 40);
  terminals.resize(id, 100000, -3);
  terminals.resize(id, "wide", NaN);
  assert.deepEqual(pty.resized, [
    [120, 40],
    [1000, 1],
    [1000, 1],
  ]);
  pty.emitExit({ exitCode: 0 });
  terminals.write(id, "late");
  assert.deepEqual(pty.written, ["ls\r"]);
});

test("closing a shell hangs it up once; one that ignores it is killed with what is on its tty after the grace period", async () => {
  const left = [2001, 2002];
  // The tty is only there while the shell is: ttyPids answers for a shell that has not ended.
  const { terminals, spawned, killed } = setup({ ttyPids: async () => left });
  const { id } = await terminals.open("chat", {});
  const { pty } = spawned[0];
  await Promise.all([terminals.close(id), terminals.close(id)]);
  assert.deepEqual(pty.kills, ["SIGHUP"], "one hang-up, never a second kill of the pty");
  assert.deepEqual(
    killed.sort(),
    [
      [1001, "SIGKILL"],
      [2001, "SIGKILL"],
      [2002, "SIGKILL"],
    ].sort(),
  );
  await terminals.close(id);
  assert.deepEqual(pty.kills, ["SIGHUP"]);
});

test("a shell that hung up in time is not killed again", async () => {
  const { terminals, spawned, killed } = setup();
  const { id } = await terminals.open("chat", {});
  const { pty } = spawned[0];
  pty.kill = (signal) => {
    pty.kills.push(signal);
    setTimeout(() => pty.emitExit({ exitCode: 1 }), 1);
  };
  await terminals.close(id);
  assert.deepEqual(killed, []);
});

test("closing the chats that were deleted, and everything on a reload", async () => {
  const { terminals, spawned } = setup();
  await terminals.open("chat", {});
  await terminals.open("chat", {});
  await terminals.open("other", {});
  await terminals.closeChats(["chat"]);
  assert.deepEqual(
    spawned.map((s) => s.pty.kills.length),
    [1, 1, 0],
  );
  await terminals.closeAll();
  assert.deepEqual(
    spawned.map((s) => s.pty.kills.length),
    [1, 1, 1],
  );
  assert.equal(terminals.count(), 0);
});

test("restart: the same tab, a new shell in the folder it opened in, or in the home folder when that is gone", async () => {
  const { terminals, spawned, sent } = setup({
    isFolder: async (p) => p !== "/work/project" || !globalThis.__gone,
  });
  const { id } = await terminals.open("chat", {});
  assert.deepEqual(
    await terminals.restart(id),
    { ok: true, folder: "/work/project", fellBack: false },
    "a live shell is left as it is",
  );
  assert.equal(spawned.length, 1);
  spawned[0].pty.emitExit({ exitCode: 0 });
  const again = await terminals.restart(id);
  assert.deepEqual([again.ok, again.folder], [true, "/work/project"]);
  assert.equal(spawned.length, 2);
  spawned[1].pty.emitData("hello");
  await wait(20);
  assert.equal(sent.at(-1).id, id, "output of the new shell comes under the same id");
  spawned[1].pty.emitExit({ exitCode: 0 });
  globalThis.__gone = true;
  const home = await terminals.restart(id);
  globalThis.__gone = false;
  assert.deepEqual([home.ok, home.folder, home.fellBack], [true, "/Users/nick", true]);
  assert.deepEqual((await terminals.restart("nobody")).code, "gone");
});

test("every call checks its sender, and a stranger is refused", async () => {
  const { terminals } = setup();
  const handlers = new Map();
  registerTerminalIpc(
    { handle: (channel, fn) => handlers.set(channel, fn) },
    terminals,
    (event) => event.sender === "main",
  );
  assert.deepEqual([...handlers.keys()].sort(), [
    "jai:term-ack",
    "jai:term-close",
    "jai:term-open",
    "jai:term-resize",
    "jai:term-restart",
    "jai:term-write",
  ]);
  const opened = await handlers.get("jai:term-open")({ sender: "main" }, "chat", {});
  assert.equal(opened.ok, true);
  for (const [channel, fn] of handlers)
    assert.throws(() => fn({ sender: "stranger" }, "chat", {}), /Not allowed/, channel);
  assert.equal(terminals.count(), 1);
});

test("node-pty's spawn-helper is made executable, and a read-only install says so", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "jai-pty-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const folder = join(dir, "prebuilds", `${process.platform}-${process.arch}`);
  await mkdir(folder, { recursive: true });
  const helper = join(folder, "spawn-helper");
  await writeFile(helper, "x");
  await chmod(helper, 0o644);
  await ensureSpawnHelper(dir, "darwin", process.arch);
  assert.ok(((await stat(helper)).mode & 0o111) !== 0);
  await assert.rejects(
    ensureSpawnHelper(join(dir, "missing"), "darwin", process.arch),
    /not executable and could not be made so/,
  );
  await ensureSpawnHelper(join(dir, "missing"), "linux");
});

test("the caps hold for calls made together, for a restart, and for a shell closed while it starts", async () => {
  const { terminals, spawned, killed } = setup();
  const together = await Promise.all(Array.from({ length: 12 }, () => terminals.open("c1", {})));
  assert.equal(together.filter((a) => a.ok).length, terminalLimits.perChat);
  assert.ok(together.filter((a) => !a.ok).every((a) => a.code === "too-many"));
  assert.equal(terminals.count("c1"), terminalLimits.perChat);
  // Ended shells do not count, so a restart has to be counted when it brings one back.
  const ids = together.filter((a) => a.ok).map((a) => a.id);
  spawned[0].pty.emitExit({ exitCode: 0 });
  const extra = await terminals.open("c1", {});
  assert.equal(extra.ok, true);
  const refused = await terminals.restart(ids[0]);
  assert.deepEqual([refused.ok, refused.code], [false, "too-many"]);
  assert.equal(terminals.count("c1"), terminalLimits.perChat);
  // Two restarts together start one shell.
  await terminals.close(extra.id);
  const before = spawned.length;
  const [one, two] = await Promise.all([terminals.restart(ids[0]), terminals.restart(ids[0])]);
  assert.deepEqual([one.ok, two.ok, spawned.length - before], [true, true, 1]);
  // A close while a restart is starting leaves no shell behind.
  spawned.at(-1).pty.emitExit({ exitCode: 0 });
  const starting = terminals.restart(ids[0]);
  const closing = terminals.close(ids[0]);
  const spawnedBefore = spawned.length;
  await Promise.all([starting, closing]);
  await wait(20);
  assert.equal(
    spawned.length,
    spawnedBefore,
    "a tab closed while its folder is checked starts nothing",
  );
  assert.equal(
    terminals.count("c1"),
    terminalLimits.perChat - 1,
    "the closed tab no longer counts",
  );
  void killed;
});

test("interactive shell approval scopes access to the chat, folder and page and cancels stale prompts", async () => {
  const prompts = [];
  let answer;
  const permissions = createTerminalPermissions((request) => {
    prompts.push(request);
    return new Promise((resolve) => {
      answer = resolve;
    });
  });
  const { terminals, spawned } = setup({ approve: permissions.approve });
  const denied = terminals.open("chat", {});
  await wait(0);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].folder, "/work/project");
  answer(false);
  assert.equal((await denied).ok, false);
  assert.equal(spawned.length, 0);
  const pending = terminals.open("chat", {});
  await wait(0);
  answer(true);
  const opened = await pending;
  assert.equal(opened.ok, true);
  assert.equal((await terminals.open("chat", {})).ok, true);
  assert.equal(prompts.length, 2, "same chat and working folder uses the native grant");
  const different = terminals.open("other", {});
  await wait(0);
  assert.equal(prompts.length, 3);
  permissions.revoke();
  await terminals.closeAll();
  assert.equal(prompts[2].signal.aborted, true);
  answer(true);
  assert.equal((await different).ok, false, "approval from a detached page cannot start a shell");
  assert.equal(spawned.length, 2);
  const reopened = terminals.open("chat", {});
  await wait(0);
  assert.equal(prompts.length, 4, "a new page must ask again");
  answer(false);
  assert.equal((await reopened).ok, false);
});

test("a terminal closed while the native PTY module loads never starts a shell", async () => {
  let finishLoading;
  let launchCount = 0;
  const loading = new Promise((resolve) => {
    finishLoading = resolve;
  });
  const { terminals } = setup({ loadPty: () => loading });
  const pending = terminals.open("chat", {});
  await wait(0);
  await terminals.closeAll();
  finishLoading(() => {
    launchCount++;
    return fakePty(9001);
  });
  const answer = await pending;
  assert.equal(answer.ok, false);
  assert.equal(answer.message, "That shell was closed.");
  assert.equal(launchCount, 0);
  assert.equal(terminals.count(), 0);
});
