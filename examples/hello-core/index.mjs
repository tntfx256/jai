import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { connect } from "@tntfx/jai-core-client";
import { stdioTransport } from "@tntfx/jai-core-client/node";

if (!process.argv[2]) throw new Error("Usage: pnpm start <temporary-profile>");
const profile = resolve(process.argv[2]);

// This fixture uses only scripted local models. The production launcher is jai-core.
async function withCore(run) {
  const child = spawn("jai-core-fixture", ["--profile", profile], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const transport = stdioTransport(child);
  try {
    const core = await connect(transport);
    try {
      return await run(core);
    } finally {
      await core.close();
    }
  } finally {
    await transport.close();
  }
}

const chat = await withCore(async (core) => {
  const created = await core.createChat();
  let streamed = false;
  const unsubscribe = core.onChange((event) => {
    if (event.chatId === created.id && event.delta) {
      streamed = true;
      process.stdout.write(event.delta);
    }
  });
  try {
    await core.send(created.id, "Hello from an independent UI");
    const saved = await core.getChat(created.id);
    assert(streamed, "The scripted provider did not stream a response");
    assert(saved.messages.length >= 2, "Expected a persisted conversation");
    console.log("\nSaved", saved.messages.length, "messages");
    return saved;
  } finally {
    unsubscribe();
  }
});

await withCore(async (core) => {
  const reloaded = await core.getChat(chat.id);
  assert.deepEqual(
    reloaded.messages.map(({ id, content }) => ({ id, content })),
    chat.messages.map(({ id, content }) => ({ id, content })),
  );
  console.log("Reloaded the same conversation after restarting Core.");
});
