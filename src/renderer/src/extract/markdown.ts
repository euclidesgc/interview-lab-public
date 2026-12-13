// Markdown heuristic over the extracted layout. Pure: the screens call it again to change the page
// range or keep the headers without reading the file again.
//
// - Headings: PDF lines clearly bigger than the body text (the two biggest sizes → # and ##, the rest
//   ###), and short lines in CAPS or (DOCX) all bold. DOCX headings keep their Word level.
// - Lists: bullet glyphs and "1." / "2)" prefixes in PDFs; Word lists in DOCX (nesting kept).
// - Paragraphs: PDF lines of the same size close together are joined, undoing end-of-line hyphenation.
//   Never across a change of layout column (a PDF page read as two columns, see `itemsToLines`).
// - Tables: rows with cells far apart (a table, or a slide laid out in columns, flattened by the PDF).
//   Two or more rows in a row become a Markdown table; a lone row becomes "a · b · c". Rows with
//   different numbers of cells get a `table-columns` warning, since columns may have been lost.

import type { DocumentLayout, ExtractWarning, LayoutLine, LayoutPage, MarkdownOptions, MarkdownResult } from './extractTypes.ts';
import { stripRepeatedLines } from './textLayout.ts';

const BULLET = /^([•●▪■□◦‣∙·○◆◇▸▹►▶–—*✓✔➢➤→\u{F000}-\u{F0FF}-])\s*(.*)$/u;
const BULLET_ONLY = /^[•●▪■□◦‣∙·○◆◇▸▹►▶–—*✓✔➢➤→\u{F000}-\u{F0FF}-]$/u;
const NUMBERED = /^(\d{1,2})[.)]\s+(.+)$/;

type Block =
  | { kind: 'h'; level: 1 | 2 | 3; text: string; size?: number; y?: number }
  | { kind: 'p'; text: string; size?: number; y?: number }
  | { kind: 'li'; text: string; depth: number; num?: string; x?: number; size?: number; y?: number }
  | { kind: 'table'; rows: string[][] };

function isCaps(text: string): boolean {
  const letters = text.replace(/[^\p{L}]/gu, '');
  if (letters.length < 3 || text.length > 60 || /[.;,]$/.test(text)) return false;
  const upper = letters.replace(/[^\p{Lu}]/gu, '').length;
  return upper / letters.length >= 0.9;
}

function isShortTitle(text: string): boolean {
  return text.length <= 80 && !/[.;,]$/.test(text);
}

/** Character-weighted most common font size: the body text. */
function bodySize(pages: LayoutPage[]): number | null {
  const weight = new Map<number, number>();
  for (const p of pages)
    for (const l of p.lines) if (l.size) weight.set(l.size, (weight.get(l.size) ?? 0) + l.text.length);
  if (!weight.size) return null;
  return [...weight.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0][0];
}

/** Heading level by font size: the biggest sizes clearly above the body get # and ##, the rest ###. */
function headingSizes(pages: LayoutPage[], body: number | null): Map<number, 1 | 2 | 3> {
  const out = new Map<number, 1 | 2 | 3>();
  if (!body) return out;
  const sizes = new Set<number>();
  for (const p of pages)
    for (const l of p.lines) {
      if (l.size && l.size >= body * 1.15 && l.text.length <= 120 && !l.cells) sizes.add(Math.round(l.size * 2) / 2);
    }
  [...sizes].sort((a, b) => b - a).forEach((s, i) => out.set(s, i === 0 ? 1 : i === 1 ? 2 : 3));
  return out;
}

/** Join two pieces of a paragraph, undoing a hyphen at the end of the line ("exam-" + "ple"). */
export function joinWrapped(a: string, b: string): string {
  if (/\p{Ll}-$/u.test(a) && /^\p{Ll}/u.test(b)) return a.slice(0, -1) + b;
  return `${a} ${b}`;
}

