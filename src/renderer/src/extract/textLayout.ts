// Pure layout helpers: pdf.js text items → lines with cells, text normalization, and the mammoth HTML →
// lines conversion for DOCX. No DOM (workers have no DOMParser) and no library imports, so it runs in
// Node tests as is.

import type { LayoutLine, LayoutPage } from './extractTypes.ts';

/** The fields of a pdf.js `TextItem` that the layout uses. */
export interface PdfTextItem {
  str: string;
  /** [a, b, c, d, e, f]: e/f are x/y, the font size is the length of (c, d). */
  transform: number[];
  width: number;
  hasEOL?: boolean;
}

/** NFKC (ligatures, full-width forms), no soft hyphens or control chars, single spaces. */
export function normalizeText(s: string): string {
  return s
    .normalize('NFKC')
    .replace(/­/g, '')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f​﻿]/g, '')
    .replace(/[\s ]+/g, ' ')
    .trim();
}

export interface Placed {
  str: string;
  x: number;
  y: number;
  end: number;
  size: number;
}

/** Gap (in multiples of the font size) above which two pieces of the same line are different cells. */
const CELL_GAP_EM = 2;

export interface LinesOptions {
  /**
   * 'auto' (default): a page laid out in two columns (a CV with a sidebar, LinkedIn's PDF) is read
   * column by column instead of row by row. 'off': always row by row across the whole page.
   */
  columns?: 'auto' | 'off';
}

/**
 * Groups the text items of one page into lines (top to bottom), and splits each line into cells where
 * there is a wide horizontal gap: that is how tables and two-column slide layouts come out of a PDF.
 * A page in two layout columns (see `findColumns`) is read column by column: full-width lines at the
 * top, the column with more text, the other column, then the footer. Its lines carry `column`.
 */
export function itemsToLines(items: PdfTextItem[], opts: LinesOptions = {}): LayoutLine[] {
  const placed: Placed[] = [];
  for (const it of items) {
    if (!it.str || !it.str.trim()) continue; // pdf.js adds blank items for gaps and line ends
    const [, , c, d, e, f] = it.transform;
    const size = Math.hypot(c, d) || Math.abs(it.transform[0]) || 1;
    placed.push({ str: it.str, x: e, y: f, end: e + Math.max(0, it.width), size });
  }
  const rows = groupRows(placed);
  const split = opts.columns === 'off' ? null : findColumns(rows);
  if (!split) return rowsToLines(rows);

  const { head, foot, gutter } = split;
  const body = rows.slice(head, rows.length - foot).flat();
  const left = body.filter((p) => p.end <= gutter);
  const right = body.filter((p) => p.x >= gutter);
  const chars = (ps: Placed[]) => ps.reduce((n, p) => n + p.str.trim().length, 0);
  const [main, side] = chars(left) >= chars(right) ? [left, right] : [right, left];
  // `column` lets the Markdown step keep paragraphs and tables from running across the boundary.
  const tag = (lines: LayoutLine[], column: number) => lines.map((l) => ({ ...l, column }));
  return [
    ...tag(rowsToLines(rows.slice(0, head)), 0),
    ...tag(rowsToLines(groupRows(main)), 1),
    ...tag(rowsToLines(groupRows(side)), 2),
    ...tag(rowsToLines(rows.slice(rows.length - foot)), 3),
  ];
}

/** Items into rows by baseline: top to bottom, then left to right. */
function groupRows(placed: Placed[]): Placed[][] {
  const sorted = [...placed].sort((a, b) => b.y - a.y || a.x - b.x);
  const rows: Placed[][] = [];
  for (const p of sorted) {
    const row = rows[rows.length - 1];
    const ref = row?.[0];
    if (row && ref && Math.abs(ref.y - p.y) <= Math.max(ref.size, p.size) * 0.4) row.push(p);
    else rows.push([p]);
  }
  return rows;
}

