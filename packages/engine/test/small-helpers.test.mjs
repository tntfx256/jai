import test from "node:test";
import assert from "node:assert/strict";
import { isWithin } from "../src/is-within.ts";
import { argumentObject } from "../src/tools/arguments.ts";

test("a path is within a folder when it is the folder or under it, not beside or above it", () => {
  for (const target of ["/a/b", "/a/b/c", "/a/b/..c"]) assert.ok(isWithin("/a/b", target), target);
  for (const target of ["/a", "/a/bc", "/a/b/../c", "/"])
    assert.ok(!isWithin("/a/b", target), target);
});

test("a tool's arguments are an object with only the keys it takes", () => {
  const refuse = (key) => `no ${key}`;
  assert.deepEqual(argumentObject({ a: 1 }, ["a", "b"], refuse), { a: 1 });
  assert.throws(() => argumentObject({ a: 1, c: 2 }, ["a"], refuse), { message: "no c" });
  for (const input of [undefined, null, "a", []])
    assert.throws(() => argumentObject(input, [], refuse), {
      message: "Expected an argument object.",
    });
});
