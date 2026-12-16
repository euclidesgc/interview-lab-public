// "Gerar histórias do meu CV com meu Claude" (content import target `cv`), inside the Cartão tab.
//
// The student's own Claude reads the saved CV and proposes STAR stories; the same MCP command and
// copy/paste fallback as "Vagas". The review shows one editable card per proposed story, a checkbox to
// save it, and the stories already on the card: when the card would pass 4 stories the student ticks,
// explicitly, which existing ones are replaced. Nothing is replaced without a tick.
//
// The card form (CardForm) owns this component: it passes the stories saved on the server (not the
// form's, which may carry an empty placeholder) and whether the form has unsaved edits. Saving here is
// blocked while it does, and after saving the form reloads from the saved profile, so a later
// "Salvar perfil" cannot wipe the new stories.

import { useEffect, useId, useState, type KeyboardEvent } from 'react';
import { isOpen, type ContentImport } from '../../../shared/contentImports';
import { MAX_CARD_STORIES, mergeCvStories, validateCvDraft, type CvStoryDraft } from '../../../shared/cvStories';
import type { StarStory, StudentProfile } from '../../../shared/types';
import { DRAFT_COMMAND } from '../screens/ContentImport';
import '../screens/content.css';
import './cvStoryDrafting.css';

const POLL_MS = 2500;
const MAX_TITLE = 120;
const MAX_PART = 600;

type ErrorState = { text: string; code?: string } | null;

const errOf = (e: unknown): ErrorState => ({
  text: e instanceof Error ? e.message : String(e),
  code: (e as { code?: unknown })?.code === undefined ? undefined : String((e as { code?: unknown }).code),
});

const PARTS: { key: 'S' | 'T' | 'A' | 'R'; label: string }[] = [
  { key: 'S', label: 'Situação' },
  { key: 'T', label: 'Tarefa' },
  { key: 'A', label: 'Ação' },
  { key: 'R', label: 'Resultado' },
];

/** Enter in a one-line input would submit the card form around this component. */
const noSubmit = (e: KeyboardEvent<HTMLInputElement>) => {
  if (e.key === 'Enter') e.preventDefault();
};

interface Props {
  /** The card stories as saved on the server. */
  existing: StarStory[];
  /** The card form has unsaved edits: saving the stories is blocked until they are saved or undone. */
  dirty: boolean;
  /** The profile the server saved with the new stories. */
  onSaved(profile: StudentProfile | null): void;
  /** Opens the CV tab (when there is no CV saved). */
  onOpenCv?(): void;
}

