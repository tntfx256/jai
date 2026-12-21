import { DatabaseSync } from "node:sqlite";
import path from "node:path";

/** pnpm 12's v11 store indexes the verified tarball using MessagePack records. We only decode
 * the data-only record/string/number/container types used by that format. Unknown encodings,
 * oversized structures, duplicate keys and trailing data fail closed. */
export function decodePnpmIndex(bytes) {
  const data = Buffer.from(bytes);
  if (data.length > 32 * 1024 * 1024) throw Error("Oversized pnpm store index");
  let offset = 0;
  const records = new Map();
  function take(length) {
    if (length < 0 || offset + length > data.length) throw Error("Truncated pnpm store index");
    const result = data.subarray(offset, offset + length);
    offset += length;
    return result;
  }
  const number = (length) => take(length).readUIntBE(0, length);
  const text = (length) => new TextDecoder("utf-8", { fatal: true }).decode(take(length));
  function container(length, depth, map) {
    if (length > 100_000) throw Error("Oversized pnpm store index container");
    if (!map) return Array.from({ length }, () => read(depth + 1));
    const result = Object.create(null);
    for (let i = 0; i < length; i++) {
      const key = read(depth + 1);
      if (typeof key !== "string" || Object.hasOwn(result, key))
        throw Error("Invalid pnpm index key");
      result[key] = read(depth + 1);
    }
    return result;
  }
  function record(keys, depth) {
    const result = Object.create(null);
    for (const key of keys) result[key] = read(depth + 1);
    return result;
  }
  function read(depth = 0) {
    if (depth > 64) throw Error("pnpm store index nesting limit exceeded");
    const type = number(1);
    if (records.has(type)) return record(records.get(type), depth);
    if (type < 0x80) return type;
    if (type >= 0xe0) return type - 256;
    if (type >= 0xa0 && type < 0xc0) return text(type & 31);
    if (type >= 0x90 && type < 0xa0) return container(type & 15, depth, false);
    if (type >= 0x80 && type < 0x90) return container(type & 15, depth, true);
    switch (type) {
      case 0xc0:
        return null;
      case 0xc2:
        return false;
      case 0xc3:
        return true;
      case 0xca:
        return take(4).readFloatBE(0);
      case 0xcb:
        return take(8).readDoubleBE(0);
      case 0xcc:
        return number(1);
      case 0xcd:
        return number(2);
      case 0xce:
        return number(4);
      case 0xcf:
        return Number(take(8).readBigUInt64BE(0));
      case 0xd0:
        return take(1).readInt8(0);
      case 0xd1:
        return take(2).readInt16BE(0);
      case 0xd2:
        return take(4).readInt32BE(0);
      case 0xd3:
        return Number(take(8).readBigInt64BE(0));
      case 0xd9:
        return text(number(1));
      case 0xda:
        return text(number(2));
      case 0xdb:
        return text(number(4));
      case 0xdc:
        return container(number(2), depth, false);
      case 0xdd:
        return container(number(4), depth, false);
      case 0xde:
        return container(number(2), depth, true);
      case 0xdf:
        return container(number(4), depth, true);
      case 0xd4: {
        if (number(1) !== 0x72) break;
        const id = number(1);
        const keys = read(depth + 1);
        if (
          id < 0x40 ||
          id >= 0x80 ||
          !Array.isArray(keys) ||
          keys.some((key) => typeof key !== "string") ||
          new Set(keys).size !== keys.length ||
          records.has(id)
        )
          throw Error("Invalid pnpm store record structure");
        records.set(id, keys);
        return record(keys, depth);
      }
    }
    throw Error(`Unsupported pnpm store index encoding: ${type.toString(16)}`);
  }
  const result = read();
  if (offset !== data.length) throw Error("Trailing pnpm store index data");
  return result;
}

/** Look up the exact package integrity/name/version key. The index is created by pnpm when it
 * verifies and unpacks the locked tarball; never use the mutable installed directory as its own
 * file inventory. This reader deliberately supports only the pinned pnpm store layout. */
export function readPnpmPackageIndex(store, { name, version, integrity }) {
  if (path.basename(store) !== "v11") throw Error("Unsupported pnpm store layout (expected v11)");
  const database = new DatabaseSync(path.join(store, "index.db"), { readOnly: true });
  try {
    const key = `${integrity}\t${name}@${version}`;
    const row = database.prepare("SELECT data FROM package_index WHERE key = ?").get(key);
    if (!row) throw Error(`Missing pnpm tarball index: ${name}@${version}`);
    const index = decodePnpmIndex(row.data);
    if (
      index?.algo !== "sha512" ||
      index.manifest?.name !== name ||
      index.manifest?.version !== version ||
      !index.files ||
      typeof index.files !== "object" ||
      Array.isArray(index.files)
    )
      throw Error(`Invalid pnpm tarball index identity: ${name}@${version}`);
    return index.files;
  } finally {
    database.close();
  }
}
