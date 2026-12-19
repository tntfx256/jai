import { test } from "node:test";
import assert from "node:assert/strict";
import { createCanvasConvert } from "../src/native/canvas-convert.ts";

// A fake canvas that records what is drawn: the real one is run on the devices (the self-test, P2).
function deps({ bitmap = { width: 3000, height: 2000 }, blobType = null, fail = false } = {}) {
  const log = { canvases: [], fills: [], draws: [], blobs: [], closed: 0 };
  return {
    log,
    deps: {
      createImageBitmap: async () => {
        if (fail) throw new Error("undecodable");
        return { ...bitmap, close: () => log.closed++ };
      },
      OffscreenCanvas: class {
        constructor(width, height) {
          log.canvases.push([width, height]);
        }
        getContext() {
          return {
            set fillStyle(v) {
              log.fills.push(v);
            },
            fillRect: (...args) => log.fills.push(args),
            drawImage: (_, ...args) => log.draws.push(args),
          };
        }
        async convertToBlob(options) {
          log.blobs.push(options);
          return new Blob([new Uint8Array([1, 2, 3])], { type: blobType ?? options.type });
        }
      },
    },
  };
}
const request = (extra) => ({
  bytes: new Uint8Array([9]),
  mimeType: "image/png",
  to: "image/png",
  ...extra,
});

test("it scales the longest edge down to maxEdge, keeping the proportions, and never enlarges", async () => {
  const big = deps();
  assert.deepEqual(
    [...(await createCanvasConvert(big.deps)(request({ maxEdge: 2048 })))],
    [1, 2, 3],
  );
  assert.deepEqual(big.log.canvases, [[2048, 1365]]);
  assert.equal(big.log.closed, 1);
  const small = deps({ bitmap: { width: 800, height: 600 } });
  await createCanvasConvert(small.deps)(request({ maxEdge: 2048 }));
  assert.deepEqual(small.log.canvases, [[800, 600]]);
  const same = deps();
  await createCanvasConvert(same.deps)(request({}));
  assert.deepEqual(same.log.canvases, [[3000, 2000]]);
});

test("a JPEG is filled white first and takes the quality as 0 to 1; a PNG is not filled", async () => {
  const jpeg = deps();
  await createCanvasConvert(jpeg.deps)(request({ to: "image/jpeg", quality: 82 }));
  assert.deepEqual(jpeg.log.fills.slice(0, 2), ["#ffffff", [0, 0, 3000, 2000]]);
  assert.deepEqual(jpeg.log.blobs, [{ type: "image/jpeg", quality: 0.82 }]);
  const png = deps();
  await createCanvasConvert(png.deps)(request({ quality: 82 }));
  assert.deepEqual(png.log.fills, []);
  assert.deepEqual(png.log.blobs, [{ type: "image/png" }]);
});

test("a canvas that cannot make the kind, or a picture it cannot read, gives null", async () => {
  assert.equal(
    await createCanvasConvert(deps({ blobType: "image/png" }).deps)(request({ to: "image/jpeg" })),
    null,
  );
  const broken = deps({ fail: true });
  assert.equal(await createCanvasConvert(broken.deps)(request({})), null);
});
