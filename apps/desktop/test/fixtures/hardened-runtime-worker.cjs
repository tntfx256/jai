// This worker is copied into the fixture bundle BEFORE signing. Its plugin is outside the app.
const { pathToFileURL } = require("node:url");

process.parentPort.once("message", ({ data, ports }) => {
  const [port] = ports;
  if (data !== "fixture-channel" || !port) process.exit(71);
  port.on("message", async ({ data }) => {
    if (data === "ack") {
      port.close();
      process.exit(0);
    }
    try {
      if (data.id !== 1) throw Error("Unexpected RPC request");
      const plugin = await import(pathToFileURL(process.argv.at(-1)).href);
      const result = await plugin.activate({}, data.input);
      port.postMessage({
        id: 1,
        result: {
          ...result,
          pid: process.pid,
          execPath: process.execPath,
          electron: process.versions.electron,
          envKeys: Object.keys(process.env).sort(),
          matchesEnvironment: Object.entries(data.expectedEnv).every(
            ([key, value]) => process.env[key] === value,
          ),
        },
      });
    } catch (error) {
      port.postMessage({ id: 1, error: String(error?.message ?? error) });
    }
  });
  port.start();
  port.postMessage({ ready: true });
});
