import test from "node:test";
import assert from "node:assert/strict";
import { commonPrefix, runTask } from "../bench/harness.mjs";
import { tasks } from "../bench/tasks.mjs";

test("the benchmark tasks run to the end with the counts their scripts fix", async () => {
  const results = Object.fromEntries(
    (
      await Promise.all(
        tasks
          .filter((t) =>
            [
              "chat-6",
              "tools-1x8",
              "parallel-4",
              "delegate-2",
              "file-ops-bash",
              "file-ops-tools",
              "image-3",
            ].includes(t.name),
          )
          .map(runTask),
      )
    ).map((r) => [r.task, r]),
  );
  for (const r of Object.values(results)) assert.equal(r.failed, 0, r.task);
  assert.deepEqual(
    [results["chat-6"].turns, results["chat-6"].modelRequests, results["chat-6"].toolCalls],
    [6, 6, 0],
  );
  assert.deepEqual([results["tools-1x8"].modelRequests, results["tools-1x8"].toolCalls], [9, 8]);
  assert.deepEqual([results["parallel-4"].modelRequests, results["parallel-4"].toolCalls], [2, 4]);
  // One chat reply, two agents of three requests each, and the chat's wake turns.
  assert.equal(results["delegate-2"].toolCalls, 6);
  assert.ok(results["delegate-2"].replies >= 4);
  // Within one turn each request extends the one before, so most of it repeats.
  assert.ok(results["tools-1x8"].repeatedShare > 0.8, String(results["tools-1x8"].repeatedShare));
  assert.deepEqual(
    [results["file-ops-bash"].modelRequests, results["file-ops-bash"].toolCalls],
    [5, 5],
  );
  assert.deepEqual(
    [results["file-ops-tools"].modelRequests, results["file-ops-tools"].toolCalls],
    [5, 6],
  );
  assert.ok(
    results["file-ops-tools"].firstRequestChars > results["file-ops-bash"].firstRequestChars,
  );
  // Multi-turn image retention preserves the user_0 image prefix across follow-ups.
  assert.deepEqual(
    [results["image-3"].turns, results["image-3"].modelRequests, results["image-3"].toolCalls],
    [3, 3, 0],
  );
  assert.ok(results["image-3"].repeatedShare > 0.6, String(results["image-3"].repeatedShare));
});

test("the repeated share is measured as the longest prefix a request shares with any earlier one", () => {
  assert.equal(commonPrefix("abcdef", "abcxyz"), 3);
  assert.equal(commonPrefix("abc", "abc"), 3);
  assert.equal(commonPrefix("", "abc"), 0);
});
