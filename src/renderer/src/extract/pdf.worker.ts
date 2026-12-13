// PDF text-extraction worker. pdf.js runs here on its "fake worker" (same thread): importing
// pdf.worker.mjs first sets `globalThis.pdfjsWorker`, so pdf.js does not start a nested worker and
// needs no `workerSrc`. Both come in this worker's own chunk, loaded only when a PDF is read.
// Inside a worker, pdf.worker.mjs also hooks itself to `self` (posts "ready", listens for its own
// protocol): harmless, since our messages carry EXTRACT_PROTOCOL and both sides drop the rest.
import 'pdfjs-dist/build/pdf.worker.mjs';
import * as pdfjs from 'pdfjs-dist';
import { extractPdfLayout, type PdfJsLike } from './extractCore.ts';
import { serveExtraction } from './workerShell.ts';

serveExtraction((req) =>
  extractPdfLayout(pdfjs as unknown as PdfJsLike, new Uint8Array(req.bytes), {
    pageRange: req.pageRange,
    maxPages: req.maxPages,
    columns: req.columns,
  }),
);
