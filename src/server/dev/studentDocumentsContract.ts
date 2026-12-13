// Contract test of the student-document part of `Storage` (CV and LinkedIn as Markdown), run against
// both implementations: LocalStorage by e2e.mjs and PostgresStorage by e2e-postgres.mjs. Both build
// this file with Vite (next to themeContract.ts) and call `studentDocumentsContract` on a storage of
// their own.
//
// The flow is the real one: a synthetic PDF (invented CV) goes through the same extraction core the
// browser runs (pdf.js → layout → Markdown), then save → read → edit → save → read → delete. It also
// checks that an old-shape profile (`projeto_star`, written raw by the caller) reads back as story 1.

import assert from 'node:assert/strict';
import 'pdfjs-dist/build/pdf.worker.mjs';
import * as pdfjs from 'pdfjs-dist';
import { extractPdfLayout, type PdfJsLike } from '../../renderer/src/extract/extractCore';
import { layoutToMarkdown } from '../../renderer/src/extract/markdown';
import { makePdf } from '../../renderer/src/extract/testFixtures';
import { validateProfile } from '../../core/profile';
import type { StudentDocumentKind } from '../../shared/types';
import type { Storage } from '../storage';

export { LocalStorage } from '../storage';
export { validateProfile } from '../../core/profile';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isValidation = (re: RegExp) => (e: Error) => e.name === 'Error' && re.test(e.message);

