// The page: it starts the Worker (the engine runs there), relays its native calls to the plugin, relays the screens' calls to the host's
// bridge, and shows the log in the self-test. No screens yet (they are P4): the page is empty unless the app was launched for the self-test.
import { JaiNative, nativeEvents } from "@jai/mobile-native";
import { createBridgeClient } from "../host/relay.ts";
import { BOOT_EVENT, type PhoneBoot } from "./boot-state.ts";
import { isScripted } from "./scripted.ts";

const METHODS = new Set([
  "fetchStart",
  "fetchCancel",
  "listen",
  "respond",
  "stopListening",
  "openBrowser",
  "closeBrowser",
  "secretSet",
  "secretGet",
  "secretDelete",
]);

const log = document.getElementById("log")!;
const worker = new Worker("worker.js", { type: "module" });
worker.onmessageerror = () => {
  phone.lost();
  setBoot({ state: "failed", message: "The Worker connection was lost." });
};
worker.onerror = (event) => {
  phone.lost();
  show(`WORKER ERROR ${event.message}`);
  log.hidden = false;
  setBoot({ state: "failed", message: String(event.message) });
};
// What the screens call (src/ui): the bridge client, and the host's start-up state, which the screens follow through an event.
const phone = createBridgeClient((message) => worker.postMessage(message));
(window as any).jaiPhone = phone;
function setBoot(next: PhoneBoot) {
  (window as any).jaiPhoneBoot = next;
  window.dispatchEvent(new Event(BOOT_EVENT));
}
setBoot({ state: "starting" });
worker.onmessage = ({ data }) => {
  if (phone.receive(data)) return;
  if (data.type === "log") show(data.text);
  else if (data.type === "ready") setBoot({ state: "ready" });
  else if (data.type === "failed") {
    phone.lost();
    show(`HOST FAILED ${data.message}`);
    setBoot({ state: "failed", message: String(data.message) });
  } else if (data.type === "native") {
    const run = METHODS.has(data.method)
      ? (JaiNative as any)[data.method](data.args)
      : Promise.reject(new Error(`no such native method: ${data.method}`));
    run.then(
      (result: unknown) => worker.postMessage({ type: "nativeResult", call: data.call, result }),
      (error: any) =>
        worker.postMessage({
          type: "nativeResult",
          call: data.call,
          error: String(error?.message ?? error),
        }),
    );
  }
};

// The device log gets the self-test's lines (so a run can be read without a screen); nothing else is written there.
let selfTest = false;
function show(text: string) {
  log.append(`${text}\n`);
  if (selfTest) void JaiNative.log({ text });
}

for (const name of nativeEvents)
  await (JaiNative as any).addListener(name, (ev: unknown) =>
    worker.postMessage({ type: "nativeEvent", name, ev }),
  );
const { selftest } = await JaiNative.flags();
// The flag is a string: a self-test's name, or "scripted" (a debug build's screens over a scripted provider and a database of their own).
// Anything else non-empty is a self-test, which shows its log and no screens.
// The engine starts at once: the screens' bundle loads while it does.
worker.postMessage({
  type: "boot",
  selftest,
  system: navigator.userAgent,
  language: navigator.language,
});
if (selftest && !isScripted(selftest)) {
  selfTest = true;
  log.hidden = false;
} else {
  // Not a literal, so the bundler leaves it: the screens are their own bundle (ui.js). If it cannot load, the page says it could not start.
  const screens = "./ui.js";
  await import(/* @vite-ignore */ screens).catch((error) => {
    show(`SCREENS FAILED ${error?.message ?? error}`);
    log.hidden = false;
    setBoot({ state: "failed", message: String(error?.message ?? error) });
  });
}
