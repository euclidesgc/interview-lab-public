import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { StarStory, StudentDocumentKind, StudentProfile } from '../../../shared/types';
import { cleanError } from '../interview';
import { CvStoryDrafting } from './CvStoryDrafting';
import { Icon } from './Icon';
import { StudentDocumentPanel } from './StudentDocumentPanel';

// Perfil do aluno em três abas: o Cartão (o formulário que vai para a entrevista, gravado na conta do
// aluno no servidor), o CV e o LinkedIn (Markdown editável, ver StudentDocumentPanel).
// Os limites espelham a validação do servidor (src/core/profile.ts).

const MAX_TEXT = 600;
const MAX_SHORT = 120;
const MAX_STACK = 30;
const MAX_STACK_ITEM = 60;
const MAX_STORIES = 4;
const MAX_STORY_TITLE = 120;

interface Form {
  nome: string;
  cargo: string;
  perfil_tecnico: string;
  anos_experiencia: string;
  stack: string;
  situacao_atual: string;
  stories: StarStory[];
  inicio: string;
  faixa_salarial_usd_mes: string;
  contractor_b2b: string;
  fuso: string;
}

function emptyStory(id: string): StarStory {
  return { id, title: '', S: '', T: '', A: '', R: '' };
}

/** Lowest free `story-N`. */
function nextStoryId(stories: StarStory[]): string {
  let n = 1;
  while (stories.some((s) => s.id === `story-${n}`)) n++;
  return `story-${n}`;
}

/** Same rule as the server: a story with nothing written is dropped when saving. */
const storyIsFilled = (s: StarStory) => [s.title, s.S, s.T, s.A, s.R].some((v) => v.trim() !== '');

const blank: Form = {
  nome: '',
  cargo: '',
  perfil_tecnico: '',
  anos_experiencia: '',
  stack: '',
  situacao_atual: '',
  stories: [emptyStory('story-1')],
  inicio: '',
  faixa_salarial_usd_mes: '',
  contractor_b2b: '',
  fuso: 'BRT (UTC-3)',
};

const perfis = [
  { id: '', label: 'Não informar' },
  { id: 'frontend', label: 'Frontend' },
  { id: 'backend', label: 'Backend' },
  { id: 'fullstack', label: 'Fullstack' },
  { id: 'techlead', label: 'Tech lead' },
];

function toForm(p: StudentProfile): Form {
  return {
    nome: p.nome,
    cargo: p.cargo,
    perfil_tecnico: p.perfil_tecnico,
    anos_experiencia: p.anos_experiencia ? String(p.anos_experiencia) : '',
    stack: p.stack.join(', '),
    situacao_atual: p.situacao_atual,
    stories: p.stories?.length ? p.stories.map((s) => ({ ...s })) : [emptyStory('story-1')],
    ...p.logistica,
  };
}

function splitStack(s: string): string[] {
  return s
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
}

/** Confere no formulário o que dá para conferir aqui; o servidor valida de novo ao gravar. */
function toProfile(f: Form): StudentProfile {
  const raw = f.anos_experiencia.trim().replace(',', '.');
  const anos = raw === '' ? 0 : Number(raw);
  if (!Number.isFinite(anos) || anos < 0 || anos > 60) throw new Error('Anos de experiência deve ser um número entre 0 e 60.');
  const stack = splitStack(f.stack);
  if (stack.length > MAX_STACK) throw new Error(`A stack pode ter no máximo ${MAX_STACK} itens.`);
  const long = stack.find((s) => s.length > MAX_STACK_ITEM);
  if (long) throw new Error(`Cada item da stack pode ter até ${MAX_STACK_ITEM} caracteres.`);
  return {
    nome: f.nome,
    cargo: f.cargo,
    perfil_tecnico: f.perfil_tecnico,
    anos_experiencia: anos,
    stack,
    situacao_atual: f.situacao_atual,
    stories: f.stories,
    logistica: {
      inicio: f.inicio,
      faixa_salarial_usd_mes: f.faixa_salarial_usd_mes,
      contractor_b2b: f.contractor_b2b,
      fuso: f.fuso,
    },
  };
}

