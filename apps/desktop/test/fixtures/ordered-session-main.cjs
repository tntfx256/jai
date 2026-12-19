const { app, ipcMain } = require("electron");
const { writeFileSync } = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { background, backgroundWindow } = require(
  path.join(process.env.JAI_FIXTURES, "electron-background.cjs"),
);
const { createOrderedHost, sessionError } = require("./ordered.cjs");
const { protectIpc } = require("./trusted.cjs");
background();
app.whenReady().then(async () => {
  const file = path.join(__dirname, "page.html");
  writeFileSync(file, "<!doctype html><meta charset=utf-8><title>Fixture</title>");
  const create = () =>
    backgroundWindow(
      {
        webPreferences: {
          preload: path.join(__dirname, "preload.cjs"),
          contextIsolation: true,
          sandbox: true,
        },
      },
      { onScreen: false },
    );
  const window = create();
  let dropped = false;
  let title = "before";
  const host = createOrderedHost("fake-core", (event) => {
    if (!dropped) window.webContents.send("jai:core-event", event);
  });
  const ipc = protectIpc(ipcMain, () => window.webContents, pathToFileURL(file).href, host);
  ipc.handle("jai:core-hello", (_event, version) => {
    try {
      return { ok: true, value: host.open(version, ipc.capabilities()) };
    } catch (error) {
      return sessionError(error);
    }
  });
  ipc.handle("jai:core-snapshot", (_event, id) => ({
    ok: true,
    value: host.snapshot(id, () => ({ title })),
  }));
  ipc.handle("jai:list-summaries", () => [{ title }]);
  ipc.handle("jai:chat-rename", async (_event, _id, value) => {
    title = value;
    host.publish({ channel: "jai:change", payload: { title } });
    await new Promise((resolve) => setTimeout(resolve, 30));
    return title;
  });
  const evaluate = (source) => window.webContents.executeJavaScript(source);
  await window.loadFile(file);
  await evaluate(
    `window.events=[]; window.jai.onChange((event)=>events.push(event.title)); window.gaps=0; window.jai.onCoreRecovery(()=>gaps++); 0;`,
  );
  const before = await evaluate(
    `window.jai.recoverCore([], (snapshot)=>window.title=snapshot.title).then(()=>window.title)`,
  );
  dropped = true;
  await evaluate(`window.jai.renameChat("c", "missed")`);
  dropped = false;
  const unknown = await evaluate(
    `window.jai.renameChat("c", "after").then(()=>"success", error=>error.message)`,
  );
  const gaps = await evaluate("window.gaps");
  const after = await evaluate(
    `window.jai.recoverCore([], (snapshot)=>window.title=snapshot.title).then(()=>window.title)`,
  );
  const events = await evaluate("window.events");
  const stranger = create();
  await stranger.loadFile(file);
  const denied = await stranger.webContents.executeJavaScript(
    `window.jai.listChatSummaries().then(()=>"allowed", error=>error.message)`,
  );
  stranger.destroy();
  window.destroy();
  console.log("RESULT " + JSON.stringify({ before, unknown, gaps, after, events, denied }));
  app.quit();
});