function rowsToLines(rows: Placed[][]): LayoutLine[] {
  const lines: LayoutLine[] = [];
  for (const row of rows) {
    row.sort((a, b) => a.x - b.x);
    const cells: string[] = [];
    let cell = '';
    let prev: Placed | null = null;
    for (const p of row) {
      if (prev) {
        const gap = p.x - prev.end;
        const em = Math.max(prev.size, p.size);
        if (gap > CELL_GAP_EM * em) {
          cells.push(cell);
          cell = '';
        } else if (gap > em * 0.15 && !/\s$/.test(cell) && !/^\s/.test(p.str)) {
          cell += ' ';
        }
      }
      cell += p.str;
      prev = p;
    }
    cells.push(cell);
    const clean = cells.map(normalizeText).filter(Boolean);
    if (!clean.length) continue;
    // Body size of the line: the size most of its characters use.
    const bySize = new Map<number, number>();
    for (const p of row) bySize.set(round1(p.size), (bySize.get(round1(p.size)) ?? 0) + p.str.length);
    const size = [...bySize.entries()].sort((a, b) => b[1] - a[1])[0][0];
    const line: LayoutLine = { text: clean.join(' '), size, x: round1(row[0].x), y: round1(row[0].y) };
    if (clean.length > 1) line.cells = clean;
    lines.push(line);
  }
  return lines;
}

// ------------------------------------------------------------------------------- layout columns

/** Fewest rows between header and footer for a page to be judged two-column. */
const COLUMN_MIN_ROWS = 6;
/** Narrowest gutter, in multiples of the page's body font size. */
const GUTTER_MIN_EM = 1.5;
/** Share of body rows with text on one side only. A real table has both cells on nearly every row. */
const ONE_SIDED_MIN = 0.5;
/** Rows with text only on the left, and only on the right, each at least this many. */
const ONE_SIDED_EACH = 2;
/** Each column has text on at least this many rows… */
const COLUMN_MIN_LINES = 3;
/** …over at least this share of the body's height (not a small box in a corner). */
const COLUMN_MIN_SPAN = 0.3;
/** Full-width rows allowed above the columns (a name or contact line) and below them (a footer). */
const MAX_HEAD_ROWS = 3;
const MAX_FOOT_ROWS = 2;

export interface ColumnSplit {
  /** Rows (in page order) above the columns, read first as they are. */
  head: number;
  /** Rows at the bottom (footer, page number), read last as they are. */
  foot: number;
  /** An x inside the empty band between the columns. */
  gutter: number;
}

/**
 * Two layout columns on a page, or null (then the page is read row by row, as before). Conservative:
 * there must be an empty vertical band (no item crosses it) between the first `head` and the last
 * `foot` rows, with enough text on both sides, and at least half of those rows must have text on one
 * side only — lines of a sidebar and of the main column rarely share baselines, a table's cells do.
 * The head rows end with one that crosses the band (a full-width line); each foot row crosses it or
 * is a page number.
 */
export function findColumns(rows: Placed[][]): ColumnSplit | null {
  const all = rows.flat();
  if (rows.length < COLUMN_MIN_ROWS) return null;
  const weight = new Map<number, number>();
  for (const p of all) weight.set(round1(p.size), (weight.get(round1(p.size)) ?? 0) + p.str.length);
  const bodySize = [...weight.entries()].sort((a, b) => b[1] - a[1])[0][0];
  const minGap = GUTTER_MIN_EM * bodySize;
  const crosses = (row: Placed[], a: number, b: number) => row.some((p) => p.x < b && p.end > a);
  const rowText = (row: Placed[]) => normalizeText(row.map((p) => p.str).join(' '));

  for (let head = 0; head <= MAX_HEAD_ROWS; head++) {
    for (let foot = 0; foot <= MAX_FOOT_ROWS; foot++) {
      const body = rows.slice(head, rows.length - foot);
      if (body.length < COLUMN_MIN_ROWS) continue;
      for (const [a, b] of gaps(body.flat(), minGap)) {
        if (head && !crosses(rows[head - 1], a, b)) continue;
        if (rows.slice(rows.length - foot).some((r) => !crosses(r, a, b) && !isPageNumber(rowText(r)))) continue;
        if (twoColumns(body, a, b)) return { head, foot, gutter: (a + b) / 2 };
      }
    }
  }
  return null;
}

