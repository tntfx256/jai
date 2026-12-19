import test from "node:test";
import assert from "node:assert/strict";
import {
  allowMediaCheck,
  allowMediaRequest,
  installMediaPermission,
} from "../src/media-permission.ts";

// The window session's permission handlers (media-permission.ts): the main page may have the microphone for dictation, nothing may have
// the camera, and every other permission is granted as before.

const page = "file:///Applications/JAI.app/Contents/Resources/app/dist/renderer.html";
const main = { mainFrame: {}, isDestroyed: () => false };

test("the main page may ask for audio only", () => {
  assert.equal(allowMediaRequest(main, { mediaTypes: ["audio"], requestingUrl: page }, main), true);
  for (const [name, contents, details] of [
    ["video", main, { mediaTypes: ["video"], requestingUrl: page }],
    ["audio and video", main, { mediaTypes: ["audio", "video"], requestingUrl: page }],
    ["no types", main, { mediaTypes: [], requestingUrl: page }],
    ["another contents", {}, { mediaTypes: ["audio"], requestingUrl: page }],
    ["a web page", main, { mediaTypes: ["audio"], requestingUrl: "https://example.com" }],
    ["a subframe", main, { mediaTypes: ["audio"], requestingUrl: page, isMainFrame: false }],
  ])
    assert.equal(allowMediaRequest(contents, details, main), false, name);
  assert.equal(
    allowMediaRequest(
      main,
      { mediaTypes: ["audio"], requestingUrl: page },
      {
        isDestroyed: () => true,
      },
    ),
    false,
    "a destroyed window",
  );
  assert.equal(
    allowMediaRequest(main, { mediaTypes: ["audio"], requestingUrl: page }, null),
    false,
  );
});

test("checks refuse video and other pages", () => {
  assert.equal(allowMediaCheck(main, "file:///", { mediaType: "audio" }, main), true);
  assert.equal(allowMediaCheck(main, "file:///", { mediaType: "unknown" }, main), true);
  assert.equal(allowMediaCheck(main, "file:///", { mediaType: "video" }, main), false);
  assert.equal(allowMediaCheck({}, "file:///", { mediaType: "audio" }, main), false);
  assert.equal(allowMediaCheck(main, "https://example.com", { mediaType: "audio" }, main), false);
});

test("installMediaPermission grants other permissions as before and routes media through the rule", () => {
  let request;
  let check;
  installMediaPermission(
    {
      setPermissionRequestHandler: (handler) => (request = handler),
      setPermissionCheckHandler: (handler) => (check = handler),
    },
    () => main,
  );
  const answers = [];
  request(main, "clipboard-sanitized-write", (granted) => answers.push(granted), {});
  request(main, "media", (granted) => answers.push(granted), {
    mediaTypes: ["audio"],
    requestingUrl: page,
  });
  request(main, "media", (granted) => answers.push(granted), {
    mediaTypes: ["video"],
    requestingUrl: page,
  });
  assert.deepEqual(answers, [true, true, false]);
  assert.equal(check(main, "clipboard-read", "file:///", {}), true);
  assert.equal(check(main, "media", "file:///", { mediaType: "video" }), false);
});
