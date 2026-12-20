import assert from "node:assert/strict";
import test from "node:test";
import { createTransport } from "../src/provider-transport.ts";

const route = { id: "example:old", provider: "example", model: "old", identity: "a" };

test("replacing a verified provider invalidates pending discovery and old cooldowns", async () => {
  let release;
  let started;
  const waiting = new Promise((resolve) => {
    started = resolve;
  });
  const old = {
    ids: ["example"],
    routes: async () => {
      started();
      return new Promise((resolve) => {
        release = () => resolve([route]);
      });
    },
    run: async () => "old",
  };
  const nextRoute = { ...route, id: "example:new", model: "new" };
  const next = { ids: ["example"], routes: async () => [nextRoute], run: async () => "new" };
  const transport = createTransport({ providers: [old] });
  const discovery = transport.routes();
  await waiting;
  transport.replaceProviders([next]);
  release();
  assert.deepEqual(await discovery, [nextRoute]);
  assert.deepEqual(await transport.routes(), [nextRoute]);
  assert.throws(() => transport.replaceProviders([next, old]), /Conflicting/);
  transport.replaceProviders([]);
  assert.equal(transport.hasProviders(), false);
  assert.deepEqual(await transport.routes(), []);
  await assert.rejects(transport.run({ route, messages: [] }), /Unknown route/);
});
