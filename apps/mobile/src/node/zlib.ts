const table = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

/** CRC-32 of a buffer or string, as `zlib.crc32`. */
export function crc32(data: string | Uint8Array, seed = 0): number {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  let c = (seed ^ 0xffffffff) >>> 0;
  for (const byte of bytes) c = table[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
export default { crc32 };
