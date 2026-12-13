// Job posting from a file: synthetic PDF/DOCX → real pdf.js / mammoth (as in extract/extractCore.test.ts)
// → Markdown → jobTextFromFile → extractRequirements, the same path as pasted text on the "Vagas" screen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import 'pdfjs-dist/build/pdf.worker.mjs';
import * as pdfjs from 'pdfjs-dist';
import mammoth from 'mammoth';
import { extractDocxLayout, extractPdfLayout, type MammothLike, type PdfJsLike } from './extract/extractCore.ts';
import { layoutToMarkdown } from './extract/markdown.ts';
import { makePdf, syntheticJobDocx, syntheticJobPdf } from './extract/testFixtures.ts';
import { extractRequirements, MAX_JOB_MARKDOWN_BYTES } from '../../shared/jobTargets.ts';
import { fileLabel, JOB_FILE_NO_TEXT, jobTextFromFile } from './jobFile.ts';

const lib = pdfjs as unknown as PdfJsLike;
const mam = mammoth as unknown as MammothLike;

test('job PDF → Markdown → the same requirements as the pasted posting', async () => {
  const { layout } = await extractPdfLayout(lib, syntheticJobPdf(), { maxPages: 200 });
  const out = jobTextFromFile(layoutToMarkdown(layout).markdown);
  assert.ok(out.ok);
  assert.equal(out.over, false);
  assert.equal(out.overText, null);
  assert.match(out.markdown, /^#+ Backend Developer \(synthetic\)$/m);
  assert.deepEqual(
    extractRequirements(out.markdown).map((r) => [r.id, r.text, r.kind]),
    [
      ['req-1', '3+ years with Node.js', 'must'],
      ['req-2', 'Experience with PostgreSQL', 'must'],
      ['req-3', 'Writing automated tests', 'must'],
      ['req-4', 'Kafka or another message queue', 'nice'],
    ],
  );
});

test('job DOCX → Markdown → requirements (two-letter "Go" kept, benefits left out)', async () => {
  const { layout } = await extractDocxLayout(mam, syntheticJobDocx());
  const out = jobTextFromFile(layoutToMarkdown(layout).markdown);
  assert.ok(out.ok);
  assert.deepEqual(
    extractRequirements(out.markdown).map((r) => [r.text, r.kind]),
    [
      ['Python and SQL', 'must'],
      ['Go', 'must'],
      ['Airflow', 'nice'],
    ],
  );
});

test('scanned PDF (no text) → an error, nothing for the field', async () => {
  const { layout } = await extractPdfLayout(lib, makePdf([[]]), { maxPages: 200 });
  assert.deepEqual(jobTextFromFile(layoutToMarkdown(layout).markdown), { ok: false, error: JOB_FILE_NO_TEXT });
  assert.deepEqual(jobTextFromFile(' \n\r\n\t '), { ok: false, error: JOB_FILE_NO_TEXT });
});

test('text is cleaned like a saved document (CRLF, control characters, trailing and leading blank lines)', () => {
  const out = jobTextFromFile('\n\n# Title\r\n\r\n- a\u0007 item\r\n\n\n  ');
  assert.ok(out.ok);
  assert.equal(out.markdown, '# Title\n\n- a item');
  assert.equal(out.bytes, new TextEncoder().encode(out.markdown).length);
});

test('over the 30 KB limit: the text still fills the field, with a line saying by how much', () => {
  const at = jobTextFromFile('a'.repeat(MAX_JOB_MARKDOWN_BYTES));
  assert.ok(at.ok);
  assert.equal(at.over, false);
  const over = jobTextFromFile('é'.repeat(MAX_JOB_MARKDOWN_BYTES / 2 + 1)); // 2 bytes each in UTF-8
  assert.ok(over.ok);
  assert.equal(over.over, true);
  assert.equal(over.bytes, MAX_JOB_MARKDOWN_BYTES + 2);
  assert.match(over.overText ?? '', /^O texto do arquivo tem 30,0 KB, acima do limite de 30 KB\. Corte/);
});

test('fileLabel keeps only the base name', () => {
  assert.equal(fileLabel('C:\\Users\\x\\vaga.pdf'), 'vaga.pdf');
  assert.equal(fileLabel('/tmp/a/b/job\u0000.docx'), 'job.docx');
  assert.equal(fileLabel('posting.pdf'), 'posting.pdf');
});
