import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { PluginMutationJournal, RemoteMutationJournal } from "../src/mutation-journal.ts";

test("a remote mutation committed before acknowledgment is resolved after restart, never replayed or inherited across lineages", async () => {
  const pluginDb = new DatabaseSync(":memory:");
  const coreDb = new DatabaseSync(":memory:");
  try {
    pluginDb.exec("CREATE TABLE memory (id TEXT PRIMARY KEY)");
    const plugin = new PluginMutationJournal(pluginDb);
    const host = new RemoteMutationJournal(coreDb);
    const binding = { principal: "original", sha256: "version-one" };
    const request = { memory: "fixture" };
    await assert.rejects(
      host.run(
        binding,
        "tool:one",
        request,
        async () => {
          plugin.commit("tool:one", request, () => {
            pluginDb.prepare("INSERT INTO memory VALUES (?)").run("one");
            return { record: "saved" };
          });
          throw Error("process disappeared before reply");
        },
        async () => plugin.status("tool:one"),
      ),
      { code: "OUTCOME_UNKNOWN" },
    );
    const restarted = new RemoteMutationJournal(coreDb);
    const result = await restarted.run(
      binding,
      "tool:one",
      request,
      async () => assert.fail("must not run again"),
      async () => plugin.status("tool:one"),
    );
    assert.deepEqual(result, { record: "saved" });
    assert.equal(pluginDb.prepare("SELECT count(*) AS count FROM memory").get().count, 1);
    assert.equal(
      (
        await restarted.resolve({ ...binding, principal: "replacement" }, "tool:one", async () =>
          plugin.status("tool:one"),
        )
      ).state,
      "unknown",
    );
    await assert.rejects(
      restarted.run(
        binding,
        "tool:one",
        { memory: "changed" },
        async () => assert.fail(),
        async () => plugin.status("tool:one"),
      ),
      { code: "OUTCOME_UNKNOWN" },
    );
    await assert.rejects(
      host.run(
        binding,
        "tool:two",
        request,
        async () => {
          throw Error("disconnected");
        },
        async () => plugin.status("tool:two"),
      ),
      { code: "OUTCOME_UNKNOWN" },
    );
    await assert.rejects(
      restarted.run(
        binding,
        "tool:two",
        request,
        async () => assert.fail("must not speculate"),
        async () => plugin.status("tool:two"),
      ),
      { code: "OUTCOME_UNKNOWN" },
    );
  } finally {
    pluginDb.close();
    coreDb.close();
  }
});
