import test from "node:test";
import assert from "node:assert/strict";
import {
  configureMedia,
  convertGifToPng,
  fitImage,
  MEDIA_LIMITS,
  normalizeImageBuffer,
  TOOL_IMAGE_LIMITS,
} from "../../plugin-api/src/media.ts";

// A picture is made by a converter the host gives (a phone draws it on a canvas) instead of /usr/bin/sips, with no temporary file and
// no platform check. Without one, the Mac's way is unchanged: the tests of it are in media.test.mjs and view-image.test.mjs.

function png(width, height, pad = 0) {
  const head = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0);
  head.writeUInt32BE(13, 8);
  head.write("IHDR", 12, "ascii");
  head.writeUInt32BE(width, 16);
  head.writeUInt32BE(height, 20);
  return Buffer.concat([head, Buffer.alloc(pad)]);
}
function gif(width, height) {
  const out = Buffer.alloc(13);
  out.write("GIF89a", 0, "ascii");
  out.writeUInt16LE(width, 6);
  out.writeUInt16LE(height, 8);
  return out;
}

test("fitImage uses the host's converter, PNG then JPEG at each edge in turn, on any platform", async () => {
  const requests = [];
  const answers = {
    "image/png@2048": png(2048, 1365, TOOL_IMAGE_LIMITS.maxBytes + 1), // too large to send
    "image/jpeg@2048": null, // this canvas cannot make a JPEG that big
    "image/png@1600": png(1600, 1067),
  };
  const fitted = await fitImage(gif(3000, 2000), {
    platform: "linux",
    convert: async (request) => {
      requests.push(request);
      return answers[`${request.to}@${request.maxEdge}`] ?? null;
    },
  });
  assert.equal(fitted.mimeType, "image/png");
  assert.equal(fitted.width, 1600);
  assert.equal(fitted.originalWidth, 3000);
  assert.deepEqual(
    requests.map(({ to, maxEdge }) => `${to}@${maxEdge}`),
    ["image/png@2048", "image/jpeg@2048", "image/png@1600"],
  );
  assert.equal(requests[0].mimeType, "image/gif");
});

test("fitImage: a converter that cannot, or that fails, says the picture could not be converted", async () => {
  for (const convert of [async () => null, async () => Promise.reject(new Error("no canvas"))])
    await assert.rejects(fitImage(gif(3000, 2000), { convert }), /could not be converted/);
});

test("normalizeImageBuffer downscales through the converter, and asks for the longest edge", async () => {
  const requests = [];
  const made = await normalizeImageBuffer(png(3840, 2160), "image/png", {
    platform: "linux",
    convert: async (request) => {
      requests.push(request);
      return png(2048, 1152);
    },
  });
  assert.equal(made.downscaled, true);
  assert.equal(made.width, 2048);
  assert.equal(requests[0].maxEdge, MEDIA_LIMITS.maxImageDimension);
  assert.equal(requests[0].to, "image/png");
});

test("normalizeImageBuffer: a picture that is fine goes as it is, without asking the converter", async () => {
  const fine = png(800, 600);
  const made = await normalizeImageBuffer(fine, "image/png", {
    convert: async () => assert.fail("not asked"),
  });
  assert.equal(made.downscaled, false);
});

test("convertGifToPng through the converter, and a result that is not a PNG is refused", async () => {
  const done = await convertGifToPng(gif(8, 8), { convert: async () => png(8, 8) });
  assert.equal(done.subarray(1, 4).toString("latin1"), "PNG");
  await assert.rejects(
    convertGifToPng(gif(8, 8), { convert: async () => Buffer.from("nope") }),
    /not a valid PNG/,
  );
  await assert.rejects(
    convertGifToPng(gif(8, 8), { convert: async () => null }),
    /Failed to convert/,
  );
});

test("configureMedia sets the converter for every call, and unsets it", async () => {
  configureMedia({ convert: async () => png(8, 8) });
  try {
    const done = await convertGifToPng(gif(8, 8), { platform: "linux" });
    assert.equal(done.length, png(8, 8).length);
  } finally {
    configureMedia({});
  }
  await assert.rejects(convertGifToPng(gif(8, 8), { platform: "linux" }), /requires macOS sips/);
});

test("a converter that throws at once, or hands back what is not a picture, is a conversion that failed", async () => {
  const throwing = () => {
    throw new Error("no canvas");
  };
  await assert.rejects(convertGifToPng(gif(8, 8), { convert: throwing }), /Failed to convert/);
  await assert.rejects(fitImage(gif(3000, 2000), { convert: throwing }), /could not be converted/);
  const junk = async () => Buffer.from("not an image");
  // Only its pixels are over the limit, so a failed conversion leaves the picture as it was.
  const same = await normalizeImageBuffer(png(3840, 2160), "image/png", { convert: throwing });
  assert.equal(same.downscaled, false);
  const kept = await normalizeImageBuffer(png(3840, 2160), "image/png", { convert: junk });
  assert.equal(kept.downscaled, false, "junk is not a downscaled picture");
});
