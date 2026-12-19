import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { deflateSync } from "node:zlib";
import { build } from "esbuild";
import { root, runElectron, skipReason } from "./fixtures/run-electron.mjs";

// The spike of docs/file-explorer-plan.md, decision 5: pdf.js in a sandboxed window, on a file:// page under the app's own CSP, with the
// bytes, fonts and wasm files coming over IPC (the CSP forbids fetch). It is a real-window test: it skips under `test:electron`.
// It reports what it measured on stdout (SPIKE ...) and asserts only what the Files pane would depend on.

const csp = (await readFile(join(root, "renderer", "bundle.mjs"), "utf8")).match(
  /"(default-src 'none'; script-src 'self';[^"]+)"/,
)?.[1];
const pdfjsDir = dirname(
  createRequire(join(root, "package.json")).resolve("pdfjs-dist/package.json"),
);

/** A PDF from its objects (`{ n: "dictionary or stream text" }`), with a correct cross-reference table. */
function makePdf(objects) {
  const parts = [Buffer.from("%PDF-1.7\n")];
  const offsets = {};
  let length = parts[0].length;
  const numbers = Object.keys(objects).map(Number);
  for (const n of numbers) {
    offsets[n] = length;
    const body = Buffer.isBuffer(objects[n]) ? objects[n] : Buffer.from(objects[n], "latin1");
    const chunk = Buffer.concat([Buffer.from(`${n} 0 obj\n`), body, Buffer.from("\nendobj\n")]);
    parts.push(chunk);
    length += chunk.length;
  }
  const size = Math.max(...numbers) + 1;
  let table = `xref\n0 ${size}\n0000000000 65535 f \n`;
  for (let n = 1; n < size; n++)
    table +=
      offsets[n] === undefined
        ? "0000000000 65535 f \n"
        : `${String(offsets[n]).padStart(10, "0")} 00000 n \n`;
  table += `trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`;
  parts.push(Buffer.from(table));
  return Buffer.concat(parts);
}

const stream = (dict, data) =>
  Buffer.concat([
    Buffer.from(`<< ${dict} /Length ${data.length} >>\nstream\n`),
    Buffer.isBuffer(data) ? data : Buffer.from(data, "latin1"),
    Buffer.from("\nendstream"),
  ]);

/** One page with Chinese text in a font that is not embedded and a predefined CMap: pdf.js needs the CMap file. */
const cjkObjects = () => ({
  1: "<< /Type /Catalog /Pages 2 0 R >>",
  2: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
  3: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
  4: stream("", "BT /F1 36 Tf 20 100 Td <4F60597D4E16754C> Tj ET"),
  5: "<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [6 0 R] >>",
  6: "<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 2 >> /DW 1000 >>",
});

/** Three 300 x 200 pages, each with the text "Hello spike" in Helvetica, which is not embedded: its glyphs come from the standard fonts. */
const textObjects = () => ({
  1: "<< /Type /Catalog /Pages 2 0 R >>",
  2: "<< /Type /Pages /Kids [3 0 R 6 0 R 7 0 R] /Count 3 >>",
  3: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
  4: stream("", "BT /F1 36 Tf 20 100 Td (Hello spike) Tj ET"),
  5: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  6: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
  7: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
});

