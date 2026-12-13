// Pure layout and Markdown heuristic, on hand-built layouts (no pdf.js, no mammoth).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { docxHtmlToLines, findRepeatedLines, isPageNumber, itemsToLines, normalizeText, type PdfTextItem } from './textLayout.ts';
import { joinWrapped, layoutToMarkdown } from './markdown.ts';
import type { DocumentLayout, LayoutLine, LayoutPage } from './extractTypes.ts';

const item = (str: string, x: number, y: number, size = 12): PdfTextItem => ({
  str,
  transform: [size, 0, 0, size, x, y],
  width: str.length * size * 0.5,
});

test('normalizeText: ligatures, soft hyphens, control chars, spaces', () => {
  assert.equal(normalizeText('  ofﬁce­ work\u0007   done\t'), 'office work done');
});

test('itemsToLines: groups by baseline, orders by x, splits far-apart cells, skips blank items', () => {
  const lines = itemsToLines([
    item('world', 75, 700),
    item('Hello', 40, 700.4),
    { str: ' ', transform: [12, 0, 0, 12, 100, 700], width: 200 },
    item('Right', 400, 700),
    item('Next line', 40, 680),
  ]);
  assert.deepEqual(
    lines.map((l) => [l.text, l.cells ?? null]),
    [
      ['Hello world Right', ['Hello world', 'Right']],
      ['Next line', null],
    ],
  );
  assert.equal(lines[0].size, 12);
});

test('isPageNumber', () => {
  for (const s of ['3', '- 3 -', '3/10', '3 of 10', 'Page 3', 'p. 3', 'Página 3 de 9']) assert.ok(isPageNumber(s), s);
  for (const s of ['2024', 'Step 3: plan', '3 questions']) assert.equal(isPageNumber(s), s === '2024', s);
});

function page(number: number, lines: [string, number, number?][], height = 792): LayoutPage {
  return { number, height, lines: lines.map(([text, y, size]) => ({ text, y, size: size ?? 12, x: 40 })) };
}

test('findRepeatedLines: headers and footers in the edge bands, not repeated content in the middle', () => {
  const pages = [1, 2, 3].map((n) =>
    page(n, [
      ['ACME Training — confidential', 770],
      [`Lesson ${n}`, 700, 24], // numbered slide title near the top: kept
      ['Body text that is long enough to be the body size', 500],
      ['Same closing row', 300],
      [`Page ${n} of 3`, 20],
    ]),
  );
  const hits = findRepeatedLines(pages);
  for (const n of [1, 2, 3]) assert.deepEqual([...(hits.get(n) ?? [])].sort(), [0, 4]);
});

test('findRepeatedLines: fewer than 3 pages only drops lone page numbers', () => {
  const pages = [1, 2].map((n) => page(n, [['Header', 770], ['Body', 400], [String(n), 20]]));
  const hits = findRepeatedLines(pages);
  assert.deepEqual([...(hits.get(1) ?? [])], [2]);
});

const pdfLayout = (pages: LayoutPage[]): DocumentLayout => ({ kind: 'pdf', pageCount: pages.length, pages });

test('flattened slide table: rows with different cell counts → table with a warning', () => {
  const lines: LayoutLine[] = [
    { text: 'A B C', cells: ['A', 'B', 'C'], y: 500, size: 12 },
    { text: 'a1 b1', cells: ['a1', 'b1'], y: 480, size: 12 },
    { text: 'x | y z', cells: ['x | y', 'z', 'w'], y: 460, size: 12 },
  ];
  const md = layoutToMarkdown(pdfLayout([{ number: 4, lines }]));
  assert.equal(md.markdown, '| A | B | C |\n| --- | --- | --- |\n| a1 | b1 |  |\n| x \\| y | z | w |\n');
  assert.deepEqual(md.warnings, [{ code: 'table-columns', page: 4, detail: 'rows with 2/3 cells' }]);
});

test('a lone row with cells stays readable on one line', () => {
  const md = layoutToMarkdown(pdfLayout([{ number: 1, lines: [{ text: 'Name Role', cells: ['Name', 'Role'], y: 500, size: 12 }] }]));
  assert.equal(md.markdown, 'Name · Role\n');
});

