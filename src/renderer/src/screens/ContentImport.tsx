// "Conteúdo → Importar de PDF/texto" (admin): bring a text in, let the admin's own Claude draft a theme
// or a level pack from it, review the draft in the editor fields, and save it (plan, sections 4.4 and 6).
//
// 1 Fonte    PDF/DOCX read in the browser (the file never leaves it) or pasted text; the target.
// 2 Texto    the extracted text, editable; PDF page range and repeated header cleanup.
// 3 Rascunho the import is created with the text; the admin runs the MCP prompt `draft-content` in
//            Claude Code (this screen polls: there is no live event) or copies the request into any
//            Claude and pastes the JSON back.
// 4 Revisão  source text next to the proposed fields (the S4 editor panels); save or discard.
//
// Saving (apply) or discarding erases the source text on the server. A theme is saved as an unpublished
// draft; a level pack has no versions, so it goes live on save, and the screen says so before.

import { useEffect, useMemo, useRef, useState } from 'react';
import { CEFR_LEVELS, THEME_ID_RE, type CefrLevel, type Theme, type ThemeLevelPack } from '../../../shared/themes';
import type { ThemeListItem } from '../../../shared/themeAdmin';
import { validateDraft, type ContentImport as Import, type ContentImportSummary, type SupportedTarget } from '../../../shared/contentImports';
// Types only: the extraction module (and its workers) loads on demand, when a file is picked.
import type { DocumentLayout, ExtractResult } from '../extract/textExtraction.ts';
import { DOCUMENT_ACCEPT, extractErrorText, warningTexts } from '../components/StudentDocumentPanel';
import { CoreTab, Field, PackTab, cleanPack, cleanTheme } from './Content';

const api = () => window.api.web.contentImports;
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** The command the admin runs in Claude Code (the production connector is called "interview-lab"). */
export const DRAFT_COMMAND = '/mcp__interview-lab__draft-content';
const POLL_MS = 2500;

type Step = 'source' | 'text' | 'draft' | 'review' | 'done';
type Done = { target: SupportedTarget; themeId: string | null; discarded: boolean };

interface Extracted {
  layout: DocumentLayout;
  kind: 'pdf' | 'docx';
  pageCount: number;
}

const STEPS: { id: Exclude<Step, 'done'>; label: string }[] = [
  { id: 'source', label: '1 Fonte' },
  { id: 'text', label: '2 Texto' },
  { id: 'draft', label: '3 Rascunho' },
  { id: 'review', label: '4 Revisão' },
];

const targetText = (i: Pick<Import, 'target' | 'params'>) =>
  i.target === 'level-pack' ? `Apoio ${i.params.level ?? '?'} para o tema ${i.params.themeId ?? '?'}` : i.target === 'theme' ? 'Novo tema' : i.target;

/** What apply accepts: the editor's Theme without the fields the server fills in. */
function themeDraftOf(t: Theme): Record<string, unknown> {
  const { status: _s, version: _v, sourceLabel: _l, legacyRules: _r, ...rest } = cleanTheme(t);
  return rest;
}

