// Keep even an unexpected fixture load error from opening Electron's native error dialog.
const { app } = require("electron");
const { writeFileSync } = require("node:fs");
app.setActivationPolicy("prohibited");
const fail = (error) => {
  try {
    const fixture = require("./hardened-runtime-config.json");
    writeFileSync(fixture.result, JSON.stringify({ error: error?.stack ?? String(error) }));
  } finally {
    app.exit(73);
  }
};
process.on("uncaughtException", fail);
process.on("unhandledRejection", fail);
try {
  require("./hardened-runtime-main.cjs");
} catch (error) {
  fail(error);
}
