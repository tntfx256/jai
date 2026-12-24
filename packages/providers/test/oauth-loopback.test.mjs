import test from "node:test";
import assert from "node:assert/strict";
import { loopbackRedirect, openLoopback } from "../src/oauth-loopback.ts";

/** A sign-in whose "browser" answers with `answer(state)`: the query of each request it sends to the redirect address. */
function signIn(answer, options = {}) {
  const pages = [];
  let address;
  const result = loopbackRedirect({
    redirectHost: "127.0.0.1",
    path: "/auth/callback",
    mismatch: "mismatch",
    timedOut: "timed out",
    donePage: (done) => `done ${done}`,
    failedPage: "failed",
    authorizeUrl: ({ redirect, state }) => `${redirect}#${state}`,
    complete: async ({ query, verifier, redirect }) => {
      assert.ok(verifier);
      assert.equal(redirect, address);
      return query.get("code");
    },
    openExternal: async (url) => {
      const [redirect, state] = url.split("#");
      address = redirect;
      for (const query of answer?.(state) ?? []) {
        const response = await fetch(`${redirect}?${new URLSearchParams(query)}`);
        pages.push([response.status, await response.text()]);
      }
    },
    ...options,
  });
  return { result, pages, address: () => address };
}

test("the query comes back once its state matches, and the server then closes", async () => {
  const run = signIn((state) => [{ state, code: "c" }]);
  assert.equal(await run.result, "c");
  assert.deepEqual(run.pages, [[200, "done c"]]);
  await assert.rejects(fetch(run.address()));
});

test("a state that doesn't match, or is missing, fails the sign-in before the query is read", async () => {
  for (const query of [{ state: "forged", code: "c" }, { code: "c" }]) {
    let completed = false;
    const run = signIn(() => [query], { complete: async () => (completed = true) });
    await assert.rejects(run.result, { message: "mismatch" });
    assert.deepEqual(run.pages, [[400, "failed"]]);
    assert.equal(completed, false);
  }
});

test("a request without a state can be turned away while the wait goes on", async () => {
  const run = signIn((state) => [{ code: "stray" }, { state, code: "c" }], {
    ignoreWithoutState: true,
  });
  assert.equal(await run.result, "c");
  assert.deepEqual(
    run.pages.map(([status]) => status),
    [404, 200],
  );
});

test("an abort, before or during the wait, rejects with AbortError", async () => {
  await assert.rejects(signIn(null, { signal: AbortSignal.abort() }).result, {
    name: "AbortError",
  });
  const controller = new AbortController();
  const run = signIn(
    () => {
      setImmediate(() => controller.abort());
      return [];
    },
    { signal: controller.signal },
  );
  await assert.rejects(run.result, { name: "AbortError" });
  await assert.rejects(fetch(run.address()));
});

test("no answer in time fails with the caller's words, and no browser is its own error", async () => {
  await assert.rejects(signIn(null, { timeoutMs: 20 }).result, { message: "timed out" });
  await assert.rejects(signIn(null, { openExternal: undefined }).result, /browser is unavailable/);
});

test("cancellation bounds the wait for a browser opener that never returns", async () => {
  let started;
  const opened = new Promise((resolve) => (started = resolve));
  const controller = new AbortController();
  const run = signIn(null, {
    signal: controller.signal,
    openExternal: () => {
      started();
      return new Promise(() => {});
    },
  });
  await opened;
  controller.abort();
  await assert.rejects(run.result, { name: "AbortError" });
});

test("the sign-in deadline aborts an exchange already in progress", async () => {
  let exchanging, finish;
  const exchanged = new Promise((resolve) => (exchanging = resolve));
  const completed = new Promise((resolve) => (finish = resolve));
  const run = signIn((state) => [{ state, code: "slow" }], {
    timeoutMs: 60,
    complete: async (_query, signal) => {
      exchanging(signal);
      await completed;
      return "too late";
    },
  });
  const signal = await exchanged;
  await assert.rejects(run.result, /timed out/);
  assert.equal(signal.aborted, true);
  finish();
});

test("a listener nobody waits for closes when its time is over or it is cancelled", async () => {
  const listener = (options) =>
    openLoopback({
      redirectHost: "127.0.0.1",
      path: "",
      mismatch: "mismatch",
      timedOut: "timed out",
      donePage: () => "done",
      failedPage: "failed",
      complete: async () => true,
      ...options,
    });
  const over = ({ signal }) =>
    signal.aborted || new Promise((resolve) => signal.addEventListener("abort", resolve));
  const late = await listener({ timeoutMs: 20 });
  await over(late);
  await assert.rejects(fetch(late.redirect));
  await assert.rejects(
    late.visit(() => assert.fail("opened")),
    { message: "timed out" },
  );
  const controller = new AbortController();
  const cancelled = await listener({ signal: controller.signal });
  controller.abort();
  await assert.rejects(fetch(cancelled.redirect));
  await assert.rejects(
    cancelled.visit(() => assert.fail("opened")),
    { name: "AbortError" },
  );
});