export function ContentImport({
  themes: initialThemes,
  grammarPointIds,
  onClose,
  onDirtyChange,
}: {
  themes: ThemeListItem[];
  grammarPointIds: string[];
  /** Back to the list; with a theme id, open that theme in the editor. */
  onClose(themeId?: string): void;
  onDirtyChange(dirty: boolean): void;
}) {
  // Reloaded with the open imports: a save here may have added a theme or a pack.
  const [themes, setThemes] = useState<ThemeListItem[]>(initialThemes);
  const [step, setStep] = useState<Step>('source');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // 1 Fonte
  const [target, setTarget] = useState<SupportedTarget>('theme');
  const [packThemeId, setPackThemeId] = useState(initialThemes[0]?.id ?? '');
  const [packLevel, setPackLevel] = useState<CefrLevel>('A1');
  const [sourceMode, setSourceMode] = useState<'file' | 'paste'>('file');
  const [pasted, setPasted] = useState('');
  const [extracting, setExtracting] = useState<string | null>(null);
  const [open, setOpen] = useState<ContentImportSummary[] | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  // 2 Texto
  const [text, setText] = useState('');
  const [sourceLabel, setSourceLabel] = useState('');
  const [extracted, setExtracted] = useState<Extracted | null>(null);
  const [pageFrom, setPageFrom] = useState(1);
  const [pageTo, setPageTo] = useState(1);
  const [stripRepeated, setStripRepeated] = useState(true);
  const [textWarnings, setTextWarnings] = useState<string[]>([]);
  /** The text was edited by hand since the last extraction or rebuild. */
  const [textEdited, setTextEdited] = useState(false);

  // 3 Rascunho / 4 Revisão
  const [imp, setImp] = useState<Import | null>(null);
  const [promptText, setPromptText] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [reply, setReply] = useState('');
  const [theme, setTheme] = useState<Theme | null>(null);
  const [pack, setPack] = useState<ThemeLevelPack | null>(null);
  const [packTheme, setPackTheme] = useState<Theme | null>(null);
  /** Levels with a pack on the theme, read when the review opens (fresher than the list). */
  const [packLevels, setPackLevels] = useState<CefrLevel[] | null>(null);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [edited, setEdited] = useState(false);
  const [liveAck, setLiveAck] = useState(false);
  const [done, setDone] = useState<Done | null>(null);

  const dirty = step === 'text' || (step === 'review' && edited);
  useEffect(() => {
    onDirtyChange(dirty);
  }, [dirty, onDirtyChange]);

  const loadOpen = () => {
    window.api.web.themes
      .list()
      .then((r) => {
        setThemes(r.themes);
        setPackThemeId((cur) => (r.themes.some((t) => t.id === cur) ? cur : (r.themes[0]?.id ?? '')));
      })
      .catch(() => {}); // the list from the parent stays
    return api()
      .list()
      // Job cross-references are continued in "Vagas" and CV stories in "Seu perfil", not here.
      .then((r) => setOpen(r.imports.filter((i) => (i.status === 'pending' || i.status === 'drafted') && i.target !== 'job' && i.target !== 'cv')))
      .catch((e) => setError(errMsg(e)));
  };
  useEffect(() => {
    void loadOpen();
    return () => abortRef.current?.abort();
  }, []);

  const themeIds = useMemo(() => themes.map((t) => t.id), [themes]);
  const existingPack = (themeId: string | undefined, level: CefrLevel | undefined) =>
    !!themeId && !!level && !!themes.find((t) => t.id === themeId)?.packLevels.includes(level);

  // ---------------------------------------------------------------- 1 → 2

  const pickFile = async (f: File) => {
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setError(null);
    setExtracting(f.name);
    try {
      const mod = await import('../extract/textExtraction.ts');
      const r: ExtractResult = await mod.extractDocumentText(f, { signal: ctrl.signal });
      if (ctrl.signal.aborted) return;
      setTextWarnings(warningTexts(r.warnings));
      setExtracted({ layout: r.layout, kind: r.kind, pageCount: r.pageCount });
      setPageFrom(1);
      setPageTo(Math.max(1, r.pageCount));
      setStripRepeated(true);
      setText(r.markdown);
      setTextEdited(false);
      setSourceLabel(f.name);
      setStep('text');
    } catch (e) {
      if (ctrl.signal.aborted) return;
      const msg = extractErrorText(e);
      if (msg) setError(msg);
    } finally {
      if (abortRef.current === ctrl) {
        abortRef.current = null;
        setExtracting(null);
      }
    }
  };

  const usePasted = () => {
    setError(null);
    if (!pasted.trim()) {
      setError('Cole um texto antes de continuar.');
      return;
    }
    setExtracted(null);
    setTextWarnings([]);
    setText(pasted);
    setTextEdited(false);
    setSourceLabel('texto colado');
    setStep('text');
  };

  /** Rebuilds the text from the layout (page range, header cleanup) without reading the file again. */
  const rebuild = async (from: number, to: number, strip: boolean) => {
    if (!extracted) return;
    if (textEdited && !window.confirm('Refazer o texto a partir do arquivo? As edições feitas aqui se perdem.')) return;
    const mod = await import('../extract/textExtraction.ts');
    const a = Math.max(1, Math.min(from, to));
    const b = Math.min(extracted.pageCount, Math.max(from, to));
    const r = mod.layoutToMarkdown(extracted.layout, { stripRepeated: strip, pageRange: extracted.kind === 'pdf' ? { from: a, to: b } : undefined });
    setPageFrom(a);
    setPageTo(b);
    setStripRepeated(strip);
    setText(r.markdown);
    setTextEdited(false);
    setTextWarnings(warningTexts(r.warnings));
  };

  // ---------------------------------------------------------------- 2 → 3

  const create = async () => {
    setError(null);
    if (!text.trim()) {
      setError('O texto está vazio.');
      return;
    }
    if (target === 'level-pack' && !packThemeId) {
      setError('Escolha o tema do apoio.');
      return;
    }
    setBusy(true);
    try {
      const r = await api().create({
        target,
        sourceText: text,
        sourceLabel,
        ...(target === 'level-pack' ? { themeId: packThemeId, level: packLevel } : {}),
      });
      enterImport(r.import);
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  /** Shows an import at its step: waiting for a draft, or the review. */
  const enterImport = (i: Import) => {
    setImp(i);
    setPromptText(null);
    setCopied(false);
    setReply('');
    setReviewError(null);
    setEdited(false);
    setLiveAck(false);
    if (i.status === 'drafted') void startReview(i);
    else setStep('draft');
  };

  const resume = async (id: string) => {
    setError(null);
    try {
      enterImport((await api().get(id)).import);
    } catch (e) {
      setError(errMsg(e));
    }
  };

  // ---------------------------------------------------------------- 3: waiting for the draft

  useEffect(() => {
    if (step !== 'draft' || !imp || imp.status !== 'pending') return;
    let alive = true;
    const id = imp.id;
    const timer = window.setInterval(() => {
      api()
        .get(id)
        .then((r) => {
          if (!alive) return;
          if (r.import.status === 'drafted') enterImport(r.import);
          else if (r.import.status !== 'pending') {
            setImp(r.import);
            setError('Esta importação foi fechada em outra aba.');
          }
        })
        .catch(() => {}); // a missed poll is retried on the next tick
    }, POLL_MS);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [step, imp?.id, imp?.status]);

  const showPrompt = async () => {
    if (!imp) return;
    setError(null);
    try {
      setPromptText((await api().prompt(imp.id)).text);
    } catch (e) {
      setError(errMsg(e));
    }
  };

  const copyPrompt = async () => {
    if (promptText === null) return;
    try {
      await navigator.clipboard.writeText(promptText);
      setCopied(true);
    } catch {
      setError('Não foi possível copiar; selecione o texto do pedido e copie à mão.');
    }
  };

  const sendReply = async () => {
    if (!imp) return;
    setError(null);
    if (!reply.trim()) {
      setError('Cole a resposta da IA (o JSON) antes de enviar.');
      return;
    }
    setBusy(true);
    try {
      const r = await api().submitReply(imp.id, reply);
      enterImport(r.import);
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  // ---------------------------------------------------------------- 4: review

  const startReview = async (i: Import) => {
    setStep('review');
    setTheme(null);
    setPack(null);
    setPackTheme(null);
    setPackLevels(null);
    try {
      if (i.target === 'theme') {
        // Ids are checked on save (the theme list may have changed since the draft).
        const v = validateDraft(i, i.draft, { grammarPointIds });
        if (v.target === 'theme') setTheme(structuredClone(v.value));
      } else if (i.target === 'level-pack' && i.params.themeId) {
        const detail = await window.api.web.themes.get(i.params.themeId);
        const v = validateDraft(i, i.draft, { theme: detail.theme, grammarPointIds });
        setPackTheme(detail.theme);
        setPackLevels(detail.packs.map((p) => p.level));
        if (v.target === 'level-pack') setPack(structuredClone(v.value));
      }
    } catch (e) {
      setReviewError(`O rascunho não abre no editor: ${errMsg(e)} Descarte a importação ou peça outro rascunho.`);
    }
  };

  const updateTheme = (fn: (t: Theme) => void) => {
    setEdited(true);
    setTheme((prev) => {
      if (!prev) return prev;
      const n = structuredClone(prev);
      fn(n);
      return n;
    });
  };
  const updatePack = (fn: (p: ThemeLevelPack) => void) => {
    setEdited(true);
    setPack((prev) => {
      if (!prev) return prev;
      const n = structuredClone(prev);
      fn(n);
      return n;
    });
  };

  const packWillReplace =
    imp?.target === 'level-pack'
      ? packLevels
        ? !!imp.params.level && packLevels.includes(imp.params.level)
        : existingPack(imp.params.themeId, imp.params.level)
      : existingPack(packThemeId, packLevel);

  const save = async () => {
    if (!imp) return;
    setReviewError(null);
    let draft: unknown;
    try {
      if (imp.target === 'theme' && theme) {
        draft = themeDraftOf(theme);
        validateDraft(imp, draft, { existingThemeIds: themeIds, grammarPointIds });
      } else if (imp.target === 'level-pack' && pack && packTheme) {
        if (!liveAck) {
          setReviewError('Marque que entendeu que o apoio vai ao ar na hora antes de salvar.');
          return;
        }
        draft = cleanPack(pack);
        validateDraft(imp, draft, { theme: packTheme, grammarPointIds });
      } else return;
    } catch (e) {
      setReviewError(errMsg(e));
      return;
    }
    setBusy(true);
    try {
      const replace = imp.target === 'level-pack' && packWillReplace;
      const r = await api().apply(imp.id, { draft, ...(replace ? { replace: true } : {}) });
      setImp(r.import);
      setDone({ target: imp.target as SupportedTarget, themeId: imp.target === 'theme' && theme ? theme.id : imp.params.themeId ?? null, discarded: false });
      setStep('done');
    } catch (e) {
      setReviewError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  const discard = async (id = imp?.id) => {
    if (!id) return;
    setError(null);
    setReviewError(null);
    setBusy(true);
    try {
      const r = await api().discard(id);
      if (imp?.id === id) {
        setImp(r.import);
        setDone({ target: r.import.target as SupportedTarget, themeId: null, discarded: true });
        setStep('done');
      } else void loadOpen();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  const restart = () => {
    setStep('source');
    setImp(null);
    setDone(null);
    setText('');
    setPasted('');
    setExtracted(null);
    setTheme(null);
    setPack(null);
    setError(null);
    void loadOpen();
  };

  // ---------------------------------------------------------------- view

  const stepIndex = STEPS.findIndex((s) => s.id === step);

  return (
    <main className="content__body content-import">
      <div className="content__head">
        <h1>Importar de PDF ou texto</h1>
        <div className="content__actions">
          <button
            className="btn btn--ghost"
            name="import-back"
            onClick={() => {
              if (dirty && !window.confirm('Há texto ou edições não salvos nesta importação. Voltar aos temas e perdê-los?')) return;
              onClose();
            }}
          >
            Voltar aos temas
          </button>
        </div>
      </div>

      <ol className="content-import__steps" aria-label="Etapas">
        {STEPS.map((s, i) => (
          <li key={s.id} className={i === stepIndex ? 'is-current' : i < stepIndex || step === 'done' ? 'is-done' : ''} aria-current={i === stepIndex ? 'step' : undefined}>
            {s.label}
          </li>
        ))}
      </ol>

      {error && (
        <p className="notice notice--error" role="alert" data-testid="import-error">
          {error}
        </p>
      )}

      {step === 'source' && (
        <>
          {open && open.length > 0 && (
            <section className="content-card" data-testid="open-imports">
              <h2>Importações abertas</h2>
              <p className="hint">O texto delas fica guardado até você salvar ou descartar.</p>
              <ul className="content-import__open">
                {open.map((i) => (
                  <li key={i.id} data-import-id={i.id}>
                    <span>
                      <strong>{targetText(i)}</strong> · {i.sourceLabel || 'sem rótulo'} · {i.status === 'drafted' ? 'rascunho pronto' : 'aguardando a IA'}
                    </span>
                    <button className="content-mini" name="resume-import" onClick={() => void resume(i.id)}>
                      Continuar
                    </button>
                    <button className="content-mini" name="discard-open-import" disabled={busy} onClick={() => void discard(i.id)}>
                      Descartar
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}

          <section className="content-card">
            <h2>Destino</h2>
            <div className="content-grid">
              <Field label="O que o texto vira">
                <select name="import-target" value={target} onChange={(e) => setTarget(e.target.value as SupportedTarget)}>
                  <option value="theme">Novo tema (salvo como rascunho)</option>
                  <option value="level-pack" disabled={!themes.length}>
                    Apoio de nível para um tema
                  </option>
                </select>
              </Field>
              {target === 'level-pack' && (
                <>
                  <Field label="Tema">
                    <select name="import-theme" value={packThemeId} onChange={(e) => setPackThemeId(e.target.value)}>
                      {themes.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.title} ({t.id})
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Field label="Nível">
                    <select name="import-level" value={packLevel} onChange={(e) => setPackLevel(e.target.value as CefrLevel)}>
                      {CEFR_LEVELS.map((l) => (
                        <option key={l} value={l}>
                          {l}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <p className="notice notice--soft content-field--wide">
                    Apoios de nível não têm versão: quando você salvar a revisão, o apoio vai ao ar na hora.
                    {packWillReplace && ` Este tema já tem um apoio ${packLevel}; ele será substituído.`}
                  </p>
                </>
              )}
            </div>
          </section>

          <section className="content-card">
            <h2>Fonte</h2>
            <div className="content-import__modes" role="radiogroup" aria-label="Fonte">
              <label className="content-check">
                <input type="radio" name="import-source" value="file" checked={sourceMode === 'file'} onChange={() => setSourceMode('file')} />
                Arquivo PDF ou DOCX
              </label>
              <label className="content-check">
                <input type="radio" name="import-source" value="paste" checked={sourceMode === 'paste'} onChange={() => setSourceMode('paste')} />
                Colar texto
              </label>
            </div>
            {sourceMode === 'file' ? (
              <>
                <input
                  type="file"
                  name="import-file"
                  accept={DOCUMENT_ACCEPT}
                  disabled={!!extracting}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = '';
                    if (f) void pickFile(f);
                  }}
                />
                <p className="hint">{extracting ? `Lendo ${extracting}…` : 'O arquivo é lido aqui no navegador e não sobe para o servidor; só o texto sobe, e ele é apagado quando você salvar ou descartar.'}</p>
              </>
            ) : (
              <>
                <textarea name="import-paste" rows={10} value={pasted} onChange={(e) => setPasted(e.target.value)} placeholder="Cole aqui o texto do material, do roteiro…" />
                <button className="btn btn--primary" name="import-use-paste" onClick={usePasted}>
                  Continuar
                </button>
              </>
            )}
          </section>
        </>
      )}

      {step === 'text' && (
        <section className="content-card">
          <h2>Texto {sourceLabel && <span className="hint">({sourceLabel})</span>}</h2>
          {extracted && (
            <div className="content-grid">
              {extracted.kind === 'pdf' && (
                <>
                  <Field label={`Da página (de ${extracted.pageCount})`}>
                    <input name="import-page-from" type="number" min={1} max={extracted.pageCount} value={pageFrom} onChange={(e) => setPageFrom(Number(e.target.value) || 1)} />
                  </Field>
                  <Field label="Até a página">
                    <input name="import-page-to" type="number" min={1} max={extracted.pageCount} value={pageTo} onChange={(e) => setPageTo(Number(e.target.value) || 1)} />
                  </Field>
                </>
              )}
              <label className="content-check">
                <input type="checkbox" name="import-strip" checked={stripRepeated} onChange={(e) => setStripRepeated(e.target.checked)} />
                Limpar cabeçalhos repetidos
              </label>
              <button className="btn btn--ghost" name="import-rebuild" onClick={() => void rebuild(pageFrom, pageTo, stripRepeated)}>
                Refazer o texto
              </button>
            </div>
          )}
          {textWarnings.length > 0 && (
            <ul className="content-import__warnings" data-testid="text-warnings">
              {textWarnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          )}
          <textarea
            name="import-text"
            rows={18}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              setTextEdited(true);
            }}
          />
          <p className="hint">
            {text.length.toLocaleString('pt-BR')} caracteres. Destino: {target === 'theme' ? 'novo tema' : `apoio ${packLevel} do tema ${packThemeId}`}. Ao continuar, o texto sobe para o seu agente de IA
            rascunhar.
          </p>
          <div className="content__actions">
            <button className="btn btn--ghost" name="import-text-back" onClick={() => setStep('source')}>
              Voltar
            </button>
            <button className="btn btn--primary" name="import-create" disabled={busy} onClick={() => void create()}>
              Pedir o rascunho
            </button>
          </div>
        </section>
      )}

      {step === 'draft' && imp && (
        <section className="content-card" data-testid="draft-step">
          <h2>Rascunho · {targetText(imp)}</h2>
          <p className="content-import__status" data-status={imp.status} aria-live="polite">
            {imp.status === 'pending' ? 'Aguardando o seu agente de IA…' : 'Importação fechada.'}
          </p>
          <p>No seu agente de IA, com o conector do Interview Lab, use o prompt <code>draft-content</code>. No Claude Code:</p>
          <p>
            <code className="content-import__command">{DRAFT_COMMAND}</code>
          </p>
          <p className="hint">Esta tela confere sozinha a cada poucos segundos e abre a revisão quando o rascunho chegar.</p>

          <details className="content-import__fallback" onToggle={(e) => {
              if (e.currentTarget.open && promptText === null) void showPrompt();
            }}>
            <summary>Sem o conector? Copie o pedido para qualquer IA e cole a resposta</summary>
            <div className="content__actions">
              <button className="btn btn--ghost" name="import-copy-prompt" disabled={promptText === null} onClick={() => void copyPrompt()}>
                {copied ? 'Copiado' : 'Copiar pedido'}
              </button>
            </div>
            <textarea name="import-prompt" rows={8} readOnly value={promptText ?? 'Carregando…'} onFocus={(e) => e.currentTarget.select()} />
            <Field label="Resposta da IA (JSON)" wide>
              <textarea name="import-reply" rows={8} value={reply} onChange={(e) => setReply(e.target.value)} placeholder='{"draft": {...}, "uncertain": [...]}' />
            </Field>
            <button className="btn btn--primary" name="import-send-reply" disabled={busy} onClick={() => void sendReply()}>
              Enviar resposta
            </button>
          </details>

          <div className="content__actions">
            <button className="btn btn--ghost" name="import-discard" disabled={busy} onClick={() => void discard()}>
              Descartar importação
            </button>
          </div>
        </section>
      )}

      {step === 'review' && imp && (
        <>
          <div className="content__head">
            <h2 style={{ margin: 0 }}>Revisão · {targetText(imp)}</h2>
            <div className="content__actions">
              <button className="btn btn--ghost" name="import-discard" disabled={busy} onClick={() => void discard()}>
                Descartar
              </button>
              <button className="btn btn--primary" name="import-save" disabled={busy || (!theme && !pack) || (imp.target === 'level-pack' && !liveAck)} onClick={() => void save()}>
                {imp.target === 'level-pack' ? 'Salvar apoio (vai ao ar)' : 'Salvar como rascunho'}
              </button>
            </div>
          </div>
          <p className="hint">Ao salvar ou descartar, o texto-fonte é apagado do servidor.{imp.target === 'theme' && ' O tema fica como rascunho; publicar é outro clique, no editor.'}</p>

          {imp.target === 'level-pack' && (
            <div className="notice notice--error content-import__live" data-testid="live-warning">
              <p>
                <strong>Atenção: este apoio vai ao ar assim que você salvar.</strong> Apoios de nível não têm versão nem rascunho: as próximas entrevistas do tema{' '}
                {imp.params.themeId} no nível {imp.params.level} (e acima, até o próximo apoio) já usam o que estiver aqui.
                {packWillReplace && ` O apoio ${imp.params.level} atual deste tema será substituído.`}
              </p>
              <label className="content-check">
                <input type="checkbox" name="import-live-ack" checked={liveAck} onChange={(e) => setLiveAck(e.target.checked)} />
                Entendi; quero colocar este apoio no ar ao salvar.
              </label>
            </div>
          )}

          {reviewError && (
            <p className="notice notice--error" role="alert" data-testid="review-error">
              {reviewError}
            </p>
          )}

          {imp.review && (imp.review.uncertain.length > 0 || imp.review.warnings.length > 0) && (
            <section className="content-card" data-testid="review-notes">
              <h2>Confira</h2>
              <ul className="content-import__warnings">
                {imp.review.uncertain.map((u) => (
                  <li key={`u-${u.field}`}>
                    <code>{u.field}</code>: {u.note || 'a IA marcou como incerto.'}
                  </li>
                ))}
                {imp.review.warnings.map((w) => (
                  <li key={`w-${w}`}>{w}</li>
                ))}
              </ul>
            </section>
          )}

          <div className="content-import__review">
            <section className="content-card content-import__source">
              <h2>Texto-fonte {imp.sourceLabel && <span className="hint">({imp.sourceLabel})</span>}</h2>
              <pre data-testid="review-source">{imp.sourceText ?? ''}</pre>
            </section>
            <div className="content-import__fields">
              {imp.target === 'theme' && theme && (
                <>
                  <section className="content-card">
                    <h2>Id do novo tema</h2>
                    <Field label="Id (kebab-case, único)">
                      <input
                        name="import-theme-id"
                        value={theme.id}
                        onChange={(e) => updateTheme((t) => void (t.id = e.target.value.trim()))}
                        aria-invalid={!THEME_ID_RE.test(theme.id) || themeIds.includes(theme.id)}
                      />
                    </Field>
                    {themeIds.includes(theme.id) && <p className="notice notice--error">Já existe um tema com este id; escolha outro.</p>}
                  </section>
                  <CoreTab theme={theme} update={updateTheme} grammarPointIds={grammarPointIds} />
                </>
              )}
              {imp.target === 'level-pack' && pack && packTheme && <PackTab pack={pack} theme={packTheme} saved={false} dirty={edited} busy={busy} update={updatePack} />}
            </div>
          </div>
        </>
      )}

      {step === 'done' && done && (
        <section className="content-card" data-testid="import-done">
          {done.discarded ? (
            <p>Importação descartada. O texto-fonte e o rascunho foram apagados.</p>
          ) : done.target === 'theme' ? (
            <p>
              Tema <strong>{done.themeId}</strong> salvo como rascunho (v1, não publicado). O texto-fonte foi apagado.
            </p>
          ) : (
            <p>Apoio salvo e já no ar. O texto-fonte foi apagado.</p>
          )}
          <div className="content__actions">
            {!done.discarded && done.themeId && (
              <button className="btn btn--primary" name="import-open-theme" onClick={() => onClose(done.themeId!)}>
                Abrir o tema no editor
              </button>
            )}
            <button className="btn btn--ghost" name="import-again" onClick={restart}>
              Importar outro
            </button>
          </div>
        </section>
      )}
    </main>
  );
}
