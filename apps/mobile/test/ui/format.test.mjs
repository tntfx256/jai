import { test } from "node:test";
import assert from "node:assert/strict";
import { load } from "../fixtures/ui-load.mjs";
import { stop } from "esbuild";

const { formatWhen } = await load("format.ts");
await stop();
const now = new Date(2026, 11, 16, 15, 0);

test("a chat's time: the clock today, Yesterday, the weekday inside a week, else the date", () => {
  assert.match(formatWhen(new Date(2026, 11, 16, 9, 38).toISOString(), now), /^0?9:38( AM)?$/);
  assert.equal(formatWhen(new Date(2026, 11, 15, 23, 59).toISOString(), now), "Yesterday");
  assert.equal(
    formatWhen(new Date(2026, 11, 13, 12, 0).toISOString(), now),
    new Date(2026, 11, 13).toLocaleDateString(undefined, { weekday: "short" }),
  );
  assert.equal(
    formatWhen(new Date(2026, 10, 2, 12, 0).toISOString(), now),
    new Date(2026, 10, 2).toLocaleDateString(undefined, { day: "numeric", month: "short" }),
  );
  assert.equal(formatWhen("not a date", now), "");
});
