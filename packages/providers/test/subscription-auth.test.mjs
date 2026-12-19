import { test } from "node:test";
import assert from "node:assert/strict";
import { createSubscriptionAuth } from "../src/subscription-auth.ts";

test("ChatGPT sign-in targets the selected account, prevents concurrent attempts and cancels", async () => {
  const auth = createSubscriptionAuth({
    chatgptAccounts: {
      signIn: async (profileId, signal) => {
        assert.equal(profileId, "selected-account");
        assert.equal(signal.aborted, false);
        await new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
        );
      },
    },
  });
  const result = assert.rejects(auth.signIn("codex", "selected-account"), /cancelled/i);
  await assert.rejects(auth.signIn("codex", "selected-account"), /already has a sign-in/);
  auth.cancelSignIns();
  await result;
});

test("ChatGPT sign-in times out and permits a later attempt", async () => {
  let calls = 0;
  const auth = createSubscriptionAuth({
    timeoutMs: 10,
    chatgptAccounts: {
      signIn: async (_profile, signal) => {
        calls++;
        if (calls === 1)
          await new Promise((_, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
          );
      },
    },
  });
  // Keep the event loop alive because AbortSignal.timeout uses an unrefed timer.
  const keepAlive = setTimeout(() => {}, 1000);
  try {
    await assert.rejects(auth.signIn("codex"), /timed out/);
  } finally {
    clearTimeout(keepAlive);
  }
  await auth.signIn("codex");
  assert.equal(calls, 2);
});

test("ChatGPT sign-in uses the selected JAI account and can be cancelled", async () => {
  const auth = createSubscriptionAuth({
    chatgptAccounts: {
      signIn: async (accountId, signal) => {
        assert.equal(accountId, "registered-account");
        assert.equal(signal.aborted, false);
        await new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
        );
      },
    },
  });
  const result = assert.rejects(auth.signIn("codex", "registered-account"), /cancelled/i);
  auth.cancelSignIns();
  await result;
});
