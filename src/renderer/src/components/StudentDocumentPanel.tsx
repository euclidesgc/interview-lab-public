import { useDeferredValue, useEffect, useId, useRef, useState } from 'react';
import type { StudentDocument, StudentDocumentKind } from '../../../shared/types';
import { MAX_STUDENT_DOCUMENT_BYTES, cleanDocumentText, utf8Bytes } from '../../../shared/studentDocuments';
// Types only: the extraction module (and its workers) is loaded on demand, when a file is picked.
import type { ExtractOptions, ExtractResult, ExtractWarning } from '../extract/textExtraction.ts';
import { cleanError } from '../interview';
import { Icon } from './Icon';
import { MarkdownPreview } from './MarkdownPreview';

// CV or LinkedIn as editable Markdown. The file is read in the student's browser (src/renderer/src/extract)
// and stays in memory only; only the Markdown text is saved to the account. Personal data: nothing
// here logs the text.

/** Local copy of `DOCUMENT_ACCEPT` (textExtraction.ts), so this screen does not import the module statically. */
export const DOCUMENT_ACCEPT = '.pdf,.docx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document';

type Columns = NonNullable<ExtractOptions['columns']>;

const KIND_LABEL: Record<StudentDocumentKind, string> = { cv: 'CV', linkedin: 'LinkedIn' };

const ERROR_TEXT: Record<string, string> = {
  'unsupported-type':
    'Esse arquivo não é PDF nem DOCX. Arquivos .doc antigos, imagens e apresentações não são aceitos: salve como PDF ou DOCX, ou cole o texto.',
  'too-large': 'O arquivo passa de 20 MB. Use uma versão menor ou cole o texto.',
  encrypted: 'O PDF está protegido por senha. Salve uma cópia sem senha ou cole o texto.',
  'invalid-file': 'Não conseguimos ler o arquivo; ele pode estar corrompido. Exporte de novo ou cole o texto.',
  timeout: 'A leitura demorou demais e foi interrompida. Tente de novo ou cole o texto.',
  aborted: 'A leitura foi cancelada.',
  'worker-failed': 'O navegador não conseguiu ler o arquivo. Recarregue a página e tente de novo, ou cole o texto.',
};

function pagesPhrase(pages: number[], one: string, many: string): string {
  const ps = [...new Set(pages)].sort((a, b) => a - b);
  if (ps.length === 1) return `${one} ${ps[0]}`;
  return `${many} ${ps.slice(0, -1).join(', ')} e ${ps[ps.length - 1]}`;
}

/** One pt-BR line per warning code (pages of the same code are joined). */
export function warningTexts(warnings: ExtractWarning[]): string[] {
  const byCode = new Map<string, number[]>();
  for (const w of warnings) {
    const list = byCode.get(w.code) ?? [];
    if (w.page) list.push(w.page);
    byCode.set(w.code, list);
  }
  const out: string[] = [];
  for (const [code, pages] of byCode) {
    const has = pages.length > 0;
    const da = has ? pagesPhrase(pages, 'da página', 'das páginas') : '';
    const na = has ? pagesPhrase(pages, 'na página', 'nas páginas') : '';
    switch (code) {
      case 'no-text':
        out.push('Não encontramos texto no arquivo. Parece um PDF escaneado (só imagem), e não lemos imagens. Cole o texto ou use outro arquivo.');
        break;
      case 'page-without-text':
        out.push(has ? `Não há texto ${na} (imagem ou página em branco).` : 'Algumas páginas não têm texto (imagem ou página em branco).');
        break;
      case 'table-columns':
        out.push(has ? `A tabela ${da} pode ter perdido colunas; confira.` : 'Uma tabela pode ter perdido colunas; confira.');
        break;
      case 'pages-skipped':
        out.push('Só parte das páginas foi lida (o limite é de 200 páginas).');
        break;
      case 'repeated-lines-removed':
        out.push('Tiramos cabeçalhos e rodapés que se repetiam nas páginas.');
        break;
      case 'docx-conversion':
        out.push('Parte do DOCX não foi convertida (imagens ou objetos, por exemplo); confira o texto.');
        break;
      case 'columns-split':
        out.push(has ? `Separamos as duas colunas ${da}; confira a ordem.` : 'Separamos as duas colunas do documento; confira a ordem.');
        break;
      default:
        out.push('A leitura avisou sobre algo que pode não ter sido convertido; confira o texto.');
    }
  }
  return out;
}

