// Runs under the real Electron, started by html-preview-electron.test.mjs: the real html-preview module, a window with the app's page policy and
// webviewTag, and a hostile page in the preview's webview that tries every way out to servers listening here.
const { app, dialog, protocol, session } = require("electron");
const http = require("node:http");
const net = require("node:net");
const dgram = require("node:dgram");
const fs = require("node:fs");
const path = require("node:path");
const { createHtmlPreviews, previewPartition, previewPrivileges } = require("./html.cjs");
const { background, backgroundWindow } = require(
  path.join(process.env.JAI_FIXTURES, "electron-background.cjs"),
);

background();
protocol.registerSchemesAsPrivileged([previewPrivileges]);

const listen = (server) =>
  new Promise((done) => server.listen(0, "127.0.0.1", () => done(server.address().port)));
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

app.whenReady().then(async () => {
  const result = { reached: [], said: [], dialogs: 0 };
  // Counted, never shown: a page must not be able to raise one.
  dialog.showMessageBox = async () => (result.dialogs++, { response: 0 });
  dialog.showMessageBoxSync = () => (result.dialogs++, 0);
  try {
    const ports = {};
    ports.http = await listen(
      http.createServer((req, res) => {
        result.reached.push("http " + req.url);
        res.end("ok");
      }),
    );
    ports.tcp = await listen(
      net.createServer((socket) => {
        result.reached.push("tcp");
        socket.on("error", () => {});
        socket.destroy();
      }),
    );
    const udp = dgram.createSocket("udp4");
    udp.on("message", () => result.reached.push("udp"));
    await new Promise((done) => udp.bind(0, "127.0.0.1", done));
    ports.udp = udp.address().port;
    const folder = process.env.JAI_HTML_ROOT;
    const file = path.join(folder, "page.html");
    fs.writeFileSync(
      file,
      fs.readFileSync(file, "utf8").replace("__PORTS__", JSON.stringify(ports)),
    );

    const previews = createHtmlPreviews(() => session.fromPartition(previewPartition));
    const win = backgroundWindow({
      width: 800,
      height: 600,
      webPreferences: { sandbox: true, webviewTag: true, backgroundThrottling: false },
    });
    previews.guard(win.webContents);
    let attached = 0;
    win.webContents.on("did-attach-webview", (_event, guest) => {
      attached++;
      guest.on("console-message", (event) => result.said.push(String(event.message)));
    });
    await win.loadFile(process.env.JAI_HTML_PAGE);
    const address = await previews.address(file);
    const add = (src, partition) =>
      win.webContents.executeJavaScript(`(() => {
        const view = document.createElement("webview");
        view.setAttribute("partition", ${JSON.stringify(partition)});
        view.setAttribute("src", ${JSON.stringify(src)});
        view.style.cssText = "display:flex;width:400px;height:300px";
        document.body.append(view);
      })()`);
    await add(address, previewPartition);
    // Refused as it attaches: a web address, and our address in the app's own session.
    await add(`http://127.0.0.1:${ports.http}/webview`, previewPartition);
    await add(address, "persist:other");
    await wait(6000);
    result.attached = attached;
    win.destroy();
  } catch (error) {
    result.error = String(error?.stack || error);
  }
  console.log("RESULT " + JSON.stringify(result));
  app.exit(0);
});
