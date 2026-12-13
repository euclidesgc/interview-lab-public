// Page-side API of the text extraction (S6: CV/LinkedIn, S8b: import review). The file never leaves the
// student's machine: it goes to a worker that reads it with pdf.js (PDF) or mammoth (DOCX), and only
// the text comes back. Each format has its own worker, so a PDF never downloads mammoth and vice
// versa; the worker's chunk is fetched the first time (then the browser cache serves it) and the
// worker is closed after each file, freeing the memory.
//
//   const r = await extractDocumentText(file, { pageRange: { from: 1, to: 7 } });
//   r.markdown  // editable Markdown;  r.warnings  // codes to show (see ExtractWarningCode)
//   layoutToMarkdown(r.layout, { stripRepeated: false })  // rebuild without reading the file again

import type { DocumentKind, ExtractReply, ExtractRequest, ExtractResult, MarkdownOptions } from './extractTypes.ts';
import { EXTRACT_PROTOCOL, ExtractError } from './extractTypes.ts';
import { sniffKind } from './extractCore.ts';
import { layoutToMarkdown } from './markdown.ts';

export { layoutToMarkdown } from './markdown.ts';
export { findRepeatedLines, stripRepeatedLines } from './textLayout.ts';
export * from './extractTypes.ts';

/** Biggest file accepted (bytes). */
export const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;
/** Most PDF pages read in one go. */
export const MAX_PDF_PAGES = 200;
const DEFAULT_TIMEOUT_MS = 60_000;

/** For `<input type="file" accept=…>`. */
export const DOCUMENT_ACCEPT =
  '.pdf,.docx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document';

/** Kind by name or MIME type, before reading the file (the bytes decide in the end). */
export function documentKindOf(file: { name?: string; type?: string }): DocumentKind | null {
  const name = file.name?.toLowerCase() ?? '';
  if (file.type === 'application/pdf' || name.endsWith('.pdf')) return 'pdf';
  if (file.type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' || name.endsWith('.docx')) return 'docx';
  return null;
}

export interface ExtractOptions extends Omit<MarkdownOptions, 'pageRange'> {
  /** PDF pages to read (1-based, inclusive). Default: all, up to MAX_PDF_PAGES. */
  pageRange?: { from: number; to: number };
  /**
   * PDF pages laid out in two columns (a CV sidebar, LinkedIn's PDF): 'auto' (default) reads them
   * column by column and adds a `columns-split` warning per page; 'off' reads every page row by row.
   */
  columns?: 'auto' | 'off';
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Debug log (CSP violations, worker errors). Never receives document text. */
  log?: (message: string) => void;
}

function startWorker(kind: DocumentKind): Worker {
  // Literal `new URL(…, import.meta.url)` per worker: that is what lets Vite emit each one as its own chunk.
  return kind === 'pdf'
    ? new Worker(new URL('./pdf.worker.ts', import.meta.url), { type: 'module', name: 'pdf-text' })
    : new Worker(new URL('./docx.worker.ts', import.meta.url), { type: 'module', name: 'docx-text' });
}

/** Extracts the text of a PDF or DOCX in a worker and turns it into Markdown. Throws `ExtractError`. */
export async function extractDocumentText(file: Blob, opts: ExtractOptions = {}): Promise<ExtractResult> {
  if (opts.signal?.aborted) throw new ExtractError('aborted');
  if (file.size > MAX_DOCUMENT_BYTES) throw new ExtractError('too-large', `${file.size} bytes`);
  const bytes = await file.arrayBuffer();
  const kind = sniffKind(new Uint8Array(bytes, 0, Math.min(bytes.byteLength, 4 << 20)));
  if (!kind) throw new ExtractError('unsupported-type');

  const req: ExtractRequest = { protocol: EXTRACT_PROTOCOL, bytes, pageRange: opts.pageRange, maxPages: MAX_PDF_PAGES, columns: opts.columns };
  const log = opts.log ?? (() => {});
  const worker = startWorker(kind);
  const reply = await new Promise<Extract<ExtractReply, { type: 'done' }>>((resolve, reject) => {
    const finish = (fn: () => void) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      worker.terminate();
      fn();
    };
    const onAbort = () => finish(() => reject(new ExtractError('aborted')));
    const timer = setTimeout(() => finish(() => reject(new ExtractError('timeout'))), opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    worker.onmessage = ({ data }: MessageEvent<ExtractReply>) => {
      if (data?.protocol !== EXTRACT_PROTOCOL) return; // pdf.js's "ready" and other messages of its own
      if (data.type === 'csp') {
        log(`csp (${kind}-text worker): ${data.directive} ${data.blocked}`);
        return;
      }
      if (data.type === 'done') finish(() => resolve(data));
      else finish(() => reject(new ExtractError(data.code, data.message)));
    };
    worker.onerror = (e) => {
      e.preventDefault();
      log(`${kind}-text worker error: ${e.message || 'no message'}`);
      finish(() => reject(new ExtractError('worker-failed', e.message)));
    };
    worker.postMessage(req, [bytes]);
  });

  const { markdown, warnings } = layoutToMarkdown(reply.layout, {
    stripRepeated: opts.stripRepeated,
    pageMarkers: opts.pageMarkers,
  });
  return {
    kind,
    pageCount: reply.layout.pageCount,
    layout: reply.layout,
    markdown,
    warnings: [...reply.warnings, ...warnings],
  };
}
