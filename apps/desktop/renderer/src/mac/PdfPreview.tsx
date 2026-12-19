import { useEffect, useRef, useState } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist/types/src/display/api";
import { loadChunk } from "./chunks";

/** pdf.js asks for fonts, CMaps and decoders by name; the page may not fetch, so they come from the main process, which reads the app's own copies. */
class AssetFactory {
  async fetch({ kind, filename }: { kind: string; filename: string }): Promise<Uint8Array> {
    const bytes = await window.jai.pdfAsset(kind, filename);
    if (!bytes)
      throw new Error(`pdf.js asked for ${kind}/${filename}, which the app does not have`);
    return new Uint8Array(bytes);
  }
}

/** A page is drawn at most this many device pixels, whatever the pane's width and the screen's density. */
const maxPixels = 16_000_000;
/** Pages within this distance of the view are drawn; the ones further away are released, so a long document holds a few canvases. */
const nearPx = 900;

type Failure = "password" | "broken";

/** One page: a placeholder of the page's shape until it is near the view, then a canvas drawn at the pane's width. */
function PdfPage({
  doc,
  number,
  count,
  width,
  shape,
  scroller,
}: {
  /** Null while the document is being read: the page keeps its place with its last shape. */
  doc: PDFDocumentProxy | null;
  number: number;
  count: number;
  width: number;
  /** Height over width of the first page: the placeholder of a page not yet drawn. */
  shape: number;
  scroller: HTMLElement | null;
}) {
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [near, setNear] = useState(number === 1);
  const [ratio, setRatio] = useState(shape);
  useEffect(() => {
    const element = box.current;
    if (!element || !scroller) return;
    const watch = new IntersectionObserver(
      (entries) => setNear(entries.some((entry) => entry.isIntersecting)),
      {
        root: scroller,
        rootMargin: `${nearPx}px 0px`,
      },
    );
    watch.observe(element);
    return () => watch.disconnect();
  }, [scroller]);
  useEffect(() => {
    const target = canvas.current;
    if (!doc || !near || !target || width < 10) return;
    let live = true;
    let task: { cancel(): void; promise: Promise<unknown> } | null = null;
    void doc.getPage(number).then(
      (page) => {
        if (!live) return;
        const base = page.getViewport({ scale: 1 });
        const scale = width / base.width;
        const density = Math.min(
          window.devicePixelRatio || 1,
          Math.sqrt(maxPixels / (base.width * scale * base.height * scale)),
        );
        const viewport = page.getViewport({ scale: scale * density });
        target.width = Math.ceil(viewport.width);
        target.height = Math.ceil(viewport.height);
        setRatio(base.height / base.width);
        task = page.render({ canvas: target, viewport });
        task.promise.catch(() => {});
      },
      () => {
        // A page that cannot be read stays an empty sheet.
      },
    );
    return () => {
      live = false;
      task?.cancel();
      // Released: a canvas of no size holds no memory.
      target.width = 0;
      target.height = 0;
    };
  }, [doc, number, width, near]);
  return (
    <figure className="fp-page" ref={box}>
      <div className="fp-sheet fp-sheet-live" style={{ width, height: width * ratio }}>
        <canvas
          ref={canvas}
          aria-label={`Page ${number} of ${count}`}
          role="img"
          style={{ width, height: width * ratio }}
        />
      </div>
      <figcaption>
        Page {number} of {count}
      </figcaption>
    </figure>
  );
}

/**
 * A PDF's pages, drawn one under the other at the pane's width and scrolled. The text is not selectable, links are not followed and nothing in
 * the file runs (no scripting, no eval). The bytes came over IPC; the document is parsed in pdf.js's worker.
 */
export function PdfPreview({
  bytes,
  onFailed,
}: {
  bytes: Uint8Array;
  onFailed: (reason: Failure) => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  // Kept when the document is let go, so that the pages keep their places and so the reader theirs.
  const [count, setCount] = useState(0);
  const [width, setWidth] = useState(0);
  const [shape, setShape] = useState(1.3);
  useEffect(() => {
    let live = true;
    let task: { destroy(): Promise<void> } | null = null;
    const failed = (error: unknown) => {
      if (live)
        onFailed(
          (error as { name?: string })?.name === "PasswordException" ? "password" : "broken",
        );
    };
    void loadChunk("pdf")
      .then((pdfjs) => {
        if (!live) return;
        // The document is destroyed with the view, and while the pane is hidden.
        const loading = pdfjs.getDocument({
          // A copy each time: pdf.js takes the buffer away, and a hidden pane that is shown again reads the document anew.
          data: bytes.slice(),
          BinaryDataFactory: AssetFactory,
          useWorkerFetch: false,
          isEvalSupported: false,
          enableScripting: false,
        } as Parameters<typeof pdfjs.getDocument>[0]);
        task = loading;
        return loading.promise.then(async (loaded) => {
          const first = await loaded.getPage(1);
          if (!live) return;
          const view = first.getViewport({ scale: 1 });
          setShape(view.height / view.width);
          setDoc(loaded);
          setCount(loaded.numPages);
        });
      })
      .catch(failed);
    return () => {
      live = false;
      // Before it is destroyed, so that no page asks it for anything again: a destroyed document throws.
      setDoc(null);
      void task?.destroy();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one document per bytes
  }, [bytes]);
  useEffect(() => {
    const element = scroller.current;
    if (!element) return;
    // A pane that is not on screen has no width: the pages keep theirs, or they would collapse and the reader's place with them.
    const measure = () => {
      if (element.clientWidth) setWidth(Math.max(0, Math.floor(element.clientWidth - 16)));
    };
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(element);
    return () => watch.disconnect();
  }, []);
  return (
    <div className="fp-pdf" role="region" aria-label="PDF pages" tabIndex={0} ref={scroller}>
      {count ? (
        Array.from({ length: count }, (_, index) => (
          <PdfPage
            key={index}
            doc={doc}
            number={index + 1}
            count={count}
            width={width}
            shape={shape}
            scroller={scroller.current}
          />
        ))
      ) : (
        <p className="fp-note fp-empty-note">Loading…</p>
      )}
    </div>
  );
}
