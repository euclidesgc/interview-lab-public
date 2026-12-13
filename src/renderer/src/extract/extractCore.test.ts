// End to end without the worker shell: synthetic PDF/DOCX → pdf.js / mammoth → layout → Markdown.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import 'pdfjs-dist/build/pdf.worker.mjs';
import * as pdfjs from 'pdfjs-dist';
import mammoth from 'mammoth';
import { classifyPdfError, extractDocxLayout, extractPdfLayout, sniffKind, type MammothLike, type PdfJsLike } from './extractCore.ts';
import { layoutToMarkdown } from './markdown.ts';
import {
  makeDocx,
  makePdf,
  makeZip,
  rightSidebarCvPage,
  twoColumnCvPdf,
  twoColumnTablePage,
  type PdfPage,
} from './testFixtures.ts';
import { ExtractError } from './extractTypes.ts';

const lib = pdfjs as unknown as PdfJsLike;
const mam = mammoth as unknown as MammothLike;

/** A slide: title, two bullets, a 3-column table, and the deck's footer + page number. */
function slide(n: number, title: string): PdfPage {
  return [
    { text: title, x: 60, y: 720, size: 28, bold: true },
    { text: `• Warm-up questions about the candi-`.replace('Warm-up', n === 1 ? 'Warm-up' : `Step ${n}`), x: 60, y: 660, size: 14 },
    { text: 'date background', x: 72, y: 643, size: 14 },
    { text: '• Follow-up: ask for numbers', x: 60, y: 620, size: 14 },
    { text: 'Block', x: 60, y: 560, size: 14 },
    { text: 'Goal', x: 220, y: 560, size: 14 },
    { text: 'Time', x: 420, y: 560, size: 14 },
    { text: 'Opening', x: 60, y: 540, size: 14 },
    { text: 'Rapport', x: 220, y: 540, size: 14 },
    { text: `${n * 5} min`, x: 420, y: 540, size: 14 },
    { text: 'Synthetic Course - Lesson 9', x: 60, y: 40, size: 9 },
    { text: String(n), x: 540, y: 40, size: 9 },
  ];
}

test('sniffKind recognizes PDF and DOCX by their bytes, not by the name', () => {
  assert.equal(sniffKind(makePdf([[]])), 'pdf');
  assert.equal(sniffKind(makeDocx([{ type: 'para', text: 'x' }])), 'docx');
  assert.equal(sniffKind(makeZip({ 'a.txt': 'x' })), null);
  assert.equal(sniffKind(new TextEncoder().encode('hello')), null);
});

test('PDF slides → headings, list with continuation and hyphenation, table, no footer', async () => {
  const pdf = makePdf([slide(1, 'Screening Call'), slide(2, 'Tell Me About a Time'), slide(3, 'Wrap-up')]);
  const { layout } = await extractPdfLayout(lib, pdf, { maxPages: 50 });
  assert.equal(layout.pageCount, 3);
  const { markdown, warnings } = layoutToMarkdown(layout);
  const first = markdown.split('# Tell Me About a Time')[0];
  assert.equal(
    first.trim(),
    [
      '# Screening Call',
      '',
      '- Warm-up questions about the candidate background',
      '- Follow-up: ask for numbers',
      '',
      '| Block | Goal | Time |',
      '| --- | --- | --- |',
      '| Opening | Rapport | 5 min |',
    ].join('\n'),
  );
  assert.ok(!markdown.includes('Synthetic Course'), 'repeated footer removed');
  assert.ok(!/^\d$/m.test(markdown), 'page numbers removed');
  assert.ok(warnings.some((w) => w.code === 'repeated-lines-removed'));
  // The screen can bring the footers back without reading the file again.
  assert.ok(layoutToMarkdown(layout, { stripRepeated: false }).markdown.includes('Synthetic Course - Lesson 9'));
});

test('PDF CV → name as #, caps sections, paragraph joined, numbered list', async () => {
  const pdf = makePdf([
    [
      { text: 'Alex Example', x: 72, y: 740, size: 22 },
      { text: 'EXPERIENCE', x: 72, y: 700, size: 11, bold: true },
      { text: 'Backend developer at a fictional company, building pay-', x: 72, y: 684, size: 11 },
      { text: 'ment APIs in Node.js for three years.', x: 72, y: 670, size: 11 },
      { text: 'SKILLS', x: 72, y: 640, size: 11, bold: true },
      { text: '1. TypeScript', x: 72, y: 624, size: 11 },
      { text: '2. PostgreSQL', x: 72, y: 610, size: 11 },
    ],
  ]);
  const { layout } = await extractPdfLayout(lib, pdf, { maxPages: 50 });
  assert.equal(
    layoutToMarkdown(layout).markdown,
    [
      '# Alex Example',
      '',
      '## EXPERIENCE',
      '',
      'Backend developer at a fictional company, building payment APIs in Node.js for three years.',
      '',
      '## SKILLS',
      '',
      '1. TypeScript',
      '2. PostgreSQL',
      '',
    ].join('\n'),
  );
});

