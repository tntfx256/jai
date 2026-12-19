import test from "node:test";
import assert from "node:assert/strict";
import { runRecallBaseline, searchedIds } from "../bench/recall-baseline.mjs";

test("the Phase 0 recall baseline runs the archived memory queries with their recorded denominators", async () => {
  const { summary, rows } = await runRecallBaseline();
  assert.deepEqual(
    Object.fromEntries(Object.entries(summary).map(([group, s]) => [group, s.queries])),
    { paraphrase: 5, "cross-language": 1, "no-answer": 4, "literal-and-scope": 8 },
  );
  // The maple project's memory is outside orchid's scope, so neither path may return it, at any rank.
  for (const row of rows)
    assert.ok(![...row.recalled, ...row.searched].includes("maple-release"), row.id);
  assert.ok(
    rows.some((row) => row.searched.length > 3),
    "the scope check sees every returned result, not only the top three",
  );
});

test("a failed memory search fails the measurement instead of counting as no answer", () => {
  assert.throws(
    () => searchedIds({ content: "Memory search failed: no such table", isError: true }),
    /memory_search failed/,
  );
  assert.deepEqual(searchedIds({ content: "No workspace memory matches: x" }), []);
});