/** An invented CV page (no real person). */
function syntheticCvPdf(): Uint8Array {
  return makePdf([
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
}

/** Synthetic PDF → Markdown, with the extraction core the browser worker uses. */
export async function syntheticCvMarkdown(): Promise<string> {
  const { layout } = await extractPdfLayout(pdfjs as unknown as PdfJsLike, syntheticCvPdf(), { maxPages: 50 });
  return layoutToMarkdown(layout).markdown;
}

/** A profile in the shape written before stage S6 (one STAR story in `projeto_star`). */
export const OLD_PROFILE = {
  nome: 'Alex Example',
  cargo: 'Backend developer',
  perfil_tecnico: 'Node.js',
  anos_experiencia: 3,
  stack: ['TypeScript', 'PostgreSQL'],
  situacao_atual: 'Employed, looking for remote work',
  projeto_star: {
    situacao: 'A nightly billing job failed often',
    tarefa: 'Make it reliable',
    acao: 'Split it into idempotent steps with retries',
    resultado: 'No failed night in six months',
  },
  logistica: { inicio: '30 days', faixa_salarial_usd_mes: '', contractor_b2b: 'yes', fuso: 'UTC-3' },
};

/**
 * `userA`, `userB`: two existing users with no documents of their own (Postgres has a foreign key to
 * `users`). `writeOldProfile`: writes `data` raw as the user's profile (a file on disk, or a jsonb row),
 * bypassing `saveProfile`.
 */
export async function studentDocumentsContract(
  storage: Storage,
  o: { userA: string; userB: string; writeOldProfile: (userId: string, data: unknown) => Promise<void> },
): Promise<void> {
  const { userA: A, userB: B } = o;
  for (const u of [A, B]) for (const k of ['cv', 'linkedin'] as const) assert.equal(await storage.getStudentDocument(u, k), null, `${u} starts without ${k}`);

  // Upload → Markdown (in the browser, here with the same core).
  const markdown = await syntheticCvMarkdown();
  assert.ok(markdown.includes('Alex Example') && markdown.includes('EXPERIENCE') && markdown.includes('TypeScript'), 'the extraction produced the CV text');

  // Save: only the base name of the file is kept.
  const saved = await storage.saveStudentDocument(A, 'cv', { markdown, sourceName: '/home/someone/Downloads/alex-example-cv.pdf' });
  assert.equal(saved.kind, 'cv');
  assert.equal(saved.sourceName, 'alex-example-cv.pdf');
  assert.equal(saved.markdown, markdown.replace(/\s+$/, ''));
  assert.ok(!Number.isNaN(Date.parse(saved.updatedAt)));
  assert.deepEqual(await storage.getStudentDocument(A, 'cv'), saved, 'reads back what save returned');

  // Isolation: B sees nothing of A's; A's other kind stays empty.
  assert.equal(await storage.getStudentDocument(B, 'cv'), null);
  assert.equal(await storage.getStudentDocument(A, 'linkedin'), null);

  // Edit (append a line) → save → read: the text and updatedAt move, the source name stays.
  await sleep(10);
  const edited = await storage.saveStudentDocument(A, 'cv', { markdown: `${saved.markdown}\n\n- Mentored two junior developers.`, sourceName: saved.sourceName });
  assert.ok(edited.markdown.endsWith('- Mentored two junior developers.'));
  assert.equal(edited.sourceName, 'alex-example-cv.pdf');
  assert.ok(Date.parse(edited.updatedAt) > Date.parse(saved.updatedAt), 'updatedAt moved');
  assert.deepEqual(await storage.getStudentDocument(A, 'cv'), edited);

  // B's LinkedIn (pasted, no file) is B's only.
  const bLinked = await storage.saveStudentDocument(B, 'linkedin', { markdown: '# Sam Sample\n\nData engineer.' });
  assert.equal(bLinked.sourceName, '');
  assert.deepEqual(await storage.getStudentDocument(B, 'linkedin'), bLinked);
  assert.equal(await storage.getStudentDocument(A, 'linkedin'), null);
  assert.equal(await storage.getStudentDocument(B, 'cv'), null);

  // Validation: rejected with a pt-BR message (plain Error, not a storage failure), nothing changes.
  await assert.rejects(storage.saveStudentDocument(A, 'resume' as StudentDocumentKind, { markdown }), isValidation(/"cv" ou "linkedin"/));
  await assert.rejects(storage.saveStudentDocument(A, '../profile' as StudentDocumentKind, { markdown }), isValidation(/"cv" ou "linkedin"/));
  await assert.rejects(storage.saveStudentDocument(A, 'cv', { markdown: 'x'.repeat(30 * 1024 + 1) }), isValidation(/limite de 30 KB/));
  await assert.rejects(storage.saveStudentDocument(A, 'cv', { markdown: 'é'.repeat(15361) }), isValidation(/limite de 30 KB/));
  await assert.rejects(storage.saveStudentDocument(A, 'cv', { markdown: '  \n ' }), isValidation(/está vazio/));
  await assert.rejects(storage.saveStudentDocument(A, 'cv', null), isValidation(/Documento inválido/));
  assert.deepEqual(await storage.getStudentDocument(A, 'cv'), edited, 'a rejected save changes nothing');
  assert.equal(await storage.getStudentDocument(A, 'resume' as StudentDocumentKind), null);
  assert.equal(await storage.deleteStudentDocument(A, '../profile' as StudentDocumentKind), false);

  // The 30 KB limit is in UTF-8 bytes: exactly 30 KB of 2-byte characters fits.
  const full = await storage.saveStudentDocument(B, 'cv', { markdown: 'é'.repeat(15360), sourceName: 'cv.docx' });
  assert.deepEqual(await storage.getStudentDocument(B, 'cv'), full);
  // NUL never reaches the storage (Postgres would refuse it).
  const nul = await storage.saveStudentDocument(B, 'cv', { markdown: 'a\u0000b' });
  assert.equal(nul.markdown, 'ab');
  assert.deepEqual(await storage.getStudentDocument(B, 'cv'), nul);

  // Delete: true once, then false; the other user and kind stay.
  assert.equal(await storage.deleteStudentDocument(A, 'cv'), true);
  assert.equal(await storage.deleteStudentDocument(A, 'cv'), false);
  assert.equal(await storage.getStudentDocument(A, 'cv'), null);
  assert.deepEqual(await storage.getStudentDocument(B, 'linkedin'), bLinked);
  assert.equal(await storage.deleteStudentDocument(B, 'linkedin'), true);
  assert.equal(await storage.deleteStudentDocument(B, 'cv'), true);
  for (const u of [A, B]) for (const k of ['cv', 'linkedin'] as const) assert.equal(await storage.getStudentDocument(u, k), null);

  // Profile written before S6: projeto_star reads back as story 1; the next save is in the new shape.
  await o.writeOldProfile(A, OLD_PROFILE);
  const got = await storage.getProfile(A);
  assert.equal(got.exists, true);
  assert.equal(got.error, undefined);
  assert.deepEqual(got.profile, validateProfile(OLD_PROFILE));
  assert.deepEqual(got.profile!.stories, [
    { id: 'story-1', title: '', S: OLD_PROFILE.projeto_star.situacao, T: OLD_PROFILE.projeto_star.tarefa, A: OLD_PROFILE.projeto_star.acao, R: OLD_PROFILE.projeto_star.resultado },
  ]);
  assert.equal('projeto_star' in got.profile!, false);
  const resaved = await storage.saveProfile(A, got.profile);
  assert.deepEqual((await storage.getProfile(A)).profile, resaved);
}
