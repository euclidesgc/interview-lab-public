// Administração › Perfis de nível: como quem entrevista e o coach falam com o aluno de cada nível (A1..C2).
// Lista os 6 níveis com o que vale (padrão do código ou ajuste do admin); "Editar" abre um formulário na
// própria linha. O servidor valida de novo e recusa quem não é admin (403 `somente_admin`).

import { Fragment, useEffect, useState } from 'react';
import type { LevelProfileEntry } from '../../../shared/types';
import {
  ANSWER_SENTENCES,
  CEFR_LEVELS,
  COACH_LANGUAGES,
  COACH_STEP_IN,
  LEVEL_LIMITS,
  ON_CONFUSION,
  QUESTION_STYLES,
  TENSES,
  VOCABULARY_LEVELS,
  defaultLevelProfile,
  validateLevelProfile,
  type CefrLevel,
  type EnglishLevelProfile,
} from '../../../shared/levelProfiles';
import { cleanError } from '../interview';

type P = EnglishLevelProfile;

const VOCABULARY_LABEL: Record<P['interviewer']['vocabulary'], string> = {
  basic: 'básico',
  common: 'comum',
  professional: 'profissional',
  native: 'nativo',
};
const QUESTION_STYLE_LABEL: Record<P['interviewer']['questionStyle'], string> = {
  'one-short-question': 'uma pergunta curta por vez',
  natural: 'natural',
};
const ON_CONFUSION_LABEL: Record<P['interviewer']['onConfusion'], string> = {
  'repeat-then-simplify': 'repete devagar e depois simplifica',
  rephrase: 'reformula com outras palavras',
  'clarify-like-native': 'esclarece como com um nativo',
};
/** Curto, para a tabela. */
const COACH_LANGUAGE_SHORT: Record<P['coach']['language'], string> = {
  pt: 'PT',
  'pt-with-en-examples': 'PT + EN',
  en: 'EN',
};
const COACH_LANGUAGE_LABEL: Record<P['coach']['language'], string> = {
  pt: 'Português',
  'pt-with-en-examples': 'Português com exemplos em inglês',
  en: 'Inglês simples',
};
const STEP_IN_SHORT: Record<P['coach']['stepIn'], string> = {
  'on-request': 'pedido',
  'on-request-or-two-failed-tries': 'pedido ou 2 falhas',
};
const STEP_IN_LABEL: Record<P['coach']['stepIn'], string> = {
  'on-request': 'Só quando o aluno pede ajuda',
  'on-request-or-two-failed-tries': 'Quando o aluno pede ou depois de 2 tentativas sem sucesso',
};
const SENTENCES_LABEL = (s: P['expectedAnswer']['sentences']) => (s === 'free' ? 'livre' : `${s.replace('-', ' a ')} frases`);

/** Nomes dos campos nas mensagens de `validateLevelProfile` (que vêm com o caminho em inglês). */
const FIELD_LABEL: Record<string, string> = {
  'interviewer.maxWordsPerSentence': 'palavras por frase',
  'interviewer.vocabulary': 'vocabulário',
  'interviewer.idioms': 'expressões idiomáticas',
  'interviewer.phrasalVerbs': 'phrasal verbs',
  'interviewer.questionStyle': 'estilo das perguntas',
  'interviewer.onConfusion': 'quando o aluno não entende',
  'interviewer.followUpsPerQuestion': 'follow-ups por pergunta',
  'coach.language': 'idioma do coach',
  'coach.stepIn': 'quando o coach entra',
  'coach.maxHelpStep': 'ajuda máxima',
  'coach.showExplanationsPt': 'explicações em português',
  'expectedAnswer.sentences': 'tamanho da resposta',
  'expectedAnswer.tenses': 'tempos verbais',
  'client.ttsSpeed': 'velocidade da voz',
  'client.captionsDefault': 'legendas ligadas',
};
function friendlyError(e: unknown): string {
  return cleanError(e).replace(/campo "([^"[]+)(\[\d+\])?"/, (all, path: string) => (FIELD_LABEL[path] ? `campo "${FIELD_LABEL[path]}"` : all));
}

const speedText = (v: number) => v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** Valor de um campo numérico: vazio vira NaN (a validação recusa com a mensagem certa). */
const num = (v: string) => (v.trim() === '' ? Number.NaN : Number(v));

