import * as pdfjs from "pdfjs-dist";

// The worker is a file of the app beside the page (dist/pdf.worker.mjs, put there by renderer/build.mjs): the page's policy lets workers
// start only from itself.
pdfjs.GlobalWorkerOptions.workerSrc = new URL("pdf.worker.mjs", location.href).href;

export const { getDocument } = pdfjs;
