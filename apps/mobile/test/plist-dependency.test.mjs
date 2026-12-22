import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const capacitor = createRequire(require.resolve("@capacitor/cli/package.json"));
const native = createRequire(capacitor.resolve("native-run/package.json"));
const plist = native("plist");
const { UsbmuxdClient } = native("./dist/ios/lib/client/usbmuxd.js");

test("native-run reads XML and binary iOS pairing records with the patched plist dependency", async () => {
  const certificate = Buffer.from("synthetic certificate");
  const record = { HostID: "fixture", RootCertificate: certificate };
  for (const bytes of [Buffer.from(plist.build(record)), Buffer.from(plist.buildBinary(record))]) {
    // The USB protocol decodes PairRecordData from XML before passing it to native-run.
    const response = plist.parse(plist.build({ PairRecordData: bytes }));
    assert.ok(response.PairRecordData instanceof Uint8Array);
    const client = {
      protocolClient: { sendMessage: async () => response },
    };
    const parsed = await UsbmuxdClient.prototype.readPairRecord.call(client, "fixture-device");
    assert.equal(parsed.HostID, record.HostID);
    assert.deepEqual(Buffer.from(parsed.RootCertificate), certificate);
  }
});

test("Capacitor and simple-plist retain their CommonJS XML parser and builder interfaces", () => {
  const value = { CFBundleIdentifier: "com.example.fixture", Enabled: true, Values: [1, "test"] };
  const direct = capacitor("plist");
  assert.deepEqual(direct.parse(direct.build(value)), value);
  const defaultImport = direct.__esModule ? direct.default : direct;
  assert.deepEqual(defaultImport.parse(defaultImport.build(value)), value);
  const xcode = createRequire(capacitor.resolve("xcode/package.json"));
  const simple = xcode("simple-plist");
  assert.deepEqual(simple.parse(simple.stringify(value)), value);
});
