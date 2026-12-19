import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SpeechHelper,
  compileSpeechHelper,
  parseSpeechLine,
  speechLineReader,
} from "../src/speech-helper.ts";

// The dictation helper's wrapper (speech-helper.ts): its line protocol, the compile on first use, and a `listen` process over a fake.
// The last test compiles the real Swift helper and transcribes a spoken clip; it runs only on a Mac with SpeechAnalyzer and English.

test("parseSpeechLine accepts the helper's messages and nothing else", () => {
  assert.deepEqual(parseSpeechLine('{"type":"text","final":"Hello","partial":"wor"}'), {
    type: "text",
    final: "Hello",
    partial: "wor",
  });
  assert.deepEqual(parseSpeechLine('{"type":"done"}'), { type: "done" });
  assert.deepEqual(parseSpeechLine('{"type":"asset-needed"}'), { type: "asset-needed" });
  assert.deepEqual(parseSpeechLine('{"type":"error","message":"x"}'), {
    type: "error",
    message: "x",
  });
  assert.deepEqual(parseSpeechLine('{"type":"error"}'), {
    type: "error",
    message: "Dictation failed.",
  });
  for (const bad of [
    "",
    "nope",
    "[]",
    "null",
    '{"type":"text","final":1,"partial":""}',
    '{"type":"shell"}',
  ])
    assert.equal(parseSpeechLine(bad), null, bad);
});

test("speechLineReader joins lines split across chunks", () => {
  const seen = [];
  const read = speechLineReader((message) => seen.push(message));
  read('{"type":"rea');
  read('dy"}\n{"type":"text","final":"","partial":"hi"}\n{"ty');
  assert.equal(seen.length, 2);
  read('pe":"done"}\ngarbage\n');
  assert.deepEqual(
    seen.map((message) => message.type),
    ["ready", "text", "done"],
  );
});

test("prepare is false off macOS, without a binary, or with a missing one", async () => {
  assert.equal(await new SpeechHelper({ binary: "/bin/ls", platform: "linux" }).prepare(), false);
  assert.equal(await new SpeechHelper({ binary: null, platform: "darwin" }).prepare(), false);
  const missing = new SpeechHelper({ binary: "/nonexistent/speech-helper", platform: "darwin" });
  assert.equal(await missing.prepare(), false);
  assert.deepEqual(await missing.check("en-US"), { type: "unavailable" });
  assert.equal(await new SpeechHelper({ binary: "/bin/ls", platform: "darwin" }).prepare(), true);
});

