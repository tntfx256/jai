import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { compileSpeechHelper } from "@jai/engine/speech-helper";
import { root, runElectron, skipReason } from "./fixtures/run-electron.mjs";

// Dictation's real capture path (docs/voice-plan.md, Step 3): the composer's pageCapture in a page under the app's CSP, Chromium's fake
// audio device playing a spoken clip in place of the microphone, the dictation worklet loaded from the page's folder, the app's preload
// and IPC, the window session's permission rule, and the real Swift helper. It needs macOS 26+ with swiftc and the English model.

const csp = (await readFile(join(root, "renderer", "bundle.mjs"), "utf8")).match(
  /"(default-src 'none'; script-src 'self';[^"]+)"/,
)?.[1];

const canHear = (() => {
  if (skipReason || !existsSync("/usr/bin/swiftc") || !existsSync("/usr/bin/say")) return false;
  try {
    return (
      Number(execFileSync("sw_vers", ["-productVersion"], { encoding: "utf8" }).split(".")[0]) >= 26
    );
  } catch {
    return false;
  }
})();

test("the app's CSP is found, and it lets scripts come only from the app", () => {
  assert.ok(csp, "bundle.mjs has the CSP");
  assert.match(csp, /script-src 'self'/);
  assert.match(csp, /connect-src 'none'/);
});

test(
  "against real Electron: a spoken clip through the fake microphone, the worklet and the helper comes back as text; video is refused",
  { skip: skipReason || (!canHear && "needs macOS 26+ with swiftc and say"), timeout: 240_000 },
  async (t) => {
    const temp = await mkdtemp(join(tmpdir(), "jai-dictation-"));
    t.after(() => rm(temp, { recursive: true, force: true }));
    const aiff = join(temp, "clip.aiff");
    const wav = join(temp, "clip.wav");
    execFileSync("say", ["-o", aiff, "Please book a meeting room for Thursday afternoon."]);
    // Chromium's fake capture reads a plain PCM WAV only: afconvert's has an extra chunk, so the samples are written behind a 44-byte header.
    const loose = join(temp, "loose.wav");
    execFileSync("afconvert", ["-f", "WAVE", "-d", "LEI16@48000", "-c", "1", aiff, loose]);
    const raw = await readFile(loose);
    const at = raw.indexOf("data");
    const pcm = raw.subarray(at + 8, at + 8 + raw.readUInt32LE(at + 4));
    const header = Buffer.alloc(44);
    header.write("RIFF", 0);
    header.writeUInt32LE(36 + pcm.length, 4);
    header.write("WAVEfmt ", 8);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22);
    header.writeUInt32LE(48_000, 24);
    header.writeUInt32LE(96_000, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write("data", 36);
    header.writeUInt32LE(pcm.length, 40);
    await writeFile(wav, Buffer.concat([header, pcm]));
    const seconds = Number(
      /estimated duration: ([\d.]+)/.exec(execFileSync("afinfo", [wav], { encoding: "utf8" }))[1],
    );
    await build({
      entryPoints: [join(root, "test", "fixtures", "dictation-capture-page.js")],
      bundle: true,
      format: "iife",
      platform: "browser",
      outfile: join(temp, "page", "page.js"),
      logLevel: "silent",
    });
    await copyFile(
      join(root, "renderer", "src", "dictation-worklet.js"),
      join(temp, "page", "dictation-worklet.js"),
    );
    await writeFile(
      join(temp, "page", "page.html"),
      `<!doctype html><meta http-equiv="Content-Security-Policy" content="${csp}"><script src="page.js"></script>`,
    );
    // Built as `pnpm build` builds it, into this run's folder.
    const binary = join(temp, "speech-helper");
    assert.equal(await compileSpeechHelper(binary), true, "the helper compiles");
    const { result } = await runElectron({
      main: join(root, "test", "fixtures", "dictation-capture-main.cjs"),
      bundles: {
        "media-permission.cjs": "src/media-permission.ts",
        "speech.cjs": "src/speech.ts",
        "speech-helper.cjs": "../../packages/engine/src/speech-helper.ts",
        "preload.cjs": "src/preload.cts",
      },
      args: [
        "--use-fake-device-for-media-stream",
        `--use-file-for-fake-audio-capture=${wav}`,
        // The audio service runs sandboxed in its own process, where it cannot open the clip; in the browser process it can.
        "--disable-features=AudioServiceOutOfProcess,AudioServiceSandbox",
        "--autoplay-policy=no-user-gesture-required",
      ],
      env: {
        JAI_DICTATION_PAGE: join(temp, "page"),
        JAI_SPEECH_BINARY: binary,
        JAI_LISTEN_MS: String(Math.round(seconds * 1000) + 700),
      },
      timeoutMs: 200_000,
    });
    assert.equal(result.error, undefined, result.error);
    if (result.start === "asset-needed") return t.skip("the English model is not installed");
    assert.equal(result.start, "started");
    assert.equal(result.capture, undefined, `capture failed: ${result.capture}`);
    assert.ok(result.blocks >= 10, `blocks: ${result.blocks}`);
    assert.equal(result.bytes % 2, 0);
    assert.ok(result.peak > 0.01, `the clip is heard (peak ${result.peak})`);
    assert.equal(result.end, "done");
    assert.match(result.final.toLowerCase(), /book a meeting room/);
    assert.equal(result.video, "NotAllowedError");
    assert.deepEqual(result.problems, []);
  },
);