export function LevelProfilesAdmin() {
  const [entries, setEntries] = useState<LevelProfileEntry[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [editing, setEditing] = useState<CefrLevel | null>(null);
  const [draft, setDraft] = useState<P | null>(null);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    window.api.web.levelProfiles
      .list()
      .then((list) => {
        if (alive) setEntries(list);
      })
      .catch((e) => {
        if (alive) setLoadError(`Não foi possível ler os perfis de nível: ${cleanError(e)}`);
      });
    return () => {
      alive = false;
    };
  }, []);

  const replace = (entry: LevelProfileEntry) =>
    setEntries((list) => (list ?? []).map((x) => (x.profile.level === entry.profile.level ? entry : x)));

  const startEdit = (entry: LevelProfileEntry) => {
    setEditing(entry.profile.level);
    setDraft(structuredClone(entry.profile));
    setFormError(null);
    setDone(null);
  };
  const cancel = () => {
    setEditing(null);
    setDraft(null);
    setFormError(null);
  };

  const save = async () => {
    if (!draft) return;
    let clean: P;
    try {
      clean = validateLevelProfile(draft);
    } catch (e) {
      setFormError(friendlyError(e));
      return;
    }
    setBusy(true);
    setFormError(null);
    try {
      const saved = await window.api.web.levelProfiles.save(clean);
      replace(saved);
      setDone(`${saved.profile.level} salvo. Vale para as entrevistas que começarem depois.`);
      cancel();
    } catch (e) {
      setFormError(`Não foi possível salvar: ${friendlyError(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const reset = async (level: CefrLevel) => {
    setBusy(true);
    setFormError(null);
    try {
      const saved = await window.api.web.levelProfiles.reset(level);
      replace(saved);
      setDone(`${level} voltou ao padrão. Vale para as entrevistas que começarem depois.`);
      cancel();
    } catch (e) {
      setFormError(`Não foi possível restaurar o padrão: ${friendlyError(e)}`);
    } finally {
      setBusy(false);
    }
  };

  // Atualizadores do rascunho, por grupo.
  const setI = (patch: Partial<P['interviewer']>) => setDraft((d) => (d ? { ...d, interviewer: { ...d.interviewer, ...patch } } : d));
  const setC = (patch: Partial<P['coach']>) => setDraft((d) => (d ? { ...d, coach: { ...d.coach, ...patch } } : d));
  const setE = (patch: Partial<P['expectedAnswer']>) => setDraft((d) => (d ? { ...d, expectedAnswer: { ...d.expectedAnswer, ...patch } } : d));
  const setK = (patch: Partial<P['client']>) => setDraft((d) => (d ? { ...d, client: { ...d.client, ...patch } } : d));

  const L = LEVEL_LIMITS;

  const form = (entry: LevelProfileEntry, d: P) => {
    const id = (f: string) => `lp-${d.level}-${f}`;
    const noLimit = d.interviewer.maxWordsPerSentence === null;
    return (
      <form
        className="profile-form level-admin__form"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <fieldset className="form-card" disabled={busy}>
          <legend>Quem entrevista ({d.level})</legend>
          <div className="field">
            <label htmlFor={id('words')}>Palavras por frase (máximo)</label>
            <input
              id={id('words')}
              type="number"
              min={L.maxWordsPerSentence.min}
              max={L.maxWordsPerSentence.max}
              step={1}
              disabled={noLimit}
              value={noLimit ? '' : String(d.interviewer.maxWordsPerSentence)}
              onChange={(e) => setI({ maxWordsPerSentence: num(e.target.value) })}
            />
            <label className="level-admin__check">
              <input
                type="checkbox"
                checked={noLimit}
                onChange={(e) =>
                  setI({
                    maxWordsPerSentence: e.target.checked
                      ? null
                      : (defaultLevelProfile(d.level).interviewer.maxWordsPerSentence ?? L.maxWordsPerSentence.max),
                  })
                }
              />
              sem limite
            </label>
            <span className="field__hint">
              De {L.maxWordsPerSentence.min} a {L.maxWordsPerSentence.max}.
            </span>
          </div>
          <div className="field">
            <label htmlFor={id('vocab')}>Vocabulário</label>
            <select id={id('vocab')} value={d.interviewer.vocabulary} onChange={(e) => setI({ vocabulary: e.target.value as P['interviewer']['vocabulary'] })}>
              {VOCABULARY_LEVELS.map((v) => (
                <option key={v} value={v}>
                  {VOCABULARY_LABEL[v]}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor={id('style')}>Estilo das perguntas</label>
            <select id={id('style')} value={d.interviewer.questionStyle} onChange={(e) => setI({ questionStyle: e.target.value as P['interviewer']['questionStyle'] })}>
              {QUESTION_STYLES.map((v) => (
                <option key={v} value={v}>
                  {QUESTION_STYLE_LABEL[v]}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor={id('confusion')}>Quando o aluno não entende</label>
            <select id={id('confusion')} value={d.interviewer.onConfusion} onChange={(e) => setI({ onConfusion: e.target.value as P['interviewer']['onConfusion'] })}>
              {ON_CONFUSION.map((v) => (
                <option key={v} value={v}>
                  {ON_CONFUSION_LABEL[v]}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor={id('followups')}>Follow-ups por pergunta</label>
            <input
              id={id('followups')}
              type="number"
              min={L.followUpsPerQuestion.min}
              max={L.followUpsPerQuestion.max}
              step={1}
              value={Number.isNaN(d.interviewer.followUpsPerQuestion) ? '' : String(d.interviewer.followUpsPerQuestion)}
              onChange={(e) => setI({ followUpsPerQuestion: num(e.target.value) as P['interviewer']['followUpsPerQuestion'] })}
            />
            <span className="field__hint">
              De {L.followUpsPerQuestion.min} a {L.followUpsPerQuestion.max}.
            </span>
          </div>
          <div className="field">
            <span className="level-admin__label">Pode usar</span>
            <label className="level-admin__check">
              <input type="checkbox" checked={d.interviewer.idioms} onChange={(e) => setI({ idioms: e.target.checked })} />
              expressões idiomáticas
            </label>
            <label className="level-admin__check">
              <input type="checkbox" checked={d.interviewer.phrasalVerbs} onChange={(e) => setI({ phrasalVerbs: e.target.checked })} />
              phrasal verbs
            </label>
          </div>
        </fieldset>

        <fieldset className="form-card" disabled={busy}>
          <legend>Coach</legend>
          <div className="field">
            <label htmlFor={id('lang')}>Idioma do coach</label>
            <select id={id('lang')} value={d.coach.language} onChange={(e) => setC({ language: e.target.value as P['coach']['language'] })}>
              {COACH_LANGUAGES.map((v) => (
                <option key={v} value={v}>
                  {COACH_LANGUAGE_LABEL[v]}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor={id('stepin')}>Quando o coach entra</label>
            <select id={id('stepin')} value={d.coach.stepIn} onChange={(e) => setC({ stepIn: e.target.value as P['coach']['stepIn'] })}>
              {COACH_STEP_IN.map((v) => (
                <option key={v} value={v}>
                  {STEP_IN_LABEL[v]}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor={id('help')}>Ajuda máxima (passo)</label>
            <input
              id={id('help')}
              type="number"
              min={L.maxHelpStep.min}
              max={L.maxHelpStep.max}
              step={1}
              value={Number.isNaN(d.coach.maxHelpStep) ? '' : String(d.coach.maxHelpStep)}
              onChange={(e) => setC({ maxHelpStep: num(e.target.value) as P['coach']['maxHelpStep'] })}
            />
            <span className="field__hint">
              De {L.maxHelpStep.min} (só uma dica) a {L.maxHelpStep.max} (a frase pronta).
            </span>
          </div>
          <div className="field">
            <span className="level-admin__label">Explicações</span>
            <label className="level-admin__check">
              <input type="checkbox" checked={d.coach.showExplanationsPt} onChange={(e) => setC({ showExplanationsPt: e.target.checked })} />
              explicações curtas de gramática em português
            </label>
          </div>
        </fieldset>

        <fieldset className="form-card" disabled={busy}>
          <legend>Resposta esperada do aluno</legend>
          <div className="field">
            <label htmlFor={id('sentences')}>Tamanho</label>
            <select id={id('sentences')} value={d.expectedAnswer.sentences} onChange={(e) => setE({ sentences: e.target.value as P['expectedAnswer']['sentences'] })}>
              {ANSWER_SENTENCES.map((v) => (
                <option key={v} value={v}>
                  {SENTENCES_LABEL(v)}
                </option>
              ))}
            </select>
          </div>
          <div className="field field--wide">
            <span className="level-admin__label">Tempos verbais esperados</span>
            <div className="level-admin__tenses">
              {TENSES.map((t) => (
                <label key={t} className="level-admin__check">
                  <input
                    type="checkbox"
                    checked={d.expectedAnswer.tenses.includes(t)}
                    onChange={(e) =>
                      setE({
                        // Na ordem da lista, sem repetir.
                        tenses: TENSES.filter((x) => (x === t ? e.target.checked : d.expectedAnswer.tenses.includes(x))),
                      })
                    }
                  />
                  {t}
                </label>
              ))}
            </div>
            <span className="field__hint">Ao menos um.</span>
          </div>
        </fieldset>

        <fieldset className="form-card" disabled={busy}>
          <legend>No navegador do aluno</legend>
          <div className="field">
            <label htmlFor={id('speed')}>Velocidade da voz de quem entrevista</label>
            <input
              id={id('speed')}
              type="number"
              min={L.ttsSpeed.min}
              max={L.ttsSpeed.max}
              step={0.05}
              value={Number.isNaN(d.client.ttsSpeed) ? '' : String(d.client.ttsSpeed)}
              onChange={(e) => setK({ ttsSpeed: num(e.target.value) })}
            />
            <span className="field__hint">
              De {speedText(L.ttsSpeed.min)} a {speedText(L.ttsSpeed.max)}; 1 = normal. A voz do coach não muda.
            </span>
          </div>
          <div className="field">
            <span className="level-admin__label">Legendas</span>
            <label className="level-admin__check">
              <input type="checkbox" checked={d.client.captionsDefault} onChange={(e) => setK({ captionsDefault: e.target.checked })} />
              começam ligadas na chamada
            </label>
          </div>
        </fieldset>

        {formError && (
          <p className="notice notice--error" role="alert">
            {formError}
          </p>
        )}
        <div className="profile-form__actions">
          <button type="submit" className="btn btn--primary" disabled={busy}>
            {busy ? 'Salvando…' : 'Salvar'}
          </button>
          <button type="button" className="btn btn--outline" disabled={busy} onClick={cancel}>
            Cancelar
          </button>
          {!entry.isDefault && (
            <button type="button" className="btn btn--ghost" disabled={busy} onClick={() => void reset(d.level)}>
              Restaurar padrão
            </button>
          )}
        </div>
      </form>
    );
  };

  const ordered = entries ? CEFR_LEVELS.map((lv) => entries.find((x) => x.profile.level === lv)).filter((x): x is LevelProfileEntry => Boolean(x)) : [];

  return (
    <section className="level-admin" aria-labelledby="level-admin-title">
      <h2 id="level-admin-title">Perfis de nível</h2>
      <p className="field__hint">
        Como quem entrevista e o coach falam com o aluno de cada nível. Vale para as entrevistas que começarem depois de
        salvar, e para todos os alunos daquele nível.
      </p>
      {loadError && (
        <p className="notice notice--error" role="alert">
          {loadError}
        </p>
      )}
      {done && (
        <p className="hint" role="status">
          {done}
        </p>
      )}
      {entries === null && !loadError && <p className="hint">Carregando…</p>}
      {entries !== null && (
        <div className="level-admin__scroll">
          <table className="level-table">
            <thead>
              <tr>
                <th scope="col">Nível</th>
                <th scope="col">Frase máx.</th>
                <th scope="col">Vocabulário</th>
                <th scope="col">Coach fala</th>
                <th scope="col">Coach entra</th>
                <th scope="col">Ajuda máx.</th>
                <th scope="col">Voz</th>
                <th scope="col">Situação</th>
                <th scope="col">
                  <span className="sr-only">Ações</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {ordered.map((entry) => {
                const p = entry.profile;
                const open = editing === p.level && draft !== null;
                return (
                  <Fragment key={p.level}>
                    <tr className={open ? 'is-open' : undefined}>
                      <th scope="row">{p.level}</th>
                      <td>{p.interviewer.maxWordsPerSentence ?? 'sem limite'}</td>
                      <td>{VOCABULARY_LABEL[p.interviewer.vocabulary]}</td>
                      <td>{COACH_LANGUAGE_SHORT[p.coach.language]}</td>
                      <td>{STEP_IN_SHORT[p.coach.stepIn]}</td>
                      <td>{p.coach.maxHelpStep}</td>
                      <td>{speedText(p.client.ttsSpeed)}</td>
                      <td>
                        <span className={`status-pill${entry.isDefault ? '' : ' status-pill--warn'}`}>{entry.isDefault ? 'padrão' : 'ajustado'}</span>
                      </td>
                      <td>
                        {!open && (
                          <button type="button" className="link-btn" disabled={busy || editing !== null} onClick={() => startEdit(entry)}>
                            Editar<span className="sr-only"> {p.level}</span>
                          </button>
                        )}
                      </td>
                    </tr>
                    {open && (
                      <tr className="level-table__form">
                        <td colSpan={9}>{form(entry, draft)}</td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
