// No file system on the phone: the engine's file roots are off (`null`) and the accounts' files go through `fs/promises`. Every call here
// is recorded, then behaves as "nothing there", so a test can name what was touched.
export const fsCalls = new Map<string, number>();
const note = (name: string) => fsCalls.set(name, (fsCalls.get(name) ?? 0) + 1);
const missing = (name: string) =>
  Object.assign(new Error(`ENOENT: no file system on this device (${name})`), { code: "ENOENT" });
const sync = (name: string) => () => {
  note(name);
  throw missing(name);
};
export const existsSync = () => (note("existsSync"), false);
export const readFileSync = sync("readFileSync");
export const writeFileSync = sync("writeFileSync");
export const mkdirSync = sync("mkdirSync");
export const mkdtempSync = sync("mkdtempSync");
export const renameSync = sync("renameSync");
export const rmSync = sync("rmSync");
export const rmdirSync = sync("rmdirSync");
export const unlinkSync = sync("unlinkSync");
export const statSync = sync("statSync");
export const lstatSync = sync("lstatSync");
export const fstatSync = sync("fstatSync");
export const realpathSync = sync("realpathSync");
export const readdirSync = sync("readdirSync");
export const openSync = sync("openSync");
export const closeSync = sync("closeSync");
export const readSync = sync("readSync");
export const writeSync = sync("writeSync");
export const chmodSync = sync("chmodSync");
export const linkSync = sync("linkSync");
export const constants = {
  O_RDONLY: 0,
  O_WRONLY: 1,
  O_RDWR: 2,
  O_CREAT: 512,
  O_EXCL: 2048,
  O_NOFOLLOW: 256,
  F_OK: 0,
  R_OK: 4,
  W_OK: 2,
  X_OK: 1,
};
import promises from "./fs-promises.ts";
export { promises };
export default {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  rmdirSync,
  unlinkSync,
  statSync,
  lstatSync,
  fstatSync,
  realpathSync,
  readdirSync,
  openSync,
  closeSync,
  readSync,
  writeSync,
  chmodSync,
  linkSync,
  constants,
  promises,
};
