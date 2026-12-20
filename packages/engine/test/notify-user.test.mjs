import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { createMacTools } from "../../core/src/mac-tools.ts";

// notify_user: an `announcement` event while the turn goes on, at most three a turn.

const route = { id: "test:fixture", provider: "test", model: "fixture" };

test("a chat announces, the fourth in a turn is refused, and arguments are checked", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jai-notify-"));
  const toolRegistry = createMacTools({ workspaceRoot: dir });
  const results = [];
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "db.sqlite"),
    routes: [route],
    retriever: null,
    toolRegistry,
    transport: {
      run: async ({ tools }) => {
        for (let n = 1; n <= 4; n++)
          results.push(
            await tools.call({
              id: `n${n}`,
              name: "notify_user",
              arguments: { title: `News ${n}`, message: "Done." },
            }),
          );
        results.push(
          await tools.call({
            id: "bad",
            name: "notify_user",
            arguments: { title: "x".repeat(61), message: "y" },
          }),
        );
        return "ok";
      },
    },
  });
  t.after(async () => {
    engine.interruptRuns();
    await engine.whenIdle();
    engine.close();
    await toolRegistry.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  const announced = [];
  engine.on("announcement", (event) => announced.push(event));
  const chat = engine.createChat("Chat");
  await engine.send(chat.id, "go");
  await engine.whenIdle();
  assert.deepEqual(
    announced.map((event) => [event.chatId, event.title, event.message]),
    [1, 2, 3].map((n) => [chat.id, `News ${n}`, "Done."]),
  );
  assert.equal(results[3].isError, true);
  assert.equal(results[4].isError, true);
});