function Field({
  label,
  hint,
  wide,
  children,
}: {
  label: string;
  hint?: string;
  wide?: boolean;
  children: (id: string, hintId?: string) => ReactNode;
}) {
  const id = useId();
  const hintId = hint ? `${id}-hint` : undefined;
  return (
    <div className={`field${wide ? ' field--wide' : ''}`}>
      <label htmlFor={id}>{label}</label>
      {hint && (
        <span className="field__hint" id={hintId}>
          {hint}
        </span>
      )}
      {children(id, hintId)}
    </div>
  );
}

type Status = { tone: 'ok' | 'error'; text: string } | null;

type StoryField = 'title' | 'S' | 'T' | 'A' | 'R';

const STAR_FIELDS: { key: Exclude<StoryField, 'title'>; label: string; hint: string }[] = [
  { key: 'S', label: 'Situação', hint: 'O projeto e com quem você trabalhava.' },
  { key: 'T', label: 'Tarefa', hint: 'O que precisava ser feito, ou qual era o problema.' },
  { key: 'A', label: 'Ação', hint: 'O que você fez. Fale da sua parte, não só da equipe.' },
  { key: 'R', label: 'Resultado', hint: 'O que mudou depois. Números ajudam, como tempo ou erros a menos.' },
];

/** The Cartão tab: what goes to the interview. */
function CardForm({ onDirtyChange, onOpenCv }: { onDirtyChange: (dirty: boolean) => void; onOpenCv?: () => void }) {
  const [form, setForm] = useState<Form | null>(null);
  const [savedSnapshot, setSavedSnapshot] = useState('');
  // The stories as saved on the server (the form may add an empty placeholder): the CV drafting counts these.
  const [savedStories, setSavedStories] = useState<StarStory[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [exists, setExists] = useState(false);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<Status>(null);
  const [focusStory, setFocusStory] = useState<string | null>(null);

  const dirty = form !== null && JSON.stringify(form) !== savedSnapshot;
  useEffect(() => {
    onDirtyChange(dirty);
  }, [dirty, onDirtyChange]);

  const load = (f: Form) => {
    setForm(f);
    setSavedSnapshot(JSON.stringify(f));
  };

  /** Loads the form (and its snapshot) from a profile the server returned. */
  const loadProfile = (p: StudentProfile | null) => {
    setSavedStories(p?.stories?.map((s) => ({ ...s })) ?? []);
    load(p ? toForm(p) : blank);
  };

  const fetchProfile = (alive: () => boolean = () => true) =>
    window.api.profile
      .get()
      .then((r) => {
        if (!alive()) return;
        setExists(r.exists);
        setLoadError(r.error ?? null);
        loadProfile(r.profile ?? null);
      })
      .catch((e) => {
        if (!alive()) return;
        setLoadError(cleanError(e));
        loadProfile(null);
      });

  useEffect(() => {
    let alive = true;
    void fetchProfile(() => alive);
    return () => {
      alive = false;
    };
  }, []);

  // Stories saved from the CV drafting: the form reloads from the saved profile, so a later "Salvar
  // perfil" sends the merged stories, not the old snapshot. (Saving there is blocked while the form is dirty.)
  const storiesSaved = (p: StudentProfile | null) => {
    setStatus(null);
    if (!p) return void fetchProfile();
    setExists(true);
    setLoadError(null);
    loadProfile(p);
  };

  const touched = () => setStatus((s) => (s?.tone === 'ok' ? null : s));

  const change = (key: Exclude<keyof Form, 'stories'>) => (e: { target: { value: string } }) => {
    setForm((f) => (f ? { ...f, [key]: e.target.value } : f));
    touched();
  };

  const changeStory = (id: string, key: StoryField) => (e: { target: { value: string } }) => {
    const value = e.target.value;
    setForm((f) => (f ? { ...f, stories: f.stories.map((s) => (s.id === id ? { ...s, [key]: value } : s)) } : f));
    touched();
  };

  const addStory = () => {
    if (!form || form.stories.length >= MAX_STORIES) return;
    const id = nextStoryId(form.stories);
    setForm({ ...form, stories: [...form.stories, emptyStory(id)] });
    setFocusStory(id);
    touched();
  };

  const removeStory = (id: string) => {
    setForm((f) => (f && f.stories.length > 1 ? { ...f, stories: f.stories.filter((s) => s.id !== id) } : f));
    setFocusStory(null);
    touched();
  };

  const save = async () => {
    if (!form) return;
    setSaving(true);
    setStatus(null);
    try {
      const saved = await window.api.profile.save(toProfile(form));
      loadProfile(saved);
      setExists(true);
      setLoadError(null);
      const time = new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
      setStatus({ tone: 'ok', text: `Perfil salvo às ${time}. Vale para a próxima chamada.` });
    } catch (e) {
      setStatus({ tone: 'error', text: `Não foi possível salvar: ${cleanError(e)}` });
    } finally {
      setSaving(false);
    }
  };

  const stackItems = form ? splitStack(form.stack) : [];
  const filledStories = form ? form.stories.filter(storyIsFilled).length : 0;

  return (
    <>
      <p className="hint">
        Pode escrever em inglês ou em português. Fica salvo na sua conta do Interview Lab, visível só para você.
      </p>

      {loadError && (
        <p className="notice notice--error">
          {loadError} {exists && 'Ao salvar, o perfil atual será substituído pelo que estiver neste formulário.'}
        </p>
      )}

      {!form ? (
        <p className="hint">Carregando seu perfil…</p>
      ) : (
        <form
          className="profile-form"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <fieldset className="form-card">
            <legend>Quem é você</legend>
            <Field label="Nome">
              {(id) => <input id={id} value={form.nome} onChange={change('nome')} maxLength={MAX_SHORT} autoComplete="name" />}
            </Field>
            <Field label="Cargo">
              {(id) => (
                <input
                  id={id}
                  value={form.cargo}
                  onChange={change('cargo')}
                  maxLength={MAX_SHORT}
                  placeholder="backend developer"
                />
              )}
            </Field>
            <Field label="Perfil técnico">
              {(id) => (
                <select id={id} value={form.perfil_tecnico} onChange={change('perfil_tecnico')}>
                  {perfis.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                  {!perfis.some((p) => p.id === form.perfil_tecnico) && (
                    <option value={form.perfil_tecnico}>{form.perfil_tecnico}</option>
                  )}
                </select>
              )}
            </Field>
            <Field label="Anos de experiência">
              {(id) => (
                <input
                  id={id}
                  value={form.anos_experiencia}
                  onChange={change('anos_experiencia')}
                  inputMode="decimal"
                  placeholder="5"
                />
              )}
            </Field>
            <Field label="Stack" hint="Separe por vírgulas." wide>
              {(id, hintId) => (
                <>
                  <input
                    id={id}
                    value={form.stack}
                    onChange={change('stack')}
                    aria-describedby={hintId}
                    placeholder="Java, Spring Boot, PostgreSQL"
                  />
                  {stackItems.length > 0 && (
                    <span className="invite__stack field__chips" aria-hidden="true">
                      {stackItems.map((s, i) => (
                        <span key={`${s}-${i}`}>{s}</span>
                      ))}
                    </span>
                  )}
                </>
              )}
            </Field>
            <Field label="Situação atual" wide>
              {(id) => (
                <input
                  id={id}
                  value={form.situacao_atual}
                  onChange={change('situacao_atual')}
                  maxLength={MAX_TEXT}
                  placeholder="working full-time at a software house"
                />
              )}
            </Field>
          </fieldset>

          <fieldset className="form-card">
            <legend>Histórias reais (STAR)</legend>
            <p className="form-card__intro">
              Tenha de 2 a 4 histórias reais; a ajuda em português usa essas histórias nos exemplos. Nunca invente. Frases curtas
              bastam.
            </p>
            {filledStories < 2 && (
              <p className="notice notice--soft story-list__notice">
                {filledStories === 0
                  ? 'Nenhuma história preenchida ainda. Com 2 a 4, as perguntas e os exemplos ficam mais variados.'
                  : 'Só 1 história preenchida. Com 2 a 4, as perguntas e os exemplos ficam mais variados.'}
              </p>
            )}
            <ol className="story-list">
              {form.stories.map((story, index) => (
                <li key={story.id}>
                  <fieldset className="story-card">
                    <legend>
                      História {index + 1}
                      {story.title.trim() && <span className="story-card__title">: {story.title.trim()}</span>}
                    </legend>
                    {form.stories.length > 1 && (
                      <button
                        type="button"
                        className="btn btn--ghost story-card__remove"
                        onClick={() => removeStory(story.id)}
                        aria-label={`Remover a história ${index + 1}`}
                      >
                        Remover
                      </button>
                    )}
                    <Field label="Título" hint="Um nome curto, como: migração da API de pagamentos." wide>
                      {(id, hintId) => (
                        <input
                          id={id}
                          value={story.title}
                          onChange={changeStory(story.id, 'title')}
                          maxLength={MAX_STORY_TITLE}
                          aria-describedby={hintId}
                          autoFocus={focusStory === story.id}
                        />
                      )}
                    </Field>
                    {STAR_FIELDS.map((f) => (
                      <Field key={f.key} label={f.label} hint={f.hint} wide>
                        {(id, hintId) => (
                          <textarea
                            id={id}
                            value={story[f.key]}
                            onChange={changeStory(story.id, f.key)}
                            maxLength={MAX_TEXT}
                            rows={2}
                            aria-describedby={hintId}
                          />
                        )}
                      </Field>
                    ))}
                  </fieldset>
                </li>
              ))}
            </ol>
            {form.stories.length < MAX_STORIES ? (
              <div className="story-list__add">
                <button type="button" className="btn btn--outline" onClick={addStory}>
                  + Adicionar história
                </button>
              </div>
            ) : (
              <p className="hint story-list__add">Você chegou ao máximo de {MAX_STORIES} histórias.</p>
            )}
            <CvStoryDrafting existing={savedStories} dirty={dirty} onSaved={storiesSaved} onOpenCv={onOpenCv} />
          </fieldset>

          <fieldset className="form-card">
            <legend>Logística</legend>
            <Field label="Quando pode começar">
              {(id) => (
                <input id={id} value={form.inicio} onChange={change('inicio')} maxLength={MAX_SHORT} placeholder="in two weeks" />
              )}
            </Field>
            <Field label="Faixa salarial (USD por mês)">
              {(id) => (
                <input
                  id={id}
                  value={form.faixa_salarial_usd_mes}
                  onChange={change('faixa_salarial_usd_mes')}
                  maxLength={MAX_SHORT}
                  placeholder="3,000 to 4,000"
                />
              )}
            </Field>
            <Field label="Contractor ou B2B">
              {(id) => (
                <input
                  id={id}
                  value={form.contractor_b2b}
                  onChange={change('contractor_b2b')}
                  maxLength={200}
                  placeholder="yes, I already have a company in Brazil"
                />
              )}
            </Field>
            <Field label="Fuso horário">
              {(id) => <input id={id} value={form.fuso} onChange={change('fuso')} maxLength={60} placeholder="BRT (UTC-3)" />}
            </Field>
          </fieldset>

          <div className="profile-form__actions">
            <button type="submit" className="btn btn--primary" disabled={saving}>
              {saving ? 'Salvando…' : 'Salvar perfil'}
            </button>
            {dirty && !saving && <span className="doc-panel__dirty">Alterações não salvas</span>}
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
        </form>
      )}
    </>
  );
}

// ------------------------------------------------------------------------------------------- tabs

type TabId = 'card' | StudentDocumentKind;

const TABS: { id: TabId; label: string }[] = [
  { id: 'card', label: 'Cartão' },
  { id: 'cv', label: 'CV' },
  { id: 'linkedin', label: 'LinkedIn' },
];

const TAB_NAME: Record<TabId, string> = { card: 'O Cartão', cv: 'O CV', linkedin: 'O LinkedIn' };

export function ProfileSection() {
  const baseId = useId();
  const [active, setActive] = useState<TabId>('card');
  // Panels mount on first visit and then stay mounted (hidden), so switching tabs never loses text.
  const [visited, setVisited] = useState<Set<TabId>>(() => new Set<TabId>(['card']));
  const [dirty, setDirty] = useState<Record<TabId, boolean>>({ card: false, cv: false, linkedin: false });
  const [pending, setPending] = useState<TabId | null>(null);
  const tabRefs = useRef<Partial<Record<TabId, HTMLButtonElement | null>>>({});

  const dirtySetters = useRef<Record<TabId, (d: boolean) => void>>({
    card: (d) => setDirty((s) => (s.card === d ? s : { ...s, card: d })),
    cv: (d) => setDirty((s) => (s.cv === d ? s : { ...s, cv: d })),
    linkedin: (d) => setDirty((s) => (s.linkedin === d ? s : { ...s, linkedin: d })),
  }).current;

  const go = useCallback((id: TabId) => {
    setActive(id);
    setPending(null);
    setVisited((v) => (v.has(id) ? v : new Set(v).add(id)));
  }, []);

  const request = (id: TabId) => {
    if (id === active) return setPending(null);
    if (dirty[active]) setPending(id);
    else go(id);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    const i = TABS.findIndex((t) => t.id === active);
    let next: number | null = null;
    if (e.key === 'ArrowRight') next = (i + 1) % TABS.length;
    else if (e.key === 'ArrowLeft') next = (i - 1 + TABS.length) % TABS.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = TABS.length - 1;
    if (next === null) return;
    e.preventDefault();
    const id = TABS[next].id;
    // With unsaved changes, focus stays on the current tab and the notice asks first.
    if (!dirty[active]) tabRefs.current[id]?.focus();
    request(id);
  };

  const pendingLabel = pending ? TABS.find((t) => t.id === pending)!.label : '';

  return (
    <>
      <h1>Seu perfil</h1>
      <p className="lead">
        Com seu cargo, stack e histórias reais, quem entrevista faz follow-ups naturais e a ajuda em português monta exemplos com a
        sua história. Nada é obrigatório.
      </p>

      <div className="profile-tabs" role="tablist" aria-label="Partes do perfil">
        {TABS.map((t) => (
          <button
            key={t.id}
            ref={(el) => {
              tabRefs.current[t.id] = el;
            }}
            type="button"
            role="tab"
            id={`${baseId}-tab-${t.id}`}
            aria-controls={`${baseId}-panel-${t.id}`}
            aria-selected={active === t.id}
            tabIndex={active === t.id ? 0 : -1}
            className="profile-tabs__tab"
            onClick={() => request(t.id)}
            onKeyDown={onKeyDown}
          >
            {t.label}
            {dirty[t.id] && (
              <span className="profile-tabs__dot" aria-label="(alterações não salvas)" role="img" />
            )}
          </button>
        ))}
      </div>
      <p className="hint profile-tabs__caption">
        O Cartão vai para a entrevista. O CV e o LinkedIn ajudam você a montar o Cartão e não vão inteiros para a chamada.
      </p>

      {pending && (
        <div className="notice notice--soft profile-tabs__pending" role="alert">
          <span>
            {TAB_NAME[active]} tem alterações não salvas. Elas continuam aqui enquanto você não sair desta tela, mas só valem depois de
            salvar.
          </span>
          <span className="profile-tabs__pending-actions">
            <button type="button" className="btn btn--outline" onClick={() => go(pending)}>
              Ir para {pendingLabel} assim mesmo
            </button>
            <button type="button" className="btn btn--ghost" onClick={() => setPending(null)}>
              Continuar aqui
            </button>
          </span>
        </div>
      )}

      {TABS.map((t) => (
        <div
          key={t.id}
          role="tabpanel"
          id={`${baseId}-panel-${t.id}`}
          aria-labelledby={`${baseId}-tab-${t.id}`}
          hidden={active !== t.id}
          className="profile-tabs__panel"
        >
          {visited.has(t.id) &&
            (t.id === 'card' ? (
              <CardForm onDirtyChange={dirtySetters.card} onOpenCv={() => request('cv')} />
            ) : (
              <StudentDocumentPanel kind={t.id} onDirtyChange={dirtySetters[t.id]} />
            ))}
        </div>
      ))}
    </>
  );
}
