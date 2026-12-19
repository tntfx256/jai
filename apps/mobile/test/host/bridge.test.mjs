// The bridge's three lists agree: the methods typed in bridge.ts, the handlers the host has, and the names `window.jai` has on the Mac
// (apps/desktop/src/preload.cts). A method with a type and no handler, a handler with no type, or a name the Mac does not have (so the
// two could drift apart unseen) fails here. Not here on purpose: the Mac's browser, terminal, screen, dictation, permissions, files and
// paths, schedules, agents inspector, notifications; `planner.open` (it makes the Planner's own chat) and `planner.write` (the user's own
// writes, a later step).
import { test } from "node:test";
import assert from "node:assert/strict";
import { PHONE_BRIDGE_METHODS, bridgeMethodNames } from "../../src/host/bridge.ts";
import { makeHost } from "./helpers.mjs";

/** The names in a block of `name:` lines at one indent, with one level of `name: {` blocks inside. */
function names(text, from, indent) {
  const found = [];
  let group = null;
  for (const line of text.slice(from).split("\n")) {
    const top = new RegExp(`^${" ".repeat(indent)}(\\w+)(?:: \\{|[:(])`).exec(line);
    const nested = new RegExp(`^${" ".repeat(indent + 2)}(\\w+)[:(]`).exec(line);
    if (top) {
      group = new RegExp(`^${" ".repeat(indent)}\\w+: \\{$`).test(line) ? top[1] : null;
      if (!group) found.push(top[1]);
    } else if (group && nested) found.push(`${group}.${nested[1]}`);
    else if (/^[})]/.test(line)) break;
  }
  return found;
}

test("the typed methods, the host's handlers and the Mac's names are one list, less what the phone leaves out", async () => {
  const typed = names(
    phoneRepoText.bridge,
    phoneRepoText.bridge.indexOf("export interface PhoneBridge"),
    2,
  ).sort();
  const preload = phoneRepoText.preload;
  const mac = names(preload, preload.indexOf('exposeInMainWorld("jai", {'), 2);
  const { host, bridge } = await makeHost();
  const handled = bridgeMethodNames(bridge).sort();
  await host.close();

  assert.ok(typed.length >= 55, `only ${typed.length} typed methods were read`);
  assert.deepEqual(handled, typed, "a handler has no type, or a type has no handler");
  assert.deepEqual([...PHONE_BRIDGE_METHODS].sort(), typed, "Worker allowlist and contract differ");
  assert.equal(new Set(PHONE_BRIDGE_METHODS).size, PHONE_BRIDGE_METHODS.length);
  // A phone-only method is listed here, with the reason. Every other name is one the Mac's window has.
  const phoneOnly = [
    "chatPreviews", // the phone's Chats list shows each chat's last words; the Mac's sidebar does not
    "cancelSignIn", // the Mac's sign-in closes with its browser window; the phone's sheet has a Cancel
    "eraseAll", // erase all data on this phone: the Mac's data is the Mac's folder
  ];
  assert.deepEqual(
    typed.filter((name) => !mac.includes(name) && !phoneOnly.includes(name)),
    [],
  );
  for (const left of ["planner.open", "planner.write", "stopTurn"])
    assert.ok(!typed.includes(left));
  // The Mac's own names for what the phone has not: none of them is in the bridge.
  for (const name of mac.filter((n) =>
    /^(browser|term|screen|dictation|permissions|schedules|reminders)/.test(n),
  ))
    assert.ok(!typed.includes(name), name);
});