test('PDF page range, page cap and pages without text', async () => {
  // pdf.js takes over (detaches) the bytes it reads: each call gets its own copy, as in the worker.
  const pdf = () => makePdf([slide(1, 'One'), [], slide(3, 'Three'), slide(4, 'Four')]);
  const part = await extractPdfLayout(lib, pdf(), { pageRange: { from: 2, to: 3 }, maxPages: 50 });
  assert.deepEqual(part.layout.pages.map((p) => p.number), [2, 3]);
  const md = layoutToMarkdown(part.layout);
  assert.ok(md.warnings.some((w) => w.code === 'pages-skipped'));
  assert.ok(md.warnings.some((w) => w.code === 'page-without-text' && w.page === 2));
  assert.ok(md.markdown.startsWith('# Three'));

  const capped = await extractPdfLayout(lib, pdf(), { maxPages: 1 });
  assert.deepEqual(capped.layout.pages.map((p) => p.number), [1]);
});

test('PDF with no text at all (a scan) → no-text warning, empty Markdown', async () => {
  const { layout } = await extractPdfLayout(lib, makePdf([[], []]), { maxPages: 50 });
  const md = layoutToMarkdown(layout);
  assert.equal(md.markdown, '');
  assert.deepEqual(md.warnings.map((w) => w.code), ['no-text']);
});

test('broken PDF → ExtractError invalid-file; password errors map to encrypted', async () => {
  const broken = new TextEncoder().encode('%PDF-1.4\nthis is not a pdf');
  await assert.rejects(extractPdfLayout(lib, broken, { maxPages: 5 }), (e: unknown) => e instanceof ExtractError && e.code === 'invalid-file');
  assert.equal(classifyPdfError({ name: 'PasswordException' }), 'encrypted');
  assert.equal(classifyPdfError(new Error('x')), 'invalid-file');
});

test('DOCX → Word headings, nested bullets, numbered list, bold line as heading, table', async () => {
  const docx = makeDocx([
    { type: 'heading', level: 1, text: 'Jordan Sample' },
    { type: 'para', text: 'Experience', bold: true },
    { type: 'para', text: 'Built internal tools & dashboards.' },
    { type: 'bullet', text: 'Led a team of 3' },
    { type: 'bullet', text: 'Mentored interns', level: 1 },
    { type: 'number', text: 'First step' },
    { type: 'heading', level: 2, text: 'Languages' },
    { type: 'table', rows: [['Language', 'Level'], ['English', 'B2 | upper']] },
  ]);
  const { layout, warnings } = await extractDocxLayout(mam, docx);
  assert.deepEqual(warnings, []);
  assert.equal(
    layoutToMarkdown(layout).markdown,
    [
      '# Jordan Sample',
      '',
      '### Experience',
      '',
      'Built internal tools & dashboards.',
      '',
      '- Led a team of 3',
      '  - Mentored interns',
      '',
      '1. First step',
      '',
      '## Languages',
      '',
      '| Language | Level |',
      '| --- | --- |',
      '| English | B2 \\| upper |',
      '',
    ].join('\n'),
  );
});

test('not a DOCX zip → invalid-file', async () => {
  await assert.rejects(
    extractDocxLayout(mam, makeZip({ 'word/other.xml': '<x/>' })),
    (e: unknown) => e instanceof ExtractError && e.code === 'invalid-file',
  );
});

test('a page range keeps the whole-document cleanup and heading levels', async () => {
  const pdf = makePdf([slide(1, 'One'), slide(2, 'Two'), slide(3, 'Three'), slide(4, 'Four')]);
  const { layout } = await extractPdfLayout(lib, pdf, { maxPages: 50 });
  const one = layoutToMarkdown(layout, { pageRange: { from: 3, to: 3 } });
  assert.ok(one.markdown.startsWith('# Three\n'));
  assert.ok(!one.markdown.includes('Synthetic Course'), 'footer removed even for one page');
  assert.ok(one.warnings.some((w) => w.code === 'pages-skipped'));
  assert.deepEqual(one.warnings.find((w) => w.code === 'repeated-lines-removed'), { code: 'repeated-lines-removed', detail: '1 lines' });
});

