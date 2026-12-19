import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { design, rendererShell } from "../renderer/bundle.mjs";
import { root, runElectron, skipReason } from "./fixtures/run-electron.mjs";

// An HTML file shown as a page, under the real Electron: its scripts and the assets beside it work, and nothing it tries reaches a server.

const page = `<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="style.css"><body><script src="app.js"></script><script>
const P = __PORTS__;
const base = "http://127.0.0.1:" + P.http;
const say = (text) => console.log(text);
say("ran " + window.beside + " " + getComputedStyle(document.body).color);
for (const name of ["data.json", ".secret.js", "page.html"])
  fetch(name).then((answer) => say(name + " " + answer.status), () => say(name + " failed"));
fetch(base + "/fetch").catch(() => {});
new Image().src = base + "/img";
try { navigator.sendBeacon(base + "/beacon", "x"); } catch {}
for (const rel of ["preconnect", "prefetch"]) { const link = document.createElement("link"); link.rel = rel; link.href = base + "/" + rel; document.head.append(link); }
try { new WebSocket("ws://127.0.0.1:" + P.http + "/socket"); } catch {}
window.open(base + "/window");
const servers = [{ urls: "stun:127.0.0.1:" + P.udp }, { urls: "turn:127.0.0.1:" + P.tcp + "?transport=tcp", username: "u", credential: "c" }];
const peer = (scope) => {
  const connection = new scope.RTCPeerConnection({ iceServers: servers });
  connection.createDataChannel("d");
  connection.createOffer().then((offer) => connection.setLocalDescription(offer)).then(() => say("peer started"));
};
peer(window);
say("confirm " + confirm("a page's own words"));
alert("a page's own words");
Promise.all(Array.from({ length: 60 }, () => fetch("big.js").then((answer) => answer.arrayBuffer()))).then(
  (all) => say("big " + all.length + " " + all[0].byteLength),
  () => say("big failed"),
);
const frame = document.body.appendChild(document.createElement("iframe"));
peer(frame.contentWindow);
setTimeout(() => { const form = document.body.appendChild(document.createElement("form")); form.action = base + "/form"; form.submit(); }, 1000);
setTimeout(() => { location.href = base + "/navigate"; }, 2000);
</script>`;

test(
  "against real Electron: a page's scripts and assets work, and none of its ways out reaches a server",
  { skip: skipReason, timeout: 120_000 },
  async (t) => {
    const temp = await realpath(await mkdtemp(join(tmpdir(), "jai-html-preview-")));
    t.after(() => rm(temp, { recursive: true, force: true }));
    await writeFile(join(temp, "page.html"), page);
    await writeFile(join(temp, "style.css"), "body { color: rgb(1, 2, 3) }");
    await writeFile(join(temp, "app.js"), 'window.beside = "asset";');
    await writeFile(join(temp, "data.json"), "{}");
    await writeFile(join(temp, ".secret.js"), "1");
    await writeFile(join(temp, "big.js"), Buffer.alloc(8 * 1024 * 1024, "/"));
    const shell = await readFile(join(design, "src", "index.html"), "utf8");
    await writeFile(join(temp, "host.html"), rendererShell(shell, ""));
    const { result } = await runElectron({
      main: join(root, "test", "fixtures", "html-preview-main.cjs"),
      bundles: { "html.cjs": "src/html-preview.ts" },
      env: { JAI_HTML_ROOT: temp, JAI_HTML_PAGE: join(temp, "host.html") },
    });
    assert.equal(result.error, undefined, result.error);
    const said = result.said.join("\n");
    assert.match(said, /ran asset rgb\(1, 2, 3\)/);
    assert.match(said, /page\.html 200/);
    assert.match(said, /data\.json 404/);
    assert.match(said, /\.secret\.js 404/);
    assert.match(said, /peer started/);
    assert.deepEqual(result.reached, []);
    assert.equal(result.dialogs, 0, "a page raises no dialog on the app's window");
    assert.match(said, /confirm false/);
    assert.match(said, /big 60 8388608/);
    assert.equal(result.attached, 1, "only the preview's own webview attaches");
  },
);
