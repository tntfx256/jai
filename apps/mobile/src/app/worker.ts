// The Worker: the engine and everything it reaches run here (SQLite WebAssembly is synchronous only inside one). On `boot` it starts the
// host and serves its bridge to the page; when the page says the app was launched for the self-test it runs that instead.
import "./polyfills.ts";
import { createWorkerNative } from "./worker-native.ts";
import { selfTest } from "./selftest.ts";
import { initSqlite } from "../node/sqlite.ts";
import { setNative } from "../node/native.ts";
import { describeSystem, deviceParts, type DeviceOptions } from "../host/device.ts";
import { createPhoneHost } from "../host/host.ts";
import { serveBridge } from "../host/relay.ts";
import { SCRIPTED, SCRIPTED_EMPTY, isScripted, scriptedParts, seedScripted } from "./scripted.ts";

// The OAuth clients this build signs in with, built into this file by scripts/bundle.mjs (null, or undefined when the sources run
// unbundled, as in the host's tests). Read here only: the page and the screens are built without them.
declare const __JAI_CLIENTS__: DeviceOptions["clients"] | null;
declare const __JAI_APP_NAME__: string | undefined;
const clients = typeof __JAI_CLIENTS__ !== "undefined" ? __JAI_CLIENTS__ : null;

const post = (message: unknown) => (self as unknown as Worker).postMessage(message);
const native = createWorkerNative(post);
const log = (text: string) => post({ type: "log", text });

let served: ReturnType<typeof serveBridge> | undefined;
async function startHost(boot: { system?: string; language?: string; selftest?: string }) {
  setNative(native);
  // The origin-private file system: chats and settings must outlive the app (without it SQLite is in memory and a restart loses them).
  const relayFixture = boot.selftest === "relay-fixture";
  await initSqlite({ opfs: true, ...(relayFixture ? { pool: "jai-relay-selftest" } : {}) });
  const system = describeSystem(boot.system ?? "");
  const device = deviceParts(native, {
    ...(typeof __JAI_APP_NAME__ !== "undefined" ? { applicationName: __JAI_APP_NAME__ } : {}),
    ...(system ? { system } : {}),
    ...(boot.language ? { language: boot.language } : {}),
    ...(clients ? { clients } : {}),
  });
  const scripted = isScripted(boot.selftest);
  const host = await createPhoneHost(
    relayFixture
      ? scriptedParts(device, SCRIPTED_EMPTY)
      : scripted
        ? scriptedParts(device, boot.selftest)
        : device,
  );
  if (boot.selftest === SCRIPTED) await seedScripted(host.bridge, () => host.engine.whenIdle());
  // Done on the sign-in sheet (iOS) and coming back to the app with no redirect (Android) end the sign-in that waits, whichever provider it is
  // for (the host tracks one); the host leaves one whose redirect has arrived to finish.
  native.on("browserClosed", () => void host.bridge.cancelSignIn("codex").catch(() => {}));
  served = serveBridge(host.bridge, post, host.snapshot);
  host.onChange(served.change);
  post({ type: "ready" });
}

self.onmessage = ({ data }) => {
  if (
    data.type === "boot" &&
    data.selftest &&
    data.selftest !== "relay-fixture" &&
    !isScripted(data.selftest)
  )
    void selfTest(String(data.selftest), native, log).catch((error) =>
      log(`FAIL self-test: ${error.message}`),
    );
  else if (data.type === "boot")
    void startHost(data).catch((error) =>
      post({ type: "failed", message: String(error?.message ?? error) }),
    );
  else if (["bridge", "bridgeHello", "bridgeSnapshot"].includes(data.type) && !served)
    post({ type: "bridgeResult", id: data.id, error: { message: "The engine has not started." } });
  else if (!served?.receive(data)) native.receive(data);
};
