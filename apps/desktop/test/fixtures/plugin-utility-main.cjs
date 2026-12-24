const { app } = require("electron");
const path = require("node:path");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const background = require(path.join(process.env.JAI_FIXTURES, "electron-background.cjs"));
background.background();
app.whenReady().then(async () => {
  const { utilityPluginLauncher } = require("./launcher.cjs");
  const { PluginSupervisor } = require("./supervisor.cjs");
  const cwd = await mkdtemp(path.join(tmpdir(), "jai-utility-rpc-"));
  const text = (value) => typeof value === "string";
  const method = { args: text, result: text, event: text };
  const states = [];
  const printed = [];
  const supervisor = new PluginSupervisor(
    utilityPluginLauncher(path.join(__dirname, "bootstrap.cjs")),
    {
      current: () => true,
      outbound: () => new Map([["model.send", method]]),
      services: () =>
        new Map([
          [
            "host.read",
            {
              ...method,
              allowed: () => true,
              run: (value, { check }) => {
                check();
                return `read:${value}`;
              },
            },
          ],
        ]),
      onStatus: (_binding, status) => states.push(status),
    },
  );
  try {
    const binding = {
      id: "test/model",
      version: "1.0.0",
      principal: "fixture",
      sha256: "fixture",
      entry: path.join(process.env.JAI_FIXTURES, "utility-plugin-fixture.mjs"),
      cwd,
      environment: { HOME: cwd, TMPDIR: cwd },
      output: (line) => printed.push(line),
    };
    await supervisor.activate(binding);
    const lease = supervisor.acquire(binding.id);
    const events = [];
    const result = await lease.call(
      "model.send",
      "hello",
      {
        chatId: "fixture",
        ownerChatId: "fixture",
        turnId: "turn",
        permissions: new Set(["host.read"]),
      },
      { onEvent: (value) => events.push(value) },
    );
    lease.release();
    await supervisor.stop(binding.id, 0);
    // One that cannot start: its process exits at once, and its error must still arrive.
    const broken = { ...binding, id: "test/broken", entry: path.join(cwd, "missing.mjs") };
    await supervisor.activate(broken).catch(() => {});
    for (let tries = 0; tries < 200 && !printed.some((line) => /loaded/.test(line)); tries++)
      await new Promise((resolve) => setTimeout(resolve, 25));
    console.log("RESULT " + JSON.stringify({ result, events, states, printed }));
  } catch (error) {
    console.log("RESULT " + JSON.stringify({ error: String(error.stack ?? error) }));
    app.exit(1);
    return;
  } finally {
    await supervisor.close();
    await rm(cwd, { recursive: true, force: true });
  }
  app.exit(0);
});
