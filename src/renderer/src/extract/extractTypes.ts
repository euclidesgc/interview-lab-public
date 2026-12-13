// Types shared by the text-extraction workers, the page-side client and the screens that use them
// (S6: CV/LinkedIn, S8b: import review). Everything here is plain data, so it crosses postMessage.

export type DocumentKind = 'pdf' | 'docx';

/** What a line is. PDF lines start as 'text' and get their role from the Markdown heuristic. */
export type LineRole = 'text' | 'h1' | 'h2' | 'h3' | 'li' | 'oli' | 'p' | 'row';

/** One line of the document, as the extractor saw it (before the Markdown heuristic). */
export interface LayoutLine {
  /** Text of the whole line (cells joined by a space). Already normalized (NFKC, no control chars). */
  text: string;
  /** Font size in points (PDF only). */
  size?: number;
  /** Left edge in points (PDF only). */
  x?: number;
  /** Baseline in points from the bottom of the page (PDF only). */
  y?: number;
  /** Cells, when the line has columns far apart (a table or a slide layout flattened by the PDF). */
  cells?: string[];
  /** Explicit role (DOCX: from Word styles; PDF: unset). */
  role?: LineRole;
  /** List nesting depth (DOCX), 0 = top level. */
  depth?: number;
  /** The whole line is bold (DOCX): short bold lines become headings. */
  bold?: boolean;
  /** Table id within the page (DOCX): consecutive rows with the same id are one table. */
  table?: number;
  /**
   * Set only on a PDF page read as two layout columns: 0 full-width lines above, 1 main column, 2 the
   * other column, 3 footer. Paragraphs, lists and tables never run across a change of column.
   */
  column?: number;
}

export interface LayoutPage {
  /** 1-based page number (DOCX has a single page 1). */
  number: number;
  /** Page height in points (PDF): headers and footers are looked for near the edges. */
  height?: number;
  lines: LayoutLine[];
}

export interface DocumentLayout {
  kind: DocumentKind;
  /** Pages in the file (may be more than `pages.length` when a page range was asked). */
  pageCount: number;
  pages: LayoutPage[];
}

export type ExtractWarningCode =
  /** No text at all: probably a scanned PDF (images only). OCR is out of scope. */
  | 'no-text'
  /** This page has no text (an image, a scanned page or a blank slide). */
  | 'page-without-text'
  /** Rows of a flattened table have different numbers of columns: columns may have been lost. */
  | 'table-columns'
  /** Only part of the pages was extracted (page range or the page cap). */
  | 'pages-skipped'
  /** Lines repeated on most pages (headers, footers) were removed. */
  | 'repeated-lines-removed'
  /** This page was laid out in two columns (a CV sidebar) and was read column by column. */
  | 'columns-split'
  /** Mammoth reported something it could not convert (unknown styles, embedded objects). */
  | 'docx-conversion';

export interface ExtractWarning {
  code: ExtractWarningCode;
  /** 1-based page, when the warning is about one page. */
  page?: number;
  /** Short English detail for logs; screens should map `code` to their own (Portuguese) text. */
  detail?: string;
}

export interface MarkdownOptions {
  /** Remove lines repeated at the top/bottom of most pages (headers, footers, page numbers). Default true. */
  stripRepeated?: boolean;
  /** Only these pages (1-based, inclusive). Default: all extracted pages. */
  pageRange?: { from: number; to: number };
  /** Put `<!-- page N -->` markers between pages. Default false. */
  pageMarkers?: boolean;
}

export interface MarkdownResult {
  markdown: string;
  warnings: ExtractWarning[];
}

export interface ExtractResult extends MarkdownResult {
  kind: DocumentKind;
  pageCount: number;
  /** Raw layout: lets the screen rebuild the Markdown (other page range, keep headers) without re-reading the file. */
  layout: DocumentLayout;
}

export type ExtractErrorCode =
  | 'unsupported-type'
  | 'too-large'
  | 'encrypted'
  | 'invalid-file'
  | 'timeout'
  | 'aborted'
  | 'worker-failed';

export class ExtractError extends Error {
  readonly code: ExtractErrorCode;
  constructor(code: ExtractErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'ExtractError';
    this.code = code;
  }
}

// ----------------------------------------------------------------------------------- worker protocol

/**
 * Marks this protocol's messages. pdf.worker.mjs, loaded inside our worker, also registers itself on the
 * worker's `self` (it posts a "ready" message and listens): messages without the mark are not ours.
 */
export const EXTRACT_PROTOCOL = 'il-extract/1';

export interface ExtractRequest {
  protocol: typeof EXTRACT_PROTOCOL;
  bytes: ArrayBuffer;
  /** First and last page to read (PDF). */
  pageRange?: { from: number; to: number };
  /** Hard cap on pages read (PDF). */
  maxPages: number;
  /** Two-column page layouts (PDF): 'auto' reads them column by column, 'off' row by row. */
  columns?: 'auto' | 'off';
}

export type ExtractReply = { protocol: typeof EXTRACT_PROTOCOL } & (
  | { type: 'done'; layout: DocumentLayout; warnings: ExtractWarning[] }
  | { type: 'error'; code: ExtractErrorCode; message: string }
  | { type: 'csp'; directive: string; blocked: string }
);
