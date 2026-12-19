// A phone starts no programs. Whatever reaches these says so, in words the tool's reader can use.
const refuse = (name: string) => () => {
  throw new Error(`Not on this device (child_process.${name}).`);
};
export const spawn = refuse("spawn");
export const execFile = refuse("execFile");
export const exec = refuse("exec");
export default { spawn, execFile, exec };
