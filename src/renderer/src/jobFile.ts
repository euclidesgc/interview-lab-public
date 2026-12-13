// Job posting from a PDF or DOCX file ("Vagas"): what the screen does with the text the in-browser
// extraction (src/renderer/src/extract) returned. Pure, so it is unit-tested in Node; the screen adds the
// pt-BR warning lines (StudentDocumentPanel.warningTexts) and the file reading itself.
//
// The file is never uploaded: only this text goes into the job's Markdown field, as if it were pasted.

import { MAX_JOB_MARKDOWN_BYTES } from '../../shared/jobTargets.ts';
import { cleanDocumentText, utf8Bytes } from '../../shared/studentDocuments.ts';

export type JobFileText =
  | { ok: true; markdown: string; bytes: number; over: boolean; overText: string | null }
  | { ok: false; error: string };

export const JOB_FILE_NO_TEXT =
  'Não encontramos texto no arquivo. Parece um PDF escaneado (só imagem), e não lemos imagens. Cole o texto da vaga ou use outro arquivo.';

const kb = (bytes: number) => (bytes / 1024).toLocaleString('pt-BR', { maximumFractionDigits: 1, minimumFractionDigits: 1 });

/**
 * The extracted Markdown as the job's text. Empty (a scanned PDF, a blank file) is an error and the
 * field keeps what it had. Over the 30 KB limit the text still goes into the field (the student cuts it;
 * saving refuses until then), with a line saying by how much.
 */
export function jobTextFromFile(markdown: string): JobFileText {
  const text = cleanDocumentText(markdown).replace(/^\s*\n/, '');
  if (!text.trim()) return { ok: false, error: JOB_FILE_NO_TEXT };
  const bytes = utf8Bytes(text);
  const over = bytes > MAX_JOB_MARKDOWN_BYTES;
  return {
    ok: true,
    markdown: text,
    bytes,
    over,
    overText: over
      ? `O texto do arquivo tem ${kb(bytes)} KB, acima do limite de ${MAX_JOB_MARKDOWN_BYTES / 1024} KB. Corte o que não ajuda na entrevista (benefícios, sobre a empresa) antes de salvar.`
      : null,
  };
}

/** Only the base name (no path), for the "Texto lido de …" line. */
export function fileLabel(name: string): string {
  return name.replace(/[\u0000-\u001f\u007f]/g, '').split(/[\\/]/).pop()?.trim().slice(0, 120) ?? '';
}
