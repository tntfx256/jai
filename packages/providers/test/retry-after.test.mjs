import test from "node:test";
import assert from "node:assert/strict";
import { limitMetadata, retryAfterTime } from "../src/native-tools.ts";

const now = 1_700_000_000;

test("Retry-After is delay seconds or an HTTP date, ahead of now and within a year", () => {
  assert.equal(retryAfterTime("30", now), now + 30);
  assert.equal(retryAfterTime(" 1.5 ", now), now + 1.5);
  assert.equal(retryAfterTime(new Date((now + 60) * 1000).toUTCString(), now), now + 60);
  for (const raw of [undefined, null, "", "  ", "invalid", "0", "-5", "99999999999"])
    assert.equal(retryAfterTime(raw, now), undefined, String(raw));
  assert.equal(retryAfterTime(new Date((now - 60) * 1000).toUTCString(), now), undefined);
});

test("limit metadata carries the header's time as retryAt, and nothing when it names none", () => {
  const at = (value) =>
    limitMetadata(429, "http", new Headers({ "retry-after": value }), () => now * 1000).retryAt;
  assert.equal(at("30"), now + 30);
  assert.equal(at("invalid"), undefined);
  assert.equal(limitMetadata(429, "http", undefined, () => now * 1000).retryAt, undefined);
});