/** Empty x-bands (at least `minGap` wide) between the items, left to right. */
function gaps(items: Placed[], minGap: number): [number, number][] {
  const spans = items.map((p) => [p.x, p.end] as const).sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  let reach = spans[0]?.[1] ?? 0;
  for (const [x, end] of spans.slice(1)) {
    if (x - reach >= minGap) out.push([reach, x]);
    reach = Math.max(reach, end);
  }
  return out;
}

function twoColumns(body: Placed[][], a: number, b: number): boolean {
  let leftOnly = 0;
  let rightOnly = 0;
  const leftY: number[] = [];
  const rightY: number[] = [];
  for (const row of body) {
    const l = row.some((p) => p.end <= a);
    const r = row.some((p) => p.x >= b);
    if (l) leftY.push(row[0].y);
    if (r) rightY.push(row[0].y);
    if (l && !r) leftOnly++;
    if (r && !l) rightOnly++;
  }
  if (leftOnly < ONE_SIDED_EACH || rightOnly < ONE_SIDED_EACH) return false;
  if ((leftOnly + rightOnly) / body.length < ONE_SIDED_MIN) return false;
  if (leftY.length < COLUMN_MIN_LINES || rightY.length < COLUMN_MIN_LINES) return false;
  const ys = body.map((r) => r[0].y);
  const height = Math.max(...ys) - Math.min(...ys);
  const span = (y: number[]) => Math.max(...y) - Math.min(...y);
  return height > 0 && Math.min(span(leftY), span(rightY)) >= COLUMN_MIN_SPAN * height;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

// -------------------------------------------------------------------------------- repeated lines

/** Key that ignores numbers: "Page 3 of 9" and "Page 4 of 9" are the same footer. */
function repeatKey(text: string): string {
  return text.toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, ' ').trim();
}

/** A line that is only a page number: "3", "- 3 -", "3/10", "Page 3", "p. 3 of 10". */
export function isPageNumber(text: string): boolean {
  return /^(?:[-–—]\s*)?(?:(?:page|pág(?:ina)?|p\.)\s*)?\d{1,4}(?:\s*(?:\/|of|de)\s*\d{1,4})?(?:\s*[-–—])?$/i.test(text.trim());
}

/** How many lines at the top and at the bottom of a page can be a header or footer. */
const EDGE_LINES = 2;
/** …and how close to the edge they must be (fraction of the page height), when the height is known. */
const EDGE_BAND = 0.12;

/**
 * Indices (per page) of header/footer lines: among the first and last lines of each page, those whose
 * text (numbers ignored) repeats on at least 60% of the pages (and at least 3 pages), plus lone page
 * numbers. Pages with one line are left alone (a slide with only a title).
 */