// ------------------------------------------------------------------------- two-column layouts

/** Index of each piece in the text, asserting they all appear in this order. */
function assertInOrder(text: string, pieces: string[]): void {
  let at = -1;
  for (const p of pieces) {
    const i = text.indexOf(p, at + 1);
    assert.ok(i > at, `"${p}" after the previous piece`);
    at = i;
  }
}

test('LinkedIn-like PDF (left sidebar) → main column first, then the sidebar, nothing interleaved', async () => {
  const { layout, warnings } = await extractPdfLayout(lib, twoColumnCvPdf(), { maxPages: 50 });
  assert.deepEqual(warnings, [{ code: 'columns-split', page: 1 }]);
  const { markdown } = layoutToMarkdown(layout);
  assert.ok(!markdown.includes(' --- '), 'no table');
  assert.ok(markdown.startsWith('# Ana Ficticia\n'));
  // The Summary is one paragraph, not split by sidebar lines.
  assert.ok(
    markdown.includes(
      '## Summary\n\nBackend developer with eight years building APIs and data pipelines for fictional retail and ' +
        'payment companies. I like clear contracts, small services and well-tested code.\n',
    ),
  );
  assert.ok(markdown.includes('- Built payment APIs in Node.js\n- Led a team of four engineers\n'));
  // The sidebar comes after the whole main column, its sections together and in order.
  assertInOrder(markdown, ['## Experience', 'Example Corp', 'Sample Labs', '- Migrated reports to PostgreSQL', 'Contact', 'ana.ficticia@example.com', 'Top Skills', 'TypeScript Node.js PostgreSQL', 'Languages', 'English (Professional Working) Portuguese (Native or Bilingual)']);
  assert.ok(markdown.trimEnd().endsWith('Page 1 of 1'), 'footer stays last');
});

test('CV with a RIGHT sidebar and a full-width contact line → header, main column, sidebar', async () => {
  const { layout, warnings } = await extractPdfLayout(lib, makePdf([rightSidebarCvPage()]), { maxPages: 50 });
  assert.deepEqual(warnings, [{ code: 'columns-split', page: 1 }]);
  const { markdown } = layoutToMarkdown(layout);
  assert.ok(!markdown.includes(' --- '), 'no table');
  assertInOrder(markdown, [
    '# Bruno Exemplo',
    'Data Analyst | bruno.exemplo@example.com',
    '## PROFILE',
    'Data analyst who turns messy spreadsheets into dashboards that teams actually read. Comfortable with SQL, Python and explaining numbers to people who do not like numbers.',
    '## EXPERIENCE',
    '- Cut the weekly report from two days to two hours',
    '- Cleaned and documented the customer tables',
    '## SKILLS',
    'SQL Server Python Power BI',
    '## LANGUAGES',
    'English - B2 Spanish - A2',
  ]);
});

test('a real two-column table (both cells on every row) is not split', async () => {
  const { layout, warnings } = await extractPdfLayout(lib, makePdf([twoColumnTablePage()]), { maxPages: 50 });
  assert.deepEqual(warnings, []);
  assert.ok(layout.pages[0].lines.every((l) => l.column === undefined));
  const { markdown } = layoutToMarkdown(layout);
  assert.ok(markdown.startsWith('# Common Questions\n\n| Question | What it checks |\n| --- | --- |\n| Tell me about yourself | Summary and focus |\n'));
  assert.ok(markdown.trimEnd().endsWith('| Questions for us? | Curiosity |'));
});

test("columns: 'off' reads the LinkedIn-like page row by row, as before (interleaved)", async () => {
  const { layout, warnings } = await extractPdfLayout(lib, twoColumnCvPdf(), { maxPages: 50, columns: 'off' });
  assert.deepEqual(warnings, []);
  assert.ok(layout.pages[0].lines.every((l) => l.column === undefined));
  const { markdown } = layoutToMarkdown(layout);
  assert.ok(markdown.startsWith('Contact · Ana Ficticia\n'));
  assert.ok(markdown.includes('| TypeScript | Summary |\n| --- | --- |\n| Node.js | Backend developer with eight years building APIs and data |\n'));
});

test('slides with a table stay as they were (no column split)', async () => {
  const { warnings } = await extractPdfLayout(lib, makePdf([slide(1, 'One'), slide(2, 'Two')]), { maxPages: 50 });
  assert.deepEqual(warnings, []);
});
