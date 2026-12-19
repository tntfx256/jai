import { test } from "node:test";
import assert from "node:assert/strict";
import { createNativeFetch } from "../src/native/fetch.ts";

// A fake of the plugin: records calls, and plays back the events a native fetch would send.
function fake(script) {
  const handlers = new Map();
  const calls = [];
  const native = {
    on: (name, handler) => handlers.set(name, handler),
    call: async (method, args) => {
      calls.push([method, args]);
      if (method === "fetchStart")
        setTimeout(
          () => script(args, (event) => handlers.get("http")({ id: args.id, ...event })),
          0,
        );
      return {};
    },
  };
  return { native, calls };
}
const b64 = (text) => Buffer.from(text).toString("base64");

test("a response streams: the head first, then each chunk as it arrives", async () => {
  const { native, calls } = fake((_, send) => {
    send({ kind: "response", status: 200, headers: { "content-type": "text/plain" } });
    setTimeout(() => send({ kind: "chunk", data: b64("one ") }), 5);
    setTimeout(() => send({ kind: "chunk", data: b64("two") }), 20);
    setTimeout(() => send({ kind: "end" }), 30);
  });
  const nativeFetch = createNativeFetch(native);
  const response = await nativeFetch("https://example.com/x", {
    method: "POST",
    headers: { a: "b" },
    body: new URLSearchParams({ q: "1 2" }),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/plain");
  const seen = [];
  for await (const chunk of response.body) seen.push(Buffer.from(chunk).toString());
  assert.deepEqual(seen, ["one ", "two"], "two chunks, not one buffered body");
  const [, start] = calls[0];
  assert.equal(start.url, "https://example.com/x");
  assert.equal(start.method, "POST");
  assert.equal(start.body, "q=1+2");
  assert.equal(start.headers.a, "b");
  assert.equal(start.strict, false);
});

test("an error before the response rejects; one after it errors the body", async () => {
  const early = createNativeFetch(
    fake((_, send) => send({ kind: "error", message: "offline" })).native,
  );
  await assert.rejects(early("https://example.com"), /offline/);
  const late = createNativeFetch(
    fake((_, send) => {
      send({ kind: "response", status: 200, headers: {} });
      setTimeout(() => send({ kind: "error", message: "reset" }), 5);
    }).native,
  );
  const response = await late("https://example.com");
  await assert.rejects(response.text(), /reset/);
});

test("redirect: 'error' rejects on a 3xx, and 'manual' hands the 3xx back (strict is set for both)", async () => {
  const script = (_, send) => send({ kind: "response", status: 302, headers: { location: "/x" } });
  const one = fake(script);
  await assert.rejects(
    createNativeFetch(one.native)("https://example.com", { redirect: "error" }),
    /Unexpected redirect/,
  );
  assert.equal(one.calls[0][1].strict, true);
  assert.deepEqual(
    one.calls.map(([m]) => m),
    ["fetchStart", "fetchCancel"],
  );
  const two = fake(script);
  const response = await createNativeFetch(two.native)("https://example.com", {
    redirect: "manual",
  });
  assert.equal(response.status, 302);
});

test("an aborted fetch is cancelled natively and rejects; so is a body the reader cancels", async () => {
  const slow = (_, send) => {
    send({ kind: "response", status: 200, headers: {} });
    setTimeout(() => send({ kind: "chunk", data: b64("late") }), 1000).unref();
  };
  const a = fake(slow);
  const controller = new AbortController();
  const response = await createNativeFetch(a.native)("https://example.com", {
    signal: controller.signal,
  });
  controller.abort(new Error("stop"));
  await assert.rejects(response.text(), /stop/);
  assert.ok(a.calls.some(([m]) => m === "fetchCancel"));
  const b = fake(slow);
  const second = await createNativeFetch(b.native)("https://example.com");
  await second.body.cancel();
  assert.ok(b.calls.some(([m]) => m === "fetchCancel"));
  const already = AbortSignal.abort(new Error("already"));
  await assert.rejects(
    createNativeFetch(fake(slow).native)("https://example.com", { signal: already }),
    /already/,
  );
});

test("only a string or form body is taken, and an empty status has no body", async () => {
  const nativeFetch = createNativeFetch(fake(() => {}).native);
  await assert.rejects(nativeFetch("https://example.com", { body: new Uint8Array(2) }), TypeError);
  const none = createNativeFetch(
    fake((_, send) => send({ kind: "response", status: 204, headers: {} })).native,
  );
  const response = await none("https://example.com");
  assert.equal(response.status, 204);
  assert.equal(response.body, null);
});

test("a response the page cannot make (a header Headers refuses) fails the fetch and cancels the native one", async () => {
  const one = fake((_, send) =>
    send({ kind: "response", status: 200, headers: { "x-bad": "\u00e9\u4f60" } }),
  );
  await assert.rejects(createNativeFetch(one.native)("https://example.com"), TypeError);
  assert.ok(one.calls.some(([method]) => method === "fetchCancel"));
});