function escapeLeading(text: string): string {
  return text.replace(/^(#{1,6}\s|>|[-*+]\s|\d{1,9}[.)]\s)/, '\\$1');
}

function escapeCell(text: string): string {
  return text.replace(/\|/g, '\\|');
}

function pageBlocks(page: LayoutPage, levels: Map<number, 1 | 2 | 3>, body: number | null, pseudo: 2 | 3, warn: (w: ExtractWarning) => void): Block[] {
  const blocks: Block[] = [];
  let rows: { cells: string[]; table?: number }[] = [];

  const flushRows = () => {
    if (!rows.length) return;
    if (rows.length === 1) {
      blocks.push({ kind: 'p', text: rows[0].cells.join(' · ') });
    } else {
      const widths = new Set(rows.map((r) => r.cells.length));
      if (widths.size > 1) warn({ code: 'table-columns', page: page.number, detail: `rows with ${[...widths].sort().join('/')} cells` });
      blocks.push({ kind: 'table', rows: rows.map((r) => r.cells) });
    }
    rows = [];
  };

  let column = page.lines[0]?.column;
  for (const line of page.lines) {
    // A new layout column starts fresh: nothing above it is continued (paragraph, list item, table).
    const newColumn = line.column !== column;
    column = line.column;
    if (newColumn) flushRows();
    const prev = newColumn ? undefined : blocks[blocks.length - 1];
    const role = line.role ?? 'text';

    // Tables: DOCX rows, or PDF lines with cells (unless the first cell is just a bullet glyph).
    const pdfRow = role === 'text' && line.cells && line.cells.length > 1 && !BULLET_ONLY.test(line.cells[0]);
    if (role === 'row' || pdfRow) {
      const cells = line.cells ?? [line.text];
      if (rows.length && role === 'row' && rows[rows.length - 1].table !== line.table) flushRows();
      rows.push({ cells, table: line.table });
      continue;
    }
    flushRows();

    if (role === 'h1' || role === 'h2' || role === 'h3') {
      blocks.push({ kind: 'h', level: role === 'h1' ? 1 : role === 'h2' ? 2 : 3, text: line.text });
      continue;
    }
    if (role === 'li' || role === 'oli') {
      blocks.push({ kind: 'li', text: line.text, depth: line.depth ?? 0, num: role === 'oli' ? '1' : undefined });
      continue;
    }
    if (role === 'p') {
      if (line.bold && isShortTitle(line.text)) blocks.push({ kind: 'h', level: pseudo, text: line.text });
      else if (isCaps(line.text)) blocks.push({ kind: 'h', level: pseudo, text: line.text });
      else blocks.push({ kind: 'p', text: line.text });
      continue;
    }

    // ---- PDF line: role by font size, glyphs and position.
    const text = line.cells && BULLET_ONLY.test(line.cells[0]) ? `${line.cells[0]} ${line.cells.slice(1).join(' ')}` : line.text;
    const size = line.size;
    const gap = prev && 'y' in prev && prev.y !== undefined && line.y !== undefined ? prev.y - line.y : Infinity;
    const close = (s?: number) => s !== undefined && size !== undefined && Math.abs(s - size) < 0.6 && gap > 0 && gap <= size * 1.7;

    const level = size ? levels.get(Math.round(size * 2) / 2) : undefined;
    if (level) {
      if (prev?.kind === 'h' && prev.level === level && close(prev.size)) {
        prev.text = joinWrapped(prev.text, text);
        prev.y = line.y;
      } else blocks.push({ kind: 'h', level, text, size, y: line.y });
      continue;
    }
    const bullet = BULLET.exec(text);
    if (bullet && bullet[2] && (bullet[1] !== '-' || /^-\s/.test(text))) {
      blocks.push({ kind: 'li', text: bullet[2], depth: 0, x: line.x, size, y: line.y });
      continue;
    }
    const numbered = NUMBERED.exec(text);
    if (numbered) {
      blocks.push({ kind: 'li', text: numbered[2], depth: 0, num: numbered[1], x: line.x, size, y: line.y });
      continue;
    }
    if (isCaps(text) && (!body || !size || size >= body - 0.5)) {
      blocks.push({ kind: 'h', level: pseudo, text, size, y: line.y });
      continue;
    }
    // Continuation of a list item: indented past the bullet, same size, right below.
    if (prev?.kind === 'li' && prev.x !== undefined && line.x !== undefined && line.x > prev.x + 1 && close(prev.size)) {
      prev.text = joinWrapped(prev.text, text);
      prev.y = line.y;
      continue;
    }
    if (prev?.kind === 'p' && close(prev.size)) {
      prev.text = joinWrapped(prev.text, text);
      prev.y = line.y;
      continue;
    }
    blocks.push({ kind: 'p', text, size, y: line.y });
  }
  flushRows();
  return blocks;
}

function renderBlocks(blocks: Block[]): string {
  let out = '';
  let prev: Block | null = null;
  let topNumbered = false; // kind of the current top-level list
  for (const b of blocks) {
    let s: string;
    switch (b.kind) {
      case 'h':
        s = `${'#'.repeat(b.level)} ${b.text}`;
        break;
      case 'p':
        s = escapeLeading(b.text);
        break;
      case 'li':
        s = `${'  '.repeat(b.depth)}${b.num ? `${b.num}.` : '-'} ${b.text}`;
        break;
      case 'table': {
        const cols = Math.max(...b.rows.map((r) => r.length));
        const fmt = (r: string[]) => `| ${Array.from({ length: cols }, (_, i) => escapeCell(r[i] ?? '')).join(' | ')} |`;
        s = [fmt(b.rows[0]), `|${' --- |'.repeat(cols)}`, ...b.rows.slice(1).map(fmt)].join('\n');
        break;
      }
    }
    // List items stay together, unless a bulleted list turns into a numbered one (two lists).
    const sameList = prev?.kind === 'li' && b.kind === 'li' && (b.depth > 0 || topNumbered === !!b.num);
    if (b.kind === 'li' && b.depth === 0) topNumbered = !!b.num;
    if (out) out += sameList ? '\n' : '\n\n';
    out += s;
    prev = b;
  }
  return out;
}

/** Markdown from the extracted layout, plus warnings (see `ExtractWarningCode`). */
export function layoutToMarkdown(layout: DocumentLayout, opts: MarkdownOptions = {}): MarkdownResult {
  const warnings: ExtractWarning[] = [];
  const range = opts.pageRange;
  const inRange = (n: number) => !range || (n >= range.from && n <= range.to);

  // Headers/footers and font sizes are judged over every extracted page, then the range is cut: one
  // page of a long deck still loses its footer, and its heading levels match the whole document.
  let all = layout.pages;
  if (layout.kind === 'pdf' && opts.stripRepeated !== false && all.length > 1) {
    const before = new Map(all.map((p) => [p.number, p.lines.length]));
    all = stripRepeatedLines(all).pages;
    const removed = all.filter((p) => inRange(p.number)).reduce((n, p) => n + (before.get(p.number) ?? 0) - p.lines.length, 0);
    if (removed) warnings.push({ code: 'repeated-lines-removed', detail: `${removed} lines` });
  }
  const body = bodySize(all);
  const levels = headingSizes(all, body);
  const explicit = all.some((p) => p.lines.some((l: LayoutLine) => l.role === 'h1' || l.role === 'h2'));
  const pseudo: 2 | 3 = levels.size >= 2 || (layout.kind === 'docx' && explicit) ? 3 : 2;

  const pages = all.filter((p) => inRange(p.number));
  if (pages.length < layout.pageCount) warnings.push({ code: 'pages-skipped', detail: `${pages.length} of ${layout.pageCount} pages` });

  const empty = pages.filter((p) => p.lines.length === 0);
  if (pages.length && empty.length === pages.length) warnings.push({ code: 'no-text' });
  else for (const p of empty) warnings.push({ code: 'page-without-text', page: p.number });

  const parts: string[] = [];
  for (const p of pages) {
    const md = renderBlocks(pageBlocks(p, levels, body, pseudo, (w) => warnings.push(w)));
    if (opts.pageMarkers) parts.push(`<!-- page ${p.number} -->` + (md ? `\n\n${md}` : ''));
    else if (md) parts.push(md);
  }
  return { markdown: parts.length ? parts.join('\n\n') + '\n' : '', warnings };
}