/** A plain red PNG, written by hand (no encoder is installed), for sips to turn into JPEG 2000. */
function redPng(size = 64) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buffer) => {
    let c = 0xffffffff;
    for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc(body), 8 + data.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 2;
  const row = Buffer.concat([
    Buffer.from([0]),
    Buffer.concat(Array.from({ length: size }, () => Buffer.from([220, 20, 20]))),
  ]);
  const raw = Buffer.concat(Array.from({ length: size }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

test("the app's CSP is found, and pdf.js is installed at the pinned version", async () => {
  assert.ok(csp, "bundle.mjs has the CSP");
  const { version } = JSON.parse(await readFile(join(pdfjsDir, "package.json"), "utf8"));
  assert.equal(version, "6.5.438");
});

test(
  "against real Electron: pdf.js draws a PDF in a sandboxed window under the app's CSP, with its data over IPC",
  { skip: skipReason, timeout: 240_000 },
  async (t) => {
    const temp = await mkdtemp(join(tmpdir(), "jai-pdf-spike-"));
    t.after(() => rm(temp, { recursive: true, force: true }));
    const pdfs = join(temp, "pdfs");
    const page = join(temp, "page");
    await import("node:fs/promises").then(({ mkdir }) => Promise.all([mkdir(pdfs), mkdir(page)]));
    await writeFile(join(pdfs, "text.pdf"), makePdf(textObjects()));
    await writeFile(join(pdfs, "cjk.pdf"), makePdf(cjkObjects()));
    // 50 MiB: the text PDF with one unreferenced stream of that size added (the table counts it, the pages never read it).
    const filler = Buffer.alloc(50 * 1024 * 1024);
    for (let i = 0; i < filler.length; i += 4096) filler.writeUInt32LE((i * 2654435761) >>> 0, i);
    await writeFile(join(pdfs, "big.pdf"), makePdf({ ...textObjects(), 8: stream("", filler) }));
    // A JPEG 2000 image, if this Mac can write one.
    let jpx = false;
    try {
      await writeFile(join(temp, "red.png"), redPng());
      execFileSync(
        "/usr/bin/sips",
        ["-s", "format", "jp2", join(temp, "red.png"), "--out", join(temp, "red.jp2")],
        { stdio: "ignore" },
      );
      const image = await readFile(join(temp, "red.jp2"));
      await writeFile(
        join(pdfs, "jpx.pdf"),
        makePdf({
          1: "<< /Type /Catalog /Pages 2 0 R >>",
          2: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
          3: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 64 64] /Contents 4 0 R /Resources << /XObject << /Im 5 0 R >> >> >>",
          4: stream("", "q 64 0 0 64 0 0 cm /Im Do Q"),
          5: stream(
            "/Type /XObject /Subtype /Image /Width 64 /Height 64 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /JPXDecode",
            image,
          ),
        }),
      );
      jpx = true;
    } catch {
      jpx = false;
    }
    // The page, bundled as the renderer is (esbuild, one script), with the worker copied beside it and loaded from 'self'.
    const bundled = await build({
      entryPoints: [join(root, "test", "fixtures", "pdf-spike-page.js")],
      bundle: true,
      format: "iife",
      platform: "browser",
      target: ["chrome120", "safari17"],
      outfile: join(page, "page.js"),
      logLevel: "silent",
      metafile: true,
    });
    await copyFile(join(pdfjsDir, "build", "pdf.worker.mjs"), join(page, "pdf.worker.mjs"));
    await copyFile(
      join(root, "test", "fixtures", "pdf-spike-probe-worker.js"),
      join(page, "probe.worker.mjs"),
    );
    await writeFile(
      join(page, "page.html"),
      `<!doctype html><meta http-equiv="Content-Security-Policy" content="${csp}"><script src="page.js"></script>`,
    );
    const { result } = await runElectron({
      main: join(root, "test", "fixtures", "pdf-spike-main.cjs"),
      bundles: { "preload.cjs": "test/fixtures/pdf-spike-preload.cjs" },
      env: { JAI_SPIKE_PAGE: page, JAI_PDF_DIR: pdfs, JAI_PDFJS_DIR: pdfjsDir },
      timeoutMs: 200_000,
      args: [],
    });
    const bytes = Object.values(bundled.metafile.outputs)[0].bytes;
    console.log("SPIKE bundle bytes:", bytes, "jpx fixture:", jpx);
    console.log("SPIKE", JSON.stringify(result, null, 1));
    assert.equal(result.error, undefined, result.error);
    assert.ok(existsSync(join(page, "page.js")));
    const by = Object.fromEntries(result.steps.map((step) => [step.name, step]));
    for (const step of result.steps)
      assert.equal(step.error, undefined, `${step.name}: ${step.error}`);
    // The CSP stays as it is: WebAssembly and eval are refused in the page, and nothing here needs them.
    assert.match(by.environment.wasm, /^refused/);
    assert.equal(by.environment.eval, "refused");
    // (a) a real worker, started from a file beside the page, and the window paints frames.
    assert.equal(by.environment.frame, true);
    assert.equal(by["text, worker rendering off"].realWorker, true);
    // Pages are drawn, with their text, with and without the renderer worker.
    for (const name of [
      "text, worker rendering off",
      "text, default (renderer worker on)",
      "text, system fonts off",
    ]) {
      assert.equal(by[name].pages, 3, name);
      assert.ok(by[name].page1.ink > 500, `${name} drew ink`);
      assert.equal(by[name].page1.text, "Hello spike", name);
    }
    // (b) fonts and CMaps come through the IPC factory, not fetch.
    assert.deepEqual(by["text, system fonts off"].factoryAsked, [
      "standardFontDataUrl:LiberationSans-Regular.ttf",
    ]);
    assert.ok(
      by["CJK text, predefined CMap"].factoryAsked.some((name) => name.startsWith("cMapUrl:")),
    );
    assert.equal(by["CJK text, predefined CMap"].page1.text, "\u4f60\u597d\u4e16\u754c");
    // (c) JPEG 2000 decodes under the unchanged CSP.
    assert.ok(jpx, "this Mac wrote a JPEG 2000 file with sips, so the image is tested");
    assert.ok(by["jpx image"].page1.red > 3000, "the red image is drawn");
    // The probe worker is NOT bound by the page's <meta> CSP (so (c) shows decoding works, not that wasm is refused for pdf.js's worker).
    // If a later Electron makes the worker inherit the CSP, this fails, and decision 5(c) of the plan changes with it.
    assert.deepEqual(
      [by["worker probe"].wasm, by["worker probe"].eval, by["worker probe"].fetch],
      ["allowed", "allowed", "allowed"],
    );
    // (e) 50 MiB: read over IPC, opened, drawn, and the page never stalls for long.
    assert.ok(by["50 MiB"].read.bytes > 50 * 1024 * 1024);
    assert.equal(by["50 MiB"].pages, 3);
    assert.ok(by["50 MiB"].page1.ink > 500);
    assert.ok(
      by["50 MiB"].read.longestStallMs < 250 && by["50 MiB"].loadStallMs < 250,
      "no long stall",
    );
    assert.deepEqual(result.messages, [], "no console warnings or errors");
  },
);