test("compileSpeechHelper builds optimized for macOS 26, to a temp file renamed into place, and a failure leaves nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jai-speech-test-"));
  try {
    const source = join(dir, "speech-helper.swift");
    writeFileSync(source, "// helper");
    const output = join(dir, "dist", "speech-helper");
    const calls = [];
    const run = (status) => async (command, args) => {
      calls.push([command, ...args]);
      if (status === 0) writeFileSync(args.at(-1), "binary");
      return { status, output: "" };
    };
    if (!existsSync("/usr/bin/swiftc")) {
      assert.equal(await compileSpeechHelper(output, { source, run: run(0) }), false);
      return;
    }
    assert.equal(await compileSpeechHelper(output, { source, arch: "arm64", run: run(1) }), false);
    assert.equal(existsSync(output), false);
    assert.equal(await compileSpeechHelper(output, { source, arch: "arm64", run: run(0) }), true);
    assert.deepEqual(calls[1].slice(0, 5), [
      "/usr/bin/swiftc",
      "-O",
      "-target",
      "arm64-apple-macos26.0",
      source,
    ]);
    assert.match(calls[1].at(-1), /\.tmp$/);
    assert.equal(readFileSync(output, "utf8"), "binary");
    assert.equal(existsSync(calls[1].at(-1)), false, "the temp file is renamed away");
    assert.equal(
      await compileSpeechHelper(output, { source: join(dir, "missing.swift"), run: run(0) }),
      false,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function fakeProcess() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.written = [];
  child.stdinEnded = false;
  child.killed = false;
  child.stdin = {
    write: (chunk) => child.written.push(chunk),
    end: () => (child.stdinEnded = true),
    on: () => {},
  };
  child.kill = () => {
    child.killed = true;
    child.emit("exit", null);
  };
  return child;
}

test("listen pipes audio in and messages out, and end closes stdin once", async () => {
  const child = fakeProcess();
  const spawned = [];
  assert.throws(() => new SpeechHelper({ binary: null }).listen("en-US"), /missing/);
  const helper = new SpeechHelper({
    binary: "/tmp/speech-helper-test",
    platform: "darwin",
    spawn: (command, args) => (spawned.push([command, ...args]), child),
  });
  const listener = helper.listen("en-US");
  assert.deepEqual(spawned, [["/tmp/speech-helper-test", "listen", "en-US"]]);
  const messages = [];
  const exits = [];
  listener.onMessage((message) => messages.push(message));
  listener.onExit((code) => exits.push(code));
  listener.write(new Uint8Array([1, 2]));
  child.stdout.emit("data", '{"type":"ready"}\n{"type":"text","final":"","partial":"hel"}\n');
  listener.end();
  listener.end();
  listener.write(new Uint8Array([3, 4]));
  assert.equal(child.written.length, 1, "nothing is written after end");
  assert.equal(child.stdinEnded, true);
  child.stdout.emit("data", '{"type":"text","final":"hello","partial":""}\n{"type":"done"}\n');
  child.emit("exit", 0);
  child.emit("exit", 0);
  assert.deepEqual(
    messages.map((message) => message.type),
    ["ready", "text", "text", "done"],
  );
  assert.deepEqual(exits, [0], "exit is reported once");
});

test("check reads the helper's last line, and an empty answer is an error", async () => {
  const answers = ['{"type":"asset-needed"}\n', ""];
  const helper = new SpeechHelper({
    binary: "/bin/ls",
    platform: "darwin",
    run: async () => ({ status: 3, output: answers.shift() }),
  });
  assert.deepEqual(await helper.check("en-US"), { type: "asset-needed" });
  assert.equal((await helper.check("en-US")).type, "error");
});

const canTranscribe = (() => {
  if (
    process.platform !== "darwin" ||
    !existsSync("/usr/bin/swiftc") ||
    !existsSync("/usr/bin/say")
  )
    return false;
  try {
    const [major] = execFileSync("sw_vers", ["-productVersion"], { encoding: "utf8" }).split(".");
    return Number(major) >= 26;
  } catch {
    return false;
  }
})();

test(
  "the real helper transcribes a spoken English clip streamed to it",
  { skip: !canTranscribe && "needs macOS 26+ with swiftc and say", timeout: 180_000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "jai-speech-real-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const binary = join(dir, "speech-helper");
    assert.equal(await compileSpeechHelper(binary), true, "the helper compiles");
    const helper = new SpeechHelper({ binary });
    assert.equal(await helper.prepare(), true);
    const checked = await helper.check("en-US");
    if (checked.type !== "ok") return t.skip(`English model: ${checked.type}`);
    const aiff = join(dir, "clip.aiff");
    const wav = join(dir, "clip.wav");
    execFileSync("say", ["-o", aiff, "Please book a meeting room for Thursday afternoon."]);
    execFileSync("afconvert", ["-f", "WAVE", "-d", "LEI16@16000", "-c", "1", aiff, wav]);
    const bytes = readFileSync(wav);
    const data = bytes.indexOf("data");
    const pcm = bytes.subarray(data + 8);
    const listener = helper.listen("en-US");
    const messages = [];
    const done = new Promise((resolve) => listener.onExit(resolve));
    listener.onMessage((message) => messages.push(message));
    for (let offset = 0; offset < pcm.length; offset += 3200)
      listener.write(pcm.subarray(offset, offset + 3200));
    listener.end();
    assert.equal(await done, 0);
    const texts = messages.filter((message) => message.type === "text");
    assert.ok(texts.length >= 1);
    assert.match(texts.at(-1).final.toLowerCase(), /book a meeting room for thursday afternoon/);
    assert.equal(messages.at(-1).type, "done");
  },
);

test("install streams progress, answers the last line, and an abort kills it", async () => {
  const child = fakeProcess();
  const helper = new SpeechHelper({ binary: "/bin/ls", platform: "darwin", spawn: () => child });
  const seen = [];
  const done = helper.install("en-US", { onProgress: (fraction) => seen.push(fraction) });
  await new Promise((resolve) => setImmediate(resolve));
  child.stdout.emit(
    "data",
    '{"type":"progress","fraction":0.4}\n{"type":"progress","fraction":7}\n',
  );
  child.stdout.emit("data", '{"type":"installed"}\n');
  child.emit("exit", 0);
  assert.deepEqual(await done, { type: "installed" });
  assert.deepEqual(seen, [0.4, 1], "fractions are kept between 0 and 1");

  const slow = fakeProcess();
  const controller = new AbortController();
  const cancelled = new SpeechHelper({
    binary: "/bin/ls",
    platform: "darwin",
    spawn: () => slow,
  }).install("en-US", { signal: controller.signal });
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  assert.equal(slow.killed, true);
  assert.equal((await cancelled).type, "error");
});

test("a character whose bytes are split across two chunks comes out whole", () => {
  const seen = [];
  const read = speechLineReader((message) => seen.push(message));
  const bytes = Buffer.from('{"type":"text","final":"Don’t cancel.","partial":""}\n');
  const cut = bytes.indexOf(Buffer.from("’")) + 1;
  read(bytes.subarray(0, cut));
  read(bytes.subarray(cut));
  assert.equal(seen[0].final, "Don’t cancel.");
});