test('bullet glyph in its own cell, paragraphs split by a gap, page markers, escaping', () => {
  const lines: LayoutLine[] = [
    { text: '• Item', cells: ['•', 'Item'], y: 700, x: 40, size: 12 },
    { text: 'First paragraph', y: 660, x: 40, size: 12 },
    { text: '# not a heading', y: 600, x: 40, size: 12 },
  ];
  const md = layoutToMarkdown(pdfLayout([{ number: 1, lines }]), { pageMarkers: true });
  assert.equal(md.markdown, '<!-- page 1 -->\n\n- Item\n\nFirst paragraph\n\n\\# not a heading\n');
});

test('joinWrapped only undoes hyphenation before a lowercase letter', () => {
  assert.equal(joinWrapped('candi-', 'date'), 'candidate');
  assert.equal(joinWrapped('follow-', 'Up'), 'follow- Up');
  assert.equal(joinWrapped('end', 'start'), 'end start');
});

test('docxHtmlToLines: entities, br, bold-only paragraphs, nested lists, nested tables flattened into the cell', () => {
  const html =
    '<p><strong>Summary</strong></p><p>Tom &amp; Jerry&#39;s <em>cafe</em><br />&#x2014; open</p>' +
    '<ul><li>One<ul><li>Two</li></ul></li></ul>' +
    '<table><tr><td><p>a</p><table><tr><td>inner</td></tr></table></td><td>b</td></tr></table>';
  assert.deepEqual(docxHtmlToLines(html), [
    { text: 'Summary', role: 'p', bold: true },
    { text: "Tom & Jerry's cafe — open", role: 'p' },
    { text: 'One', role: 'li', depth: 0 },
    { text: 'Two', role: 'li', depth: 1 },
    { text: 'a inner b', role: 'row', cells: ['a inner', 'b'], table: 1 },
  ]);
});

test('itemsToLines: a sidebar page is read column by column; columns: off keeps rows across the page', () => {
  // Left sidebar at x=30 (short lines), main column at x=220, baselines that do not line up.
  const items = [
    item('Contact', 30, 740),
    item('Skills', 30, 700),
    item('Go', 30, 686),
    item('Rust', 30, 672),
    item('Sam Placeholder', 220, 734),
    item('Summary of a made-up career that', 220, 708),
    item('wraps onto a second line here.', 220, 694),
    item('Experience', 220, 664),
    item('Worked at a sample company.', 220, 650),
  ];
  const split = itemsToLines(items);
  assert.deepEqual(
    split.map((l) => [l.text, l.column]),
    [
      ['Sam Placeholder', 1],
      ['Summary of a made-up career that', 1],
      ['wraps onto a second line here.', 1],
      ['Experience', 1],
      ['Worked at a sample company.', 1],
      ['Contact', 2],
      ['Skills', 2],
      ['Go', 2],
      ['Rust', 2],
    ],
  );
  const rows = itemsToLines(items, { columns: 'off' });
  assert.ok(rows.every((l) => l.column === undefined));
  assert.equal(rows[0].text, 'Contact');
});

test('itemsToLines: a table with both cells on every row is not split into columns', () => {
  const items = Array.from({ length: 8 }, (_, i) => [item(`Key ${i}`, 40, 700 - i * 20), item(`Value ${i}`, 300, 700 - i * 20)]).flat();
  const lines = itemsToLines(items);
  assert.equal(lines.length, 8);
  assert.ok(lines.every((l) => l.column === undefined && l.cells?.length === 2));
});

test('a change of layout column ends the paragraph even when the lines are close', () => {
  const lines: LayoutLine[] = [
    { text: 'Main text ends here', y: 400, x: 220, size: 12, column: 1 },
    { text: 'Sidebar starts here', y: 390, x: 30, size: 12, column: 2 },
    { text: 'and goes on', y: 376, x: 30, size: 12, column: 2 },
  ];
  const md = layoutToMarkdown(pdfLayout([{ number: 1, lines }]));
  assert.equal(md.markdown, 'Main text ends here\n\nSidebar starts here and goes on\n');
});
