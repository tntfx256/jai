// The page of dictation-capture-main.cjs, bundled for the browser by dictation-capture.test.mjs: it captures with the composer's own
// pageCapture (getUserMedia, an AudioContext at 16 kHz, the dictation worklet loaded from the page's folder) and streams to main.
import { pageCapture } from "../../renderer/src/mac/useDictation.ts";

window.__dictate = async (listenMs) => {
  const api = window.jai.dictation;
  const texts = [];
  let end;
  const ended = new Promise((resolve) => (end = resolve));
  const off = api.onEvent((event) => {
    if (event.type === "text") texts.push(event);
    if (event.type === "done" || event.type === "error") end(event);
  });
  const started = await api.start();
  if (started.status !== "started") return { start: started.status };
  const capture = pageCapture();
  let blocks = 0;
  let bytes = 0;
  let peak = 0;
  try {
    await capture.start((pcm, level) => {
      blocks++;
      bytes += pcm.byteLength;
      peak = Math.max(peak, level);
      api.audio(started.sessionId, pcm);
    });
  } catch (error) {
    return { start: "started", capture: String(error && error.name) };
  }
  await new Promise((resolve) => setTimeout(resolve, listenMs));
  await capture.stop();
  await api.stop(started.sessionId);
  const last = await Promise.race([
    ended,
    new Promise((r) => setTimeout(() => r({ type: "hang" }), 5000)),
  ]);
  off();
  return {
    start: "started",
    blocks,
    bytes,
    peak,
    end: last.type,
    final: texts.length ? texts[texts.length - 1].final : "",
  };
};

window.__video = async () => {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: true });
    for (const track of stream.getTracks()) track.stop();
    return "allowed";
  } catch (error) {
    return String(error && error.name);
  }
};
