// Pictures made smaller or of another kind on a phone, on a canvas (a Worker has OffscreenCanvas): the converter `media.ts` takes
// where the Mac uses sips. Never enlarges; a JPEG has what was transparent in white; a GIF gives its first frame.
import type { ImageConvert } from "@jai/plugin-api/media";

interface Bitmap {
  width: number;
  height: number;
  close?(): void;
}
interface Canvas {
  getContext(type: "2d"): any;
  convertToBlob(options: { type: string; quality?: number }): Promise<Blob>;
}
export interface CanvasDeps {
  createImageBitmap(blob: Blob): Promise<Bitmap>;
  OffscreenCanvas: new (width: number, height: number) => Canvas;
}

const globals = (): CanvasDeps => ({
  createImageBitmap: (blob) => globalThis.createImageBitmap(blob),
  OffscreenCanvas: globalThis.OffscreenCanvas as unknown as CanvasDeps["OffscreenCanvas"],
});

export function createCanvasConvert(deps?: CanvasDeps): ImageConvert {
  return async ({ bytes, mimeType, to, quality, maxEdge }) => {
    const { createImageBitmap, OffscreenCanvas } = deps ?? globals();
    let bitmap: Bitmap | undefined;
    try {
      bitmap = await createImageBitmap(new Blob([bytes as BlobPart], { type: mimeType }));
      const longest = Math.max(bitmap.width, bitmap.height);
      const scale = maxEdge && longest > maxEdge ? maxEdge / longest : 1;
      const width = Math.max(1, Math.round(bitmap.width * scale));
      const height = Math.max(1, Math.round(bitmap.height * scale));
      const canvas = new OffscreenCanvas(width, height);
      const context = canvas.getContext("2d");
      if (!context) return null;
      context.imageSmoothingQuality = "high";
      if (to === "image/jpeg") {
        context.fillStyle = "#ffffff";
        context.fillRect(0, 0, width, height);
      }
      context.drawImage(bitmap, 0, 0, width, height);
      const blob = await canvas.convertToBlob({
        type: to,
        ...(to === "image/jpeg" && quality != null ? { quality: quality / 100 } : {}),
      });
      // A canvas that cannot make the asked kind makes a PNG: that is not what was asked for.
      if (blob.type !== to) return null;
      return new Uint8Array(await blob.arrayBuffer());
    } catch {
      return null;
    } finally {
      bitmap?.close?.();
    }
  };
}
