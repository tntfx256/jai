// The page of pdf-spike-main.cjs, bundled for the browser by pdf-spike-electron.test.mjs under the app's CSP. It measures, in the order of
// docs/file-explorer-plan.md decision 5: (a) the worker, (b) fonts and CMaps without fetch, (c) WebAssembly decoders, (d) that it
// bundled (it did, or this file would not run), (e) a 50 MiB PDF through IPC.
import * as pdfjs from "pdfjs-dist/build/pdf.mjs";

pdfjs.GlobalWorkerOptions.workerSrc = new URL("pdf.worker.mjs", location.href).href;

/** pdf.js asks this for fonts, CMaps and wasm files; here they come over IPC instead of fetch (connect-src is 'none'). */
class IpcBinaryDataFactory {
  constructor(options) {
    this.options = options;
    this.asked = [];
  }
  async fetch({ kind, filename }) {
    IpcBinaryDataFactory.asked.push(`${kind}:${filename}`);
    return new Uint8Array(await window.spike.asset(kind, filename));
  }
}
IpcBinaryDataFactory.asked = [];

const nextFrame = (ms = 1000) =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    requestAnimationFrame(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });

/** The longest gap between timer ticks while `work` runs: how long the page was unresponsive. */
async function stalls(work) {
  let last = performance.now();
  let longest = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
  }, 16);
  const started = performance.now();
  try {
    const value = await work();
    return {
      value,
      ms: Math.round(performance.now() - started),
      longestStallMs: Math.round(longest),
    };
  } finally {
    clearInterval(timer);
  }
}

async function open(name, extra = {}) {
  IpcBinaryDataFactory.asked = [];
  const read = await stalls(async () => new Uint8Array(await window.spike.pdf(name)));
  const bytes = read.value.length; // before pdf.js takes the buffer (it is transferred to the worker, so it reads 0 after)
  const task = pdfjs.getDocument({
    data: read.value,
    BinaryDataFactory: IpcBinaryDataFactory,
    useWorkerFetch: false,
    isEvalSupported: false,
    enableScripting: false,
    ...extra,
  });
  const loaded = await stalls(() => task.promise);
  return {
    task,
    pdf: loaded.value,
    read: { ms: read.ms, longestStallMs: read.longestStallMs, bytes },
    load: loaded,
  };
}

async function render(pdf, number = 1) {
  const page = await pdf.getPage(number);
  const viewport = page.getViewport({ scale: 1 });
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  const painted = await stalls(() => page.render({ canvas, viewport }).promise);
  const { data } = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
  let ink = 0;
  let red = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] && (data[i] < 200 || data[i + 1] < 200 || data[i + 2] < 200)) ink++;
    if (data[i] > 180 && data[i + 1] < 90 && data[i + 2] < 90) red++;
  }
  const text = (await page.getTextContent()).items.map((item) => item.str).join(" ");
  return {
    ink,
    red,
    text: text.slice(0, 80),
    renderMs: painted.ms,
    longestStallMs: painted.longestStallMs,
  };
}

async function step(name, work) {
  try {
    const before = await window.spike.memory();
    const out = await work();
    return { name, ...out, tabMemoryMB: { before, after: await window.spike.memory() } };
  } catch (error) {
    return { name, error: String(error?.message || error).slice(0, 300) };
  }
}

window.__spike = async () => {
  const steps = [];
  steps.push(
    await step("environment", async () => {
      let wasm;
      try {
        await WebAssembly.compile(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
        wasm = "allowed";
      } catch (error) {
        wasm = "refused: " + String(error.message).slice(0, 120);
      }
      let evalResult;
      try {
        new Function("return 1")();
        evalResult = "allowed";
      } catch {
        evalResult = "refused";
      }
      return { wasm, eval: evalResult, frame: await nextFrame(), rendererWorker: typeof Worker };
    }),
  );
  // The worker's own limits: pdf.js decodes in a worker, so whether the page's CSP binds it decides what the checks below prove.
  steps.push(
    await step("worker probe", async () => {
      const worker = new Worker(new URL("probe.worker.mjs", location.href).href, {
        type: "module",
      });
      const report = await new Promise((resolve, reject) => {
        worker.onmessage = (event) => resolve(event.data);
        worker.onerror = (event) => reject(new Error("worker error: " + event.message));
        setTimeout(() => reject(new Error("no answer")), 5000);
      });
      worker.terminate();
      return report;
    }),
  );
  // (a) (b) the text PDF: Helvetica is not embedded, so its glyphs need the standard font data.
  for (const [label, extra] of [
    ["text, worker rendering off", { disableWorkerRendering: true }],
    ["text, default (renderer worker on)", {}],
  ]) {
    steps.push(
      await step(label, async () => {
        const { task, pdf, read, load } = await open("text.pdf", extra);
        const info = {
          pages: pdf.numPages,
          realWorker: task._worker?.port instanceof Worker,
          openMs: load.ms,
          read,
          page1: await render(pdf, 1),
          factoryAsked: IpcBinaryDataFactory.asked.slice(0, 8),
        };
        await task.destroy();
        return info;
      }),
    );
  }
  // (b) again, with the system fonts off, so that the standard font data (and a CMap, for a CJK font that is not embedded) must come through the factory.
  for (const [label, file, extra] of [
    ["text, system fonts off", "text.pdf", { useSystemFonts: false }],
    ["CJK text, predefined CMap", "cjk.pdf", { useSystemFonts: false }],
  ]) {
    steps.push(
      await step(label, async () => {
        const { task, pdf, load } = await open(file, { disableWorkerRendering: true, ...extra });
        const info = {
          pages: pdf.numPages,
          openMs: load.ms,
          page1: await render(pdf, 1),
          factoryAsked: IpcBinaryDataFactory.asked.slice(0, 8),
        };
        await task.destroy();
        return info;
      }),
    );
  }
  // (c) a JPEG 2000 image: pdf.js decodes it with an OpenJPEG wasm module, or a fallback.
  steps.push(
    await step("jpx image", async () => {
      const { task, pdf, load } = await open("jpx.pdf", { disableWorkerRendering: true });
      const info = {
        openMs: load.ms,
        page1: await render(pdf, 1),
        factoryAsked: IpcBinaryDataFactory.asked.slice(0, 8),
      };
      await task.destroy();
      return info;
    }),
  );
  // (e) a 50 MiB PDF: through IPC, the context bridge and into the worker.
  steps.push(
    await step("50 MiB", async () => {
      const { task, pdf, read, load } = await open("big.pdf", { disableWorkerRendering: true });
      const info = {
        pages: pdf.numPages,
        read,
        openMs: load.ms,
        loadStallMs: load.longestStallMs,
        page1: await render(pdf, 1),
      };
      await task.destroy();
      return info;
    }),
  );
  return steps;
};