export function findRepeatedLines(pages: LayoutPage[]): Map<number, Set<number>> {
  const out = new Map<number, Set<number>>();
  const edge = (p: LayoutPage) => {
    const n = p.lines.length;
    if (n < 2) return [] as number[];
    const idx = new Set<number>();
    for (let i = 0; i < Math.min(EDGE_LINES, n); i++) idx.add(i);
    for (let i = Math.max(0, n - EDGE_LINES); i < n; i++) idx.add(i);
    const h = p.height;
    // With the page height known, only lines in the top or bottom band count (not a table that
    // happens to end every slide with the same row).
    return [...idx].filter((i) => {
      const y = p.lines[i].y;
      return !h || y === undefined || y > h * (1 - EDGE_BAND) || y < h * EDGE_BAND;
    });
  };
  // Numbers are ignored ("Page 3 of 9") only for lines no bigger than the body text: a numbered slide
  // title ("Lesson 1", "Lesson 2") is big and must stay.
  const weight = new Map<number, number>();
  for (const p of pages) for (const l of p.lines) if (l.size) weight.set(l.size, (weight.get(l.size) ?? 0) + l.text.length);
  const body = [...weight.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  const keyOf = (l: LayoutLine) => (!l.size || !body || l.size <= body + 0.5 ? repeatKey(l.text) : `=${l.text}`);
  const counts = new Map<string, number>();
  for (const p of pages) {
    const seen = new Set<string>();
    for (const i of edge(p)) seen.add(keyOf(p.lines[i]));
    for (const k of seen) counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const minPages = Math.max(3, Math.ceil(pages.length * 0.6));
  for (const p of pages) {
    const hit = new Set<number>();
    for (const i of edge(p)) {
      const t = p.lines[i].text;
      if (p.lines[i].role && p.lines[i].role !== 'text') continue; // DOCX headings are content
      if ((counts.get(keyOf(p.lines[i])) ?? 0) >= minPages || (pages.length > 1 && isPageNumber(t))) hit.add(i);
    }
    if (hit.size) out.set(p.number, hit);
  }
  return out;
}

/** The pages without their header/footer lines (see `findRepeatedLines`). */
export function stripRepeatedLines(pages: LayoutPage[]): { pages: LayoutPage[]; removed: number } {
  const hits = findRepeatedLines(pages);
  let removed = 0;
  const out = pages.map((p) => {
    const hit = hits.get(p.number);
    if (!hit) return p;
    removed += hit.size;
    return { ...p, lines: p.lines.filter((_, i) => !hit.has(i)) };
  });
  return { pages: out, removed };
}

// ------------------------------------------------------------------------------------- DOCX HTML

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/**
 * Lines from the HTML that mammoth makes (h1–h6, p, ul/ol/li, table/tr/td/th, inline tags). It is a
 * small tokenizer, not an HTML parser: mammoth's output is well formed and uses few tags.
 */
export function docxHtmlToLines(html: string): LayoutLine[] {
  const lines: LayoutLine[] = [];
  const lists: ('ul' | 'ol')[] = [];
  let tableDepth = 0;
  let tableId = 0;
  let row: string[] | null = null;
  let cell: string | null = null;
  let text = '';
  let role: LayoutLine['role'] | null = null;
  let strong = 0;
  let plainChars = 0; // non-blank characters outside <strong>/<b> in the current line

  const flush = () => {
    const t = normalizeText(decodeEntities(text));
    const allBold = plainChars === 0;
    text = '';
    plainChars = 0;
    if (cell !== null) {
      cell = cell ? (t ? `${cell} ${t}` : cell) : t;
      return;
    }
    if (!t) return;
    const r = role ?? 'p';
    const line: LayoutLine = { text: t, role: r };
    if (r === 'li' || r === 'oli') line.depth = Math.max(0, lists.length - 1);
    if (r === 'p' && allBold) line.bold = true;
    lines.push(line);
  };

  const re = /<\s*(\/?)\s*([a-z0-9]+)[^>]*?(\/?)>|([^<]+)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    if (m[4] !== undefined) {
      text += m[4];
      if (!strong) plainChars += m[4].replace(/\s+/g, '').length;
      continue;
    }
    const closing = m[1] === '/';
    const tag = m[2].toLowerCase();
    if (tag === 'strong' || tag === 'b') {
      strong = Math.max(0, strong + (closing ? -1 : 1));
      continue;
    }
    if (tag === 'br') {
      text += ' ';
      continue;
    }
    if (/^h[1-6]$/.test(tag)) {
      if (closing) {
        flush();
        role = null;
      } else {
        flush();
        const n = Number(tag[1]);
        role = n === 1 ? 'h1' : n === 2 ? 'h2' : 'h3';
      }
    } else if (tag === 'p') {
      flush();
      if (!closing && role !== 'li' && role !== 'oli') role = null;
    } else if (tag === 'ul' || tag === 'ol') {
      flush();
      if (closing) lists.pop();
      else lists.push(tag);
      role = null;
    } else if (tag === 'li') {
      flush();
      role = closing ? null : lists[lists.length - 1] === 'ol' ? 'oli' : 'li';
    } else if (tag === 'table') {
      flush();
      if (closing) tableDepth = Math.max(0, tableDepth - 1);
      else if (tableDepth++ === 0) tableId++;
    } else if (tag === 'tr' && tableDepth === 1) {
      if (closing) {
        if (row && row.some(Boolean)) lines.push({ text: row.join(' '), role: 'row', cells: row, table: tableId });
        row = null;
      } else row = [];
    } else if ((tag === 'td' || tag === 'th') && tableDepth === 1) {
      if (closing) {
        flush();
        row?.push(cell ?? '');
        cell = null;
      } else {
        flush();
        cell = '';
      }
    }
    // Inline tags (strong, em, a, sup, sub, img, …) just pass their text through.
  }
  flush();
  return lines;
}