export function CvStoryDrafting({ existing, dirty, onSaved, onOpenCv }: Props) {
  const baseId = useId();
  const [imp, setImp] = useState<ContentImport | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ErrorState>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [promptText, setPromptText] = useState<string | null>(null);
  const [reply, setReply] = useState('');
  const [copied, setCopied] = useState(false);
  // The review: an editable copy of the draft (seeded once per import), what to save, what to replace.
  const [seededFor, setSeededFor] = useState<string | null>(null);
  const [stories, setStories] = useState<CvStoryDraft[] | null>(null);
  const [keep, setKeep] = useState<boolean[]>([]);
  const [replace, setReplace] = useState<string[]>([]);

  const api = () => window.api.web.contentImports;

  const resetImport = () => {
    setImp(null);
    setPromptText(null);
    setReply('');
    setCopied(false);
    setSeededFor(null);
    setStories(null);
    setKeep([]);
    setReplace([]);
  };

  // An open `cv` import (e.g. the page was reloaded): continue it instead of creating another.
  useEffect(() => {
    let alive = true;
    api()
      .list()
      .then(async ({ imports }) => {
        const mine = imports.find((i) => i.target === 'cv' && isOpen(i));
        if (!mine) return;
        const { import: full } = await api().get(mine.id);
        if (alive) setImp((cur) => cur ?? full);
      })
      .catch(() => {}); // no open import to show
    return () => {
      alive = false;
    };
  }, []);

  // Waiting for the student's Claude: check every few seconds.
  useEffect(() => {
    if (!imp || imp.status !== 'pending') return;
    let alive = true;
    const id = imp.id;
    const timer = window.setInterval(() => {
      api()
        .get(id)
        .then((r) => {
          if (!alive) return;
          if (r.import.status === 'drafted') setImp(r.import);
          else if (r.import.status !== 'pending') {
            resetImport();
            setError({ text: 'Este pedido de histórias foi fechado em outra aba.' });
          }
        })
        .catch(() => {}); // a missed poll is retried on the next tick
    }, POLL_MS);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [imp?.id, imp?.status]);

  // The draft arrived: seed the editable copy once (later polls or re-renders keep the edits).
  useEffect(() => {
    if (!imp || imp.status !== 'drafted' || seededFor === imp.id) return;
    setSeededFor(imp.id);
    setReplace([]);
    try {
      const d = validateCvDraft(imp.draft);
      setStories(d.stories);
      setKeep(d.stories.map(() => true));
    } catch (e) {
      setStories(null);
      setKeep([]);
      setError(errOf(e));
    }
  }, [imp, seededFor]);

  const start = async () => {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      resetImport();
      // `cv` takes nothing: the server copies the saved CV (and reads the LinkedIn, if saved).
      setImp((await api().create({ target: 'cv' })).import);
    } catch (e) {
      setError(errOf(e));
    } finally {
      setBusy(false);
    }
  };

  const showPrompt = async () => {
    if (!imp) return;
    try {
      setPromptText((await api().prompt(imp.id)).text);
    } catch (e) {
      setError(errOf(e));
    }
  };

  const copyPrompt = async () => {
    if (promptText === null) return;
    try {
      await navigator.clipboard.writeText(promptText);
      setCopied(true);
    } catch {
      setError({ text: 'Não foi possível copiar; selecione o texto do pedido e copie à mão.' });
    }
  };

  const sendReply = async () => {
    if (!imp) return;
    setError(null);
    if (!reply.trim()) {
      setError({ text: 'Cole a resposta da IA (o JSON) antes de enviar.' });
      return;
    }
    setBusy(true);
    try {
      setImp((await api().submitReply(imp.id, reply)).import);
    } catch (e) {
      setError(errOf(e));
    } finally {
      setBusy(false);
    }
  };

  const discard = async () => {
    if (!imp) return;
    setBusy(true);
    setError(null);
    try {
      await api().discard(imp.id);
      resetImport();
    } catch (e) {
      setError(errOf(e));
    } finally {
      setBusy(false);
    }
  };

  // ------------------------------------------------------------ review

  const editStory = (i: number, key: keyof CvStoryDraft, value: string) =>
    setStories((s) => (s ? s.map((x, j) => (j === i ? { ...x, [key]: value } : x)) : s));
  const toggleKeep = (i: number, on: boolean) => setKeep((k) => k.map((x, j) => (j === i ? on : x)));
  const toggleReplace = (id: string, on: boolean) => setReplace((r) => (on ? (r.includes(id) ? r : [...r, id]) : r.filter((x) => x !== id)));

  const chosen = stories ? stories.filter((_, i) => keep[i]) : [];
  // Replace ids that are no longer on the card (e.g. the card was saved in another tab) are dropped.
  const replaceIds = replace.filter((id) => existing.some((s) => s.id === id));
  const after = existing.length - replaceIds.length + chosen.length;

  /** The validated stories to send, or the reason they can't be sent (pt-BR). */
  let ready: CvStoryDraft[] | null = null;
  let problem: string | null = null;
  if (stories) {
    if (chosen.length === 0) problem = 'Marque pelo menos uma história para salvar.';
    else {
      try {
        const valid = validateCvDraft({ stories: chosen }).stories;
        mergeCvStories(existing, valid, replaceIds);
        ready = valid;
      } catch (e) {
        problem = e instanceof Error ? e.message : String(e);
      }
    }
  }

  const save = async () => {
    if (!imp || !ready || dirty) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api().apply(imp.id, { draft: { stories: ready }, replaceStoryIds: replaceIds });
      const saved = r.saved as StudentProfile | null;
      const titles = ready.map((s) => s.title);
      resetImport();
      onSaved(saved && Array.isArray(saved.stories) ? saved : null);
      setNotice(`Histórias salvas no cartão: ${titles.join('; ')}.`);
    } catch (e) {
      const err = errOf(e);
      setError(err);
      // The card changed on the server (another tab): reload it so the count above is right.
      if (err?.code === 'historias_demais') onSaved(null);
    } finally {
      setBusy(false);
    }
  };

  // ------------------------------------------------------------ render

  const id = (s: string) => `${baseId}-${s}`;
  const overflow = existing.length + chosen.length > MAX_CARD_STORIES;

  return (
    <div className="cv-drafting" data-testid="cv-drafting">
      <h3 className="cv-drafting__title">Histórias a partir do seu CV</h3>
      <p className="hint">
        O seu agente de IA lê o CV salvo na aba CV e sugere histórias no formato STAR. Você revisa, edita e escolhe o que vai para o
        cartão. Confira tudo: a IA pode errar ou exagerar.
      </p>

      {error && (
        <div className="notice notice--error" role="alert" data-testid="cv-error">
          <p>{error.text}</p>
          {error.code === 'sem_cv' && (
            <p>
              Salve o seu CV na aba CV e volte aqui.{' '}
              {onOpenCv && (
                <button type="button" className="link-btn" name="cv-open-tab" onClick={onOpenCv}>
                  Abrir a aba CV
                </button>
              )}
            </p>
          )}
        </div>
      )}
      {notice && (
        <p className="profile-form__saved" role="status" data-testid="cv-notice">
          {notice}
        </p>
      )}

      {!imp && (
        <div className="content__actions">
          <button type="button" className="btn btn--outline" name="cv-draft-start" disabled={busy} onClick={() => void start()}>
            Gerar histórias do meu CV com minha IA
          </button>
        </div>
      )}

      {imp && imp.status === 'pending' && (
        <div data-testid="cv-draft-step">
          <p className="content-import__status" data-status={imp.status} aria-live="polite">
            Aguardando o seu agente de IA…
          </p>
          <p>No seu agente de IA, com o conector do Interview Lab, use o prompt <code>draft-content</code>. No Claude Code:</p>
          <p>
            <code className="content-import__command">{DRAFT_COMMAND}</code>
          </p>
          <p className="hint">Esta tela confere sozinha a cada poucos segundos e abre a revisão quando as histórias chegarem.</p>
          <details
            className="content-import__fallback"
            onToggle={(e) => {
              if (e.currentTarget.open && promptText === null) void showPrompt();
            }}
          >
            <summary>Sem o conector? Copie o pedido para qualquer IA e cole a resposta</summary>
            <div className="content__actions">
              <button type="button" className="btn btn--ghost" name="cv-copy-prompt" disabled={promptText === null} onClick={() => void copyPrompt()}>
                {copied ? 'Copiado' : 'Copiar pedido'}
              </button>
            </div>
            <textarea
              name="cv-prompt"
              aria-label="Pedido para a IA"
              rows={8}
              readOnly
              value={promptText ?? 'Carregando…'}
              onFocus={(e) => e.currentTarget.select()}
            />
            <label className="content-field content-field--wide">
              <span>Resposta da IA (JSON)</span>
              <textarea name="cv-reply" rows={8} value={reply} onChange={(e) => setReply(e.target.value)} placeholder='{"draft": {"stories": [...]}}' />
            </label>
            <div className="content__actions">
              <button type="button" className="btn btn--primary" name="cv-send-reply" disabled={busy} onClick={() => void sendReply()}>
                Enviar resposta
              </button>
            </div>
          </details>
          <div className="content__actions">
            <button type="button" className="btn btn--ghost" name="cv-discard" disabled={busy} onClick={() => void discard()}>
              Descartar
            </button>
          </div>
        </div>
      )}

      {imp && imp.status === 'drafted' && (
        <div className="cv-drafting__review" data-testid="cv-review">
          <p>Revise as histórias sugeridas. Edite o que precisar e desmarque as que não quer salvar.</p>
          {imp.review && (imp.review.uncertain.length > 0 || imp.review.warnings.length > 0) && (
            <div className="notice notice--soft" data-testid="cv-review-notes">
              <strong>Confira</strong>
              <ul className="content-import__warnings">
                {imp.review.uncertain.map((u) => (
                  <li key={`u-${u.field}-${u.note}`}>
                    <code>{u.field}</code>: {u.note}
                  </li>
                ))}
                {imp.review.warnings.map((w) => (
                  <li key={`w-${w}`}>{w}</li>
                ))}
              </ul>
            </div>
          )}

          {stories ? (
            <ol className="cv-drafting__list">
              {stories.map((s, i) => (
                <li key={i}>
                  <fieldset className={`story-card${keep[i] ? '' : ' cv-drafting__off'}`} data-testid="cv-story" data-i={i}>
                    <legend>
                      Sugestão {i + 1}
                      {s.title.trim() && <span className="story-card__title">: {s.title.trim()}</span>}
                    </legend>
                    <label className="cv-drafting__keep">
                      <input
                        type="checkbox"
                        name="cv-story-keep"
                        data-i={i}
                        checked={!!keep[i]}
                        onChange={(e) => toggleKeep(i, e.target.checked)}
                      />
                      Salvar esta história
                    </label>
                    <div className="field field--wide">
                      <label htmlFor={id(`t${i}`)}>Título</label>
                      <input
                        id={id(`t${i}`)}
                        name="cv-story-title"
                        data-i={i}
                        value={s.title}
                        maxLength={MAX_TITLE}
                        onKeyDown={noSubmit}
                        onChange={(e) => editStory(i, 'title', e.target.value)}
                      />
                    </div>
                    {PARTS.map((p) => (
                      <div key={p.key} className="field field--wide">
                        <label htmlFor={id(`${p.key}${i}`)}>{p.label}</label>
                        <textarea
                          id={id(`${p.key}${i}`)}
                          name={`cv-story-${p.key}`}
                          data-i={i}
                          rows={2}
                          maxLength={MAX_PART}
                          value={s[p.key]}
                          onChange={(e) => editStory(i, p.key, e.target.value)}
                        />
                      </div>
                    ))}
                  </fieldset>
                </li>
              ))}
            </ol>
          ) : (
            <p className="notice notice--error">O rascunho não tem histórias válidas para mostrar. Descarte e peça de novo.</p>
          )}

          <fieldset className="cv-drafting__card" data-testid="cv-existing">
            <legend>Histórias que já estão no cartão</legend>
            {existing.length === 0 ? (
              <p className="hint">O cartão ainda não tem histórias salvas.</p>
            ) : (
              <>
                <p className="hint">
                  {overflow
                    ? `O cartão comporta ${MAX_CARD_STORIES} histórias. Marque quais destas serão substituídas pelas novas.`
                    : 'Nenhuma precisa sair. Se quiser trocar alguma pelas novas, marque aqui.'}
                </p>
                <ul className="cv-drafting__existing">
                  {existing.map((s) => (
                    <li key={s.id}>
                      <label>
                        <input
                          type="checkbox"
                          name="cv-replace"
                          value={s.id}
                          checked={replaceIds.includes(s.id)}
                          onChange={(e) => toggleReplace(s.id, e.target.checked)}
                        />
                        <span>{s.title.trim() || '(sem título)'}</span>
                        <span className="cv-drafting__replace">Substituir no cartão</span>
                      </label>
                    </li>
                  ))}
                </ul>
              </>
            )}
            <p className={`cv-drafting__count${after > MAX_CARD_STORIES ? ' is-over' : ''}`} data-testid="cv-count" aria-live="polite">
              Depois de salvar: {after} de {MAX_CARD_STORIES} histórias no cartão ({existing.length} agora, {chosen.length}{' '}
              {chosen.length === 1 ? 'nova' : 'novas'}, {replaceIds.length} {replaceIds.length === 1 ? 'substituída' : 'substituídas'}).
            </p>
          </fieldset>

          {problem && (
            <p className="notice notice--soft" data-testid="cv-problem">
              {problem}
            </p>
          )}
          {dirty && (
            <p className="notice notice--soft" data-testid="cv-dirty-note">
              Salve ou desfaça as mudanças do cartão antes de salvar as histórias.
            </p>
          )}
          <div className="content__actions">
            <button type="button" className="btn btn--ghost" name="cv-discard" disabled={busy} onClick={() => void discard()}>
              Descartar
            </button>
            <button type="button" className="btn btn--primary" name="cv-apply" disabled={busy || dirty || !ready} onClick={() => void save()}>
              Salvar no cartão
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
