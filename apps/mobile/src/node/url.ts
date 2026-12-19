// Lenient where Node throws for a URL that is not `file:`: a Worker's own `import.meta.url` is `capacitor://localhost/worker.js` or
// `https://localhost/worker.js`, and modules that make a path from it when they load must not stop the engine from starting.
export const fileURLToPath = (url: string | URL): string =>
  decodeURIComponent(new URL(url).pathname);
export const pathToFileURL = (path: string): URL => new URL(`file://${encodeURI(path)}`);
export default { fileURLToPath, pathToFileURL };
