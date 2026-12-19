import { crc32, deflateSync } from "node:zlib";

const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
};

/** A real PNG of the given size. `pixel(x, y)` gives [r, g, b, a]. */
export function png(width, height, pixel = () => [200, 60, 20, 255]) {
  const raw = Buffer.alloc(height * (width * 4 + 1));
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) raw.set(pixel(x, y), y * (width * 4 + 1) + 1 + x * 4);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw, { level: 1 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Noise that repeats from run to run, in squares of `grain` pixels: the larger the grain, the smaller its JPEG. */
export function noise(grain = 1, spread = 256) {
  return (x, y) => {
    const n = Math.imul(
      (Math.floor(x / grain) * 73_856_093) ^ (Math.floor(y / grain) * 19_349_663),
      2_654_435_761,
    );
    return [(n >>> 24) % spread, (n >>> 16) % spread, (n >>> 8) % spread, 255];
  };
}
