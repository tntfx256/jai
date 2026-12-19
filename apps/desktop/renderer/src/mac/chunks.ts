import * as pdfInline from "./chunks/pdf";
import * as codemirrorInline from "./chunks/codemirror";
import * as xtermInline from "./chunks/xterm";

declare const __JAI_SPLIT__: boolean | undefined;

export type ChunkMap = {
  pdf: typeof pdfInline;
  codemirror: typeof codemirrorInline;
  xterm: typeof xtermInline;
};

export type ChunkName = keyof ChunkMap;

type ChunkRegistry = Partial<ChunkMap>;

const registry = (): ChunkRegistry => {
  const host = globalThis as { __jaiChunks?: ChunkRegistry };
  return (host.__jaiChunks ??= {});
};

const pending = new Map<ChunkName, Promise<unknown>>();

const inlineChunks = (): ChunkMap => ({
  pdf: pdfInline,
  codemirror: codemirrorInline,
  xterm: xtermInline,
});

const isSplit = () => typeof __JAI_SPLIT__ !== "undefined" && __JAI_SPLIT__;

/** Returns an already-loaded chunk synchronously, or undefined if it has not been loaded yet. */
export function peekChunk<K extends ChunkName>(name: K): ChunkMap[K] | undefined {
  if (!isSplit()) return inlineChunks()[name];
  return registry()[name];
}

/**
 * Loads a heavy pane-only chunk on demand. In the shipped Electron renderer (`__JAI_SPLIT__ === true`), loads a classic
 * `<script src="chunks/<name>.js">` (safe over `file://` under `script-src 'self'`). In single-file builds (the design preview
 * and tests), returns the inline module directly.
 */
export function loadChunk<K extends ChunkName>(name: K): Promise<ChunkMap[K]> {
  if (!isSplit()) return Promise.resolve(inlineChunks()[name]);
  const loaded = registry()[name];
  if (loaded) return Promise.resolve(loaded);
  const inFlight = pending.get(name);
  if (inFlight) return inFlight as Promise<ChunkMap[K]>;
  const promise = new Promise<ChunkMap[K]>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = `chunks/${name}.js`;
    script.async = true;
    script.onload = () => {
      script.remove();
      pending.delete(name);
      const mod = registry()[name];
      if (mod) resolve(mod);
      else reject(new Error(`Chunk "${name}" loaded without registering exports.`));
    };
    script.onerror = () => {
      script.remove();
      pending.delete(name);
      reject(new Error(`Failed to load chunk "${name}".`));
    };
    document.head.appendChild(script);
  });
  pending.set(name, promise);
  return promise;
}
