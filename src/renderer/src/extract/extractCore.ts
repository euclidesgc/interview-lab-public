// Extraction core: bytes → layout, with the libraries passed in. The workers pass the browser builds;
// the Node tests pass the same packages, so the whole path except the worker shell is tested. Never
// logs the extracted text.

import type { DocumentKind, DocumentLayout, ExtractErrorCode, ExtractWarning, LayoutPage } from './extractTypes.ts';
import { ExtractError } from './extractTypes.ts';
import { docxHtmlToLines, itemsToLines, type PdfTextItem } from './textLayout.ts';

/** Kind of document from its first bytes ("%PDF-" or a ZIP with word/document.xml); null if neither. */
export function sniffKind(bytes: Uint8Array): DocumentKind | null {
  const head = String.fromCharCode(...bytes.subarray(0, 5));
  if (head === '%PDF-') return 'pdf';
  if (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) {
    // A ZIP: DOCX if the name of an entry starts with "word/". Names are stored in clear text.
    const probe = new TextDecoder('latin1').decode(bytes.subarray(0, Math.min(bytes.length, 4 << 20)));
    return probe.includes('word/') ? 'docx' : null;
  }
  return null;
}

// ------------------------------------------------------------------------------------------- PDF

/** The part of the pdf.js API used here (pdfjs-dist ≥ 5). */
export interface PdfJsLike {
  getDocument(src: Record<string, unknown>): { promise: Promise<PdfDocLike>; destroy(): Promise<void> };
}
interface PdfDocLike {
  numPages: number;
  getPage(n: number): Promise<{ view: number[]; getTextContent(): Promise<{ items: unknown[] }>; cleanup(): void }>;
}

/** pdf.js error → our code. Encrypted files throw PasswordException; broken ones InvalidPDFException. */
export function classifyPdfError(err: unknown): ExtractErrorCode {
  const name = (err as { name?: string } | null)?.name ?? '';
  if (name === 'PasswordException') return 'encrypted';
  if (name === 'InvalidPDFException' || name === 'FormatError' || name === 'UnknownErrorException') return 'invalid-file';
  return 'invalid-file';
}

export async function extractPdfLayout(
  pdfjs: PdfJsLike,
  bytes: Uint8Array,
  opts: { pageRange?: { from: number; to: number }; maxPages: number; columns?: 'auto' | 'off' },
): Promise<{ layout: DocumentLayout; warnings: ExtractWarning[] }> {
  const task = pdfjs.getDocument({
    data: bytes,
    // Text only: no fonts loaded as FontFace, no eval, nothing fetched (CSP: only 'self').
    disableFontFace: true,
    isEvalSupported: false,
    useSystemFonts: false,
    stopAtErrors: false,
    verbosity: 0,
  });
  let doc: PdfDocLike;
  try {
    doc = await task.promise;
  } catch (err) {
    await task.destroy().catch(() => {});
    throw new ExtractError(classifyPdfError(err), (err as Error)?.message);
  }
  try {
    const from = Math.max(1, opts.pageRange?.from ?? 1);
    const to = Math.min(doc.numPages, opts.pageRange?.to ?? doc.numPages, from + opts.maxPages - 1);
    const pages: LayoutPage[] = [];
    const warnings: ExtractWarning[] = [];
    for (let n = from; n <= to; n++) {
      const page = await doc.getPage(n);
      const content = await page.getTextContent();
      const items = content.items.filter((i): i is PdfTextItem => typeof (i as PdfTextItem).str === 'string');
      const [, y0, , y1] = page.view;
      const lines = itemsToLines(items, { columns: opts.columns });
      if (lines.some((l) => l.column !== undefined)) warnings.push({ code: 'columns-split', page: n });
      pages.push({ number: n, height: Math.abs(y1 - y0) || undefined, lines });
      page.cleanup();
    }
    return { layout: { kind: 'pdf', pageCount: doc.numPages, pages }, warnings };
  } finally {
    await task.destroy().catch(() => {});
  }
}

// ------------------------------------------------------------------------------------------ DOCX

/** The part of mammoth used here. */
export interface MammothLike {
  convertToHtml(
    input: { arrayBuffer: ArrayBuffer } | { buffer: Uint8Array },
    options?: Record<string, unknown>,
  ): Promise<{ value: string; messages: { type: string; message: string }[] }>;
  images: { imgElement(f: (image: unknown) => Promise<Record<string, string>>): unknown };
}

export async function extractDocxLayout(mammoth: MammothLike, bytes: Uint8Array): Promise<{ layout: DocumentLayout; warnings: ExtractWarning[] }> {
  const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  let result: Awaited<ReturnType<MammothLike['convertToHtml']>>;
  try {
    // The browser build reads `arrayBuffer`, the Node build `buffer`: pass both.
    result = await mammoth.convertToHtml({ arrayBuffer: ab, buffer: bytes } as { arrayBuffer: ArrayBuffer }, {
      // Images are dropped (no base64 blobs in the text).
      convertImage: mammoth.images.imgElement(async () => ({ src: '' })),
      ignoreEmptyParagraphs: true,
    });
  } catch (err) {
    throw new ExtractError('invalid-file', (err as Error)?.message);
  }
  const warnings: ExtractWarning[] = [];
  const problems = result.messages.filter((m) => m.type === 'error' || m.type === 'warning');
  if (problems.length) warnings.push({ code: 'docx-conversion', detail: `${problems.length} messages` });
  const lines = docxHtmlToLines(result.value);
  return { layout: { kind: 'docx', pageCount: 1, pages: [{ number: 1, lines }] }, warnings };
}