export function extractErrorText(e: unknown): string | null {
  const code = e && typeof e === 'object' && 'code' in e && (e as { name?: unknown }).name === 'ExtractError' ? String((e as { code: unknown }).code) : null;
  if (code === 'aborted') return null;
  if (code) return ERROR_TEXT[code] ?? 'Não conseguimos ler o arquivo. Tente de novo ou cole o texto.';
  return 'Não conseguimos carregar o leitor de arquivos. Verifique a conexão, recarregue a página e tente de novo, ou cole o texto.';
}

function formatKb(bytes: number): string {
  return (bytes / 1024).toLocaleString('pt-BR', { maximumFractionDigits: 1, minimumFractionDigits: bytes % 1024 ? 1 : 0 });
}

function formatWhen(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime()) || d.getTime() === 0) return '';
  return d.toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
}

type Status = { tone: 'ok' | 'error'; text: string } | null;
type Extracting = { name: string } | null;

export function StudentDocumentPanel({
  kind,
  onDirtyChange,
}: {
  kind: StudentDocumentKind;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const label = KIND_LABEL[kind];
  const ids = useId();
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saved, setSaved] = useState<StudentDocument | null>(null);
  const [markdown, setMarkdown] = useState('');
  const [sourceName, setSourceName] = useState('');
  const [source, setSource] = useState<'file' | 'paste'>('file');
  const [pasted, setPasted] = useState('');
  // The picked file stays in memory only (to re-read with other column settings); it is never uploaded.
  const [file, setFile] = useState<File | null>(null);
  const [fileKind, setFileKind] = useState<'pdf' | 'docx' | null>(null);
  const [columns, setColumns] = useState<Columns>('auto');
  const [extracting, setExtracting] = useState<Extracting>(null);
  const [extractError, setExtractError] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [replacedNote, setReplacedNote] = useState(false);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<Status>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const editorRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    let alive = true;
    window.api.web.documents
      .get(kind)
      .then((doc) => {
        if (!alive) return;
        setSaved(doc);
        setMarkdown(doc?.markdown ?? '');
        setSourceName(doc?.sourceName ?? '');
      })
      .catch((e) => {
        if (alive) setLoadError(cleanError(e));
      })
      .finally(() => {
        if (alive) setLoaded(true);
      });
    return () => {
      alive = false;
      abortRef.current?.abort();
    };
  }, [kind]);

  const dirty = loaded && (markdown !== (saved?.markdown ?? '') || (markdown !== '' && sourceName !== (saved?.sourceName ?? '')));
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  const deferred = useDeferredValue(markdown);
  const bytes = utf8Bytes(cleanDocumentText(deferred));
  const over = bytes - MAX_STUDENT_DOCUMENT_BYTES;
  const overNow = utf8Bytes(cleanDocumentText(markdown)) > MAX_STUDENT_DOCUMENT_BYTES;
  const empty = !markdown.trim();

  const edited = () => {
    setStatus((s) => (s?.tone === 'ok' ? null : s));
    setConfirmDelete(false);
  };

  const runExtraction = async (f: File, cols: Columns) => {
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setExtracting({ name: f.name });
    setExtractError(null);
    setWarnings([]);
    setReplacedNote(false);
    try {
      const mod = await import('../extract/textExtraction.ts');
      const opts: ExtractOptions = { columns: cols, signal: ctrl.signal };
      const r: ExtractResult = await mod.extractDocumentText(f, opts);
      if (ctrl.signal.aborted) return;
      setFileKind(r.kind);
      setWarnings(warningTexts(r.warnings));
      // Nothing read (e.g. a scanned PDF): keep what the editor has; the warning explains.
      if (!r.markdown.trim()) return;
      const hadText = markdown.trim() !== '';
      setMarkdown(r.markdown);
      setSourceName(f.name);
      setReplacedNote(hadText);
      edited();
    } catch (e) {
      if (ctrl.signal.aborted) return;
      setFile(null);
      setFileKind(null);
      setExtractError(extractErrorText(e));
    } finally {
      if (abortRef.current === ctrl) {
        abortRef.current = null;
        setExtracting(null);
      }
    }
  };

  const pickFile = (f: File | undefined) => {
    if (fileInputRef.current) fileInputRef.current.value = ''; // the same file can be picked again
    if (!f) return;
    setFile(f);
    setFileKind(null);
    void runExtraction(f, columns);
  };

  const toggleColumns = (on: boolean) => {
    const cols: Columns = on ? 'auto' : 'off';
    setColumns(cols);
    if (file) void runExtraction(file, cols);
  };

  const usePasted = () => {
    const text = pasted.replace(/\r\n?/g, '\n');
    if (!text.trim()) return;
    setReplacedNote(markdown.trim() !== '');
    setMarkdown(text);
    setSourceName('');
    setFile(null);
    setFileKind(null);
    setWarnings([]);
    setExtractError(null);
    setPasted('');
    edited();
    editorRef.current?.focus();
  };

  const discard = () => {
    setMarkdown(saved?.markdown ?? '');
    setSourceName(saved?.sourceName ?? '');
    setReplacedNote(false);
    setWarnings([]);
    edited();
  };

  const save = async () => {
    if (empty || overNow) return;
    setSaving(true);
    setStatus(null);
    try {
      const doc = await window.api.web.documents.save(kind, { markdown, sourceName });
      setSaved(doc);
      setMarkdown(doc.markdown);
      setSourceName(doc.sourceName);
      setReplacedNote(false);
      setLoadError(null);
      const time = new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
      setStatus({ tone: 'ok', text: `${label} salvo às ${time}.` });
    } catch (e) {
      setStatus({ tone: 'error', text: `Não foi possível salvar: ${cleanError(e)}` });
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    setDeleting(true);
    setStatus(null);
    try {
      await window.api.web.documents.remove(kind);
      abortRef.current?.abort();
      setSaved(null);
      setMarkdown('');
      setSourceName('');
      setFile(null);
      setFileKind(null);
      setWarnings([]);
      setReplacedNote(false);
      setConfirmDelete(false);
      setStatus({ tone: 'ok', text: `${label} apagado da sua conta.` });
    } catch (e) {
      setStatus({ tone: 'error', text: `Não foi possível apagar: ${cleanError(e)}` });
    } finally {
      setDeleting(false);
    }
  };

  const editorId = `${ids}-editor`;
  const counterId = `${ids}-counter`;
  const pasteId = `${ids}-paste`;
  const columnsId = `${ids}-columns`;
  const savedWhen = saved ? formatWhen(saved.updatedAt) : '';

  return (
    <div className="doc-panel">
      <p className="hint">
        {kind === 'linkedin'
          ? 'Use o PDF que o LinkedIn exporta (no seu perfil: Mais → Salvar como PDF) ou cole o texto. Não buscamos nada no site do LinkedIn.'
          : 'Envie o seu currículo em PDF ou DOCX, ou cole o texto. Depois, revise o Markdown antes de salvar.'}
      </p>
      <p className="hint">
        Só o texto é guardado, na sua conta. O arquivo original não sai do seu computador. O texto do CV não vai inteiro para a
        entrevista: só o Cartão.
      </p>

      {loadError && <p className="notice notice--error">Não foi possível carregar o {label} salvo: {loadError}</p>}

      {!loaded ? (
        <p className="hint">Carregando…</p>
      ) : (
        <>
          <div className="doc-panel__saved">
            {saved ? (
              <>
                <strong>Salvo na sua conta</strong>
                {saved.sourceName ? <span>de {saved.sourceName}</span> : <span>texto colado</span>}
                {savedWhen && <span>· atualizado em {savedWhen}</span>}
              </>
            ) : (
              <span>Nenhum {label} salvo ainda.</span>
            )}
          </div>

          <fieldset className="form-card doc-panel__source">
            <legend>De onde vem o texto</legend>
            <div className="doc-panel__choices" role="group" aria-label="Origem do texto">
              <button
                type="button"
                className={`btn btn--outline${source === 'file' ? ' doc-panel__choice--on' : ''}`}
                aria-pressed={source === 'file'}
                onClick={() => {
                  setSource('file');
                  fileInputRef.current?.click();
                }}
                disabled={!!extracting}
              >
                Escolher PDF ou DOCX
              </button>
              <button
                type="button"
                className={`btn btn--outline${source === 'paste' ? ' doc-panel__choice--on' : ''}`}
                aria-pressed={source === 'paste'}
                onClick={() => setSource('paste')}
              >
                Colar texto
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept={DOCUMENT_ACCEPT}
                className="doc-panel__file"
                tabIndex={-1}
                aria-hidden="true"
                onChange={(e) => pickFile(e.target.files?.[0])}
              />
            </div>

            {source === 'file' && (
              <div className="field field--wide">
                {file && fileKind && !extracting && <span className="field__hint">Arquivo lido: {file.name}</span>}
                {fileKind === 'pdf' && file && (
                  <label className="doc-panel__toggle" htmlFor={columnsId}>
                    <input
                      id={columnsId}
                      type="checkbox"
                      checked={columns === 'auto'}
                      disabled={!!extracting}
                      onChange={(e) => toggleColumns(e.target.checked)}
                    />
                    Separar colunas (CV com barra lateral)
                  </label>
                )}
                {fileKind === 'pdf' && file && (
                  <span className="field__hint">Trocar esta opção lê o arquivo de novo e substitui o texto do editor, com as suas edições.</span>
                )}
              </div>
            )}

            {source === 'paste' && (
              <div className="field field--wide">
                <label htmlFor={pasteId}>Cole o texto aqui</label>
                <span className="field__hint">Ele vira o Markdown como está; dá para ajustar no editor abaixo.</span>
                <textarea id={pasteId} value={pasted} onChange={(e) => setPasted(e.target.value)} rows={5} />
                <div>
                  <button type="button" className="btn btn--outline" onClick={usePasted} disabled={!pasted.trim()}>
                    Usar este texto
                  </button>
                </div>
              </div>
            )}

            {extracting && (
              <p className="notice doc-panel__progress" role="status">
                Lendo o arquivo no seu navegador… o arquivo não é enviado.
              </p>
            )}
            {extractError && (
              <p className="notice notice--error doc-panel__wide" role="alert">
                {extractError}
              </p>
            )}
            {warnings.length > 0 && (
              <ul className="notice notice--soft doc-panel__warnings" aria-label="Avisos da leitura">
                {warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            )}
            {replacedNote && (
              <p className="hint doc-panel__wide">
                O texto do editor foi substituído.{saved && ' Para voltar ao que está salvo, use Descartar alterações.'}
              </p>
            )}
          </fieldset>

          <div className="doc-panel__editor">
            <div className="field">
              <label htmlFor={editorId}>
                Markdown {dirty && <span className="doc-panel__dirty">· alterações não salvas</span>}
              </label>
              <textarea
                id={editorId}
                ref={editorRef}
                className="doc-panel__textarea"
                value={markdown}
                onChange={(e) => {
                  setMarkdown(e.target.value);
                  edited();
                }}
                spellCheck={false}
                aria-describedby={counterId}
                placeholder={'# Seu nome\n\n## Experiência\n- …'}
              />
              <span id={counterId} className={`doc-panel__counter${over > 0 ? ' doc-panel__counter--over' : ''}`} aria-live="polite">
                {over > 0
                  ? `${formatKb(bytes)} KB de ${MAX_STUDENT_DOCUMENT_BYTES / 1024} KB. Corte pelo menos ${(Math.ceil(over / 102.4) / 10).toLocaleString('pt-BR')} KB para salvar.`
                  : `${formatKb(bytes)} KB de ${MAX_STUDENT_DOCUMENT_BYTES / 1024} KB`}
              </span>
            </div>
            <section className="doc-panel__preview" aria-label={`Pré-visualização do ${label}`}>
              <span className="doc-panel__preview-label" aria-hidden="true">
                Pré-visualização
              </span>
              <div className="md-preview">
                <MarkdownPreview markdown={deferred} />
              </div>
            </section>
          </div>

          <div className="profile-form__actions">
            <button type="button" className="btn btn--primary" onClick={() => void save()} disabled={saving || empty || overNow || !dirty}>
              {saving ? 'Salvando…' : `Salvar ${label}`}
            </button>
            {dirty && saved && (
              <button type="button" className="btn btn--ghost" onClick={discard}>
                Descartar alterações
              </button>
            )}
            {saved && !confirmDelete && (
              <button type="button" className="btn btn--ghost doc-panel__delete" onClick={() => setConfirmDelete(true)}>
                Apagar
              </button>
            )}
            {confirmDelete && (
              <span className="doc-panel__confirm" role="group" aria-label={`Confirmar apagar o ${label}`}>
                <span>Apagar mesmo?</span>
                <button type="button" className="btn btn--danger" onClick={() => void remove()} disabled={deleting}>
                  {deleting ? 'Apagando…' : 'Sim, apagar'}
                </button>
                <button type="button" className="btn btn--ghost" onClick={() => setConfirmDelete(false)} disabled={deleting}>
                  Cancelar
                </button>
              </span>
            )}
            {empty && <span className="hint">{saved ? `Para tirar o ${label} da sua conta, use Apagar.` : 'Envie um arquivo ou cole o texto para salvar.'}</span>}
            {status && (
              <p
                className={status.tone === 'ok' ? 'profile-form__saved' : 'notice notice--error'}
                role={status.tone === 'ok' ? 'status' : 'alert'}
              >
                {status.tone === 'ok' && <Icon name="check" size={18} />}
                {status.text}
              </p>
            )}
          </div>
        </>
      )}
    </div>
  );
}
