// "Conteúdo" (web, admin only): the theme editor. A list of themes and, for one theme, its core
// (blocks and questions, saved as a draft and published as a new version) and its per-level support
// packs (saved at once, not versioned).
//
// The editor keeps a local copy of the whole Theme and sends the whole object back, so fields the form
// does not show (legacyRules, sourceLabel...) survive a save.

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ANSWER_FRAMEWORKS,
  CEFR_LEVELS,
  STAR_STEPS,
  THEME_ID_RE,
  THEME_KINDS,
  validateLevelPack,
  validateTheme,
  type AnswerFramework,
  type CefrLevel,
  type StarStep,
  type Theme,
  type ThemeKind,
  type ThemeLevelPack,
  type ThemeQuestion,
} from '../../../shared/themes';
import { newLevelPack, newTheme, type ThemeDetail, type ThemeListResult, type ThemePreviewResult } from '../../../shared/themeAdmin';
import type { Screen } from '../App';
import { Icon } from '../components/Icon';
import { ContentImport } from './ContentImport';
import './content.css';

const api = () => window.api.web.themes;
const levelIndex = (l: CefrLevel) => CEFR_LEVELS.indexOf(l);
const sortPacks = (packs: ThemeLevelPack[]) => [...packs].sort((a, b) => levelIndex(a.level) - levelIndex(b.level));
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

// ---------------------------------------------------------------------------
// Cleaning: drop empty optional fields so validateTheme / validateLevelPack accept the draft.

const nonEmpty = (xs: string[]) => xs.map((s) => s.trim()).filter(Boolean);

function cleanQuestion(q: ThemeQuestion): ThemeQuestion {
  const out: ThemeQuestion = { ...q, variations: nonEmpty(q.variations), followUps: nonEmpty(q.followUps), checks: nonEmpty(q.checks) };
  if (!out.intentPt?.trim()) delete out.intentPt;
  if (out.goodAnswer) {
    const g = { mustHave: nonEmpty(out.goodAnswer.mustHave), avoid: nonEmpty(out.goodAnswer.avoid), lengthHint: out.goodAnswer.lengthHint ?? '' };
    if (!g.mustHave.length && !g.avoid.length && !g.lengthHint.trim()) delete out.goodAnswer;
    else out.goodAnswer = g;
  }
  return out;
}

export function cleanTheme(t: Theme): Theme {
  const out: Theme = structuredClone(t);
  out.selfCheck = nonEmpty(out.selfCheck);
  if (out.interviewer) {
    if (!out.interviewer.role.trim() && !out.interviewer.tone?.trim()) delete out.interviewer;
    else if (!out.interviewer.tone?.trim()) delete out.interviewer.tone;
  }
  if (out.warmUp) out.warmUp = cleanQuestion(out.warmUp);
  out.blocks = out.blocks.map((b) => {
    const nb = { ...b, grammarPointIds: nonEmpty(b.grammarPointIds), questions: b.questions.map(cleanQuestion) };
    if (!nb.answerFramework) delete nb.answerFramework;
    return nb;
  });
  return out;
}

export function cleanPack(p: ThemeLevelPack): ThemeLevelPack {
  const out: ThemeLevelPack = structuredClone(p);
  out.frames = out.frames.map((f) => {
    const nf = { ...f, slots: Object.fromEntries(Object.entries(f.slots).map(([k, v]) => [k, nonEmpty(v)])) };
    if (!nf.step) delete nf.step;
    return nf;
  });
  out.vocabulary = out.vocabulary.map((v) => {
    const nv = { ...v };
    if (!nv.glossPt?.trim()) delete nv.glossPt;
    if (!nv.blockId) delete nv.blockId;
    return nv;
  });
  out.commonMistakes = out.commonMistakes.map((m) => {
    const nm = { ...m };
    if (!nm.explanationPt?.trim()) delete nm.explanationPt;
    return nm;
  });
  out.explanationsPt = out.explanationsPt.map((e) => {
    const ne = { ...e };
    if (!ne.blockId) delete ne.blockId;
    return ne;
  });
  out.modelAnswers = out.modelAnswers.map((m) => {
    const nm = { ...m };
    if (!nm.blockId) delete nm.blockId;
    return nm;
  });
  return out;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const sameTheme = (local: Theme, stored: Theme) => same(cleanTheme(local), cleanTheme(stored));
const samePack = (local: ThemeLevelPack, stored: ThemeLevelPack | undefined) => !!stored && same(cleanPack(local), cleanPack(stored));

// ---------------------------------------------------------------------------
// Small form pieces.

export function Field({ label, wide, children }: { label: string; wide?: boolean; children: ReactNode }) {
  return (
    <label className={`content-field${wide ? ' content-field--wide' : ''}`}>
      <span>{label}</span>
      {children}
    </label>
  );
}

/** A list of short texts: each item with a remove button, plus "+ add". */
function StringList({ label, name, items, onChange, addLabel = '+ Adicionar' }: { label: string; name: string; items: string[]; onChange(next: string[]): void; addLabel?: string }) {
  return (
    <fieldset className="content-list content-field--wide">
      <legend>{label}</legend>
      {items.map((it, i) => (
        <div className="content-list__row" key={i}>
          <input
            name={`${name}-${i}`}
            aria-label={`${label} ${i + 1}`}
            value={it}
            onChange={(e) => onChange(items.map((x, j) => (j === i ? e.target.value : x)))}
          />
          <button type="button" className="content-mini" aria-label={`Remover ${label} ${i + 1}`} onClick={() => onChange(items.filter((_, j) => j !== i))}>
            Remover
          </button>
        </div>
      ))}
      <button type="button" className="content-mini content-add" onClick={() => onChange([...items, ''])}>
        {addLabel}
      </button>
    </fieldset>
  );
}

/** Checkbox list of ids; ids already chosen but unknown to the library stay visible. */
function IdChecks({ label, name, options, value, onChange }: { label: string; name: string; options: string[]; value: string[]; onChange(next: string[]): void }) {
  const all = [...options, ...value.filter((v) => !options.includes(v))];
  return (
    <fieldset className="content-checks content-field--wide">
      <legend>{label}</legend>
      {all.length === 0 && <span className="hint">Nenhum item na biblioteca de gramática.</span>}
      {all.map((id) => (
        <label className="content-check" key={id}>
          <input
            type="checkbox"
            name={`${name}-${id}`}
            checked={value.includes(id)}
            onChange={(e) => onChange(e.target.checked ? [...value, id] : value.filter((v) => v !== id))}
          />
          {id}
        </label>
      ))}
    </fieldset>
  );
}

/** Comma-separated options; keeps the raw text while typing. */
function CommaInput({ name, label, value, onChange }: { name: string; label: string; value: string[]; onChange(next: string[]): void }) {
  const parse = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean);
  const [text, setText] = useState(value.join(', '));
  useEffect(() => {
    if (!same(parse(text), value)) setText(value.join(', '));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);
  return (
    <Field label={label}>
      <input
        name={name}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          onChange(parse(e.target.value));
        }}
      />
    </Field>
  );
}

/** Slot name: a name that clashes with another slot stays local (never merges the two slots). */
function SlotName({ name, label, value, taken, onRename }: { name: string; label: string; value: string; taken: string[]; onRename(next: string): void }) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  const clash = text !== value && taken.includes(text);
  return (
    <Field label={label}>
      <input
        name={name}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          if (!taken.includes(e.target.value)) onRename(e.target.value);
        }}
        onBlur={() => setText(value)}
      />
      {clash && <span className="hint">Já existe uma lacuna com esse nome.</span>}
    </Field>
  );
}

function BlockSelect({ name, label, blocks, value, onChange, optional }: { name: string; label: string; blocks: Theme['blocks']; value: string | undefined; onChange(v: string): void; optional?: boolean }) {
  return (
    <Field label={label}>
      <select name={name} value={value ?? ''} onChange={(e) => onChange(e.target.value)}>
        {(optional || !value) && <option value="">{optional ? '(tema todo)' : '(escolha)'}</option>}
        {blocks.map((b) => (
          <option key={b.id} value={b.id}>
            {b.id} · {b.title}
          </option>
        ))}
        {value && !blocks.some((b) => b.id === value) && <option value={value}>{value} (não existe)</option>}
      </select>
    </Field>
  );
}

// ---------------------------------------------------------------------------

export function Content({ onNavigate }: { onNavigate(screen: Screen): void }) {
  const admin = window.api.web.user?.admin === true;
  // The editor reports unsaved changes so the topbar "Início" can warn too.
  const editorDirty = useRef(false);
  const leave = () => {
    if (editorDirty.current && !window.confirm('Há mudanças não salvas. Sair do editor e descartá-las?')) return;
    onNavigate('lobby');
  };
  const [openId, setOpenId] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [list, setList] = useState<ThemeListResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reload = () => {
    setError(null);
    api()
      .list()
      .then(setList)
      .catch((e) => setError(errMsg(e)));
  };
  useEffect(() => {
    if (admin) reload();
  }, [admin]);

  if (!admin) {
    return (
      <div className="content">
        <header className="topbar">
          <button className="btn btn--ghost" onClick={() => onNavigate('lobby')}>
            <Icon name="back" />
            Início
          </button>
          <span className="topbar__title">Conteúdo</span>
        </header>
        <main className="content__body">
          <p className="notice notice--error">Só o administrador edita os temas.</p>
          <button className="btn btn--primary" onClick={() => onNavigate('lobby')}>
            Voltar para o início
          </button>
        </main>
      </div>
    );
  }

  return (
    <div className="content">
      <header className="topbar">
        <button className="btn btn--ghost" onClick={leave}>
          <Icon name="back" />
          Início
        </button>
        <span className="topbar__title">Conteúdo</span>
      </header>
      {importing ? (
        <ContentImport
          themes={list?.themes ?? []}
          grammarPointIds={list?.grammarPointIds ?? []}
          onDirtyChange={(d) => (editorDirty.current = d)}
          onClose={(themeId) => {
            editorDirty.current = false;
            setImporting(false);
            if (themeId) setOpenId(themeId);
            reload();
          }}
        />
      ) : openId ? (
        <Editor
          key={openId}
          themeId={openId}
          grammarPointIds={list?.grammarPointIds ?? []}
          onDirtyChange={(d) => (editorDirty.current = d)}
          onClose={() => {
            editorDirty.current = false;
            setOpenId(null);
            reload();
          }}
        />
      ) : (
        <ThemeList list={list} error={error} onOpen={setOpenId} onImport={() => setImporting(true)} />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// List view.

function ThemeList({ list, error, onOpen, onImport }: { list: ThemeListResult | null; error: string | null; onOpen(id: string): void; onImport(): void }) {
  const [creating, setCreating] = useState(false);
  const [id, setId] = useState('');
  const [title, setTitle] = useState('');
  const [kind, setKind] = useState<ThemeKind>('custom');
  const [busy, setBusy] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const create = async () => {
    setCreateError(null);
    const cleanId = id.trim();
    if (!THEME_ID_RE.test(cleanId)) {
      setCreateError('O id deve ser em kebab-case: letras minúsculas, números e "-" (ex.: "tech-screen").');
      return;
    }
    if (!title.trim()) {
      setCreateError('Dê um título ao tema.');
      return;
    }
    setBusy(true);
    try {
      const d = await api().create(newTheme(cleanId, title.trim(), kind));
      onOpen(d.theme.id);
    } catch (e) {
      setCreateError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="content__body">
      <div className="content__head">
        <h1>Temas</h1>
        <button className="btn btn--primary" onClick={() => setCreating((v) => !v)} aria-expanded={creating}>
          + Novo tema
        </button>
        <button className="btn btn--ghost" name="open-import" onClick={onImport}>
          Importar de PDF/texto
        </button>
      </div>
      {creating && (
        <form
          className="content-card content-inline-form"
          onSubmit={(e) => {
            e.preventDefault();
            void create();
          }}
        >
          <Field label="Id (kebab-case)">
            <input name="new-theme-id" value={id} onChange={(e) => setId(e.target.value)} placeholder="tech-screen" />
          </Field>
          <Field label="Título">
            <input name="new-theme-title" value={title} onChange={(e) => setTitle(e.target.value)} />
          </Field>
          <Field label="Tipo">
            <select name="new-theme-kind" value={kind} onChange={(e) => setKind(e.target.value as ThemeKind)}>
              {THEME_KINDS.map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </select>
          </Field>
          <button type="submit" className="btn btn--primary" disabled={busy}>
            Criar tema
          </button>
          <button type="button" className="btn btn--ghost" onClick={() => setCreating(false)}>
            Cancelar
          </button>
          {createError && <p className="notice notice--error content-field--wide">{createError}</p>}
        </form>
      )}
      {error && <p className="notice notice--error">{error}</p>}
      {!error && list === null && <p className="hint">Carregando…</p>}
      {list && list.themes.length === 0 && <p className="hint">Nenhum tema ainda.</p>}
      {list && list.themes.length > 0 && (
        <table className="content-table">
          <thead>
            <tr>
              <th>Tema</th>
              <th>Tipo</th>
              <th>Níveis com apoio</th>
              <th>Versão</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {list.themes.map((t) => (
              <tr key={t.id} onClick={() => onOpen(t.id)}>
                <td>
                  <button
                    className="content-table__open"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpen(t.id);
                    }}
                  >
                    {t.title}
                  </button>
                  <div className="hint">{t.id}</div>
                </td>
                <td>{t.kind}</td>
                <td>{t.packLevels.length ? t.packLevels.join(', ') : '—'}</td>
                <td>
                  {t.liveVersion !== null ? `v${t.liveVersion}` : 'nunca publicado'}
                  {t.status === 'draft' && <div className="hint">rascunho de v{t.version}</div>}
                </td>
                <td className={`content-status--${t.status}`}>{t.status === 'published' ? 'publicado' : 'rascunho'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </main>
  );
}

// ---------------------------------------------------------------------------
// Editor view.

type Tab = 'core' | CefrLevel;

function statusText(theme: Theme, liveVersion: number | null): string {
  if (theme.status === 'published') return `publicado v${theme.version}`;
  return liveVersion !== null ? `rascunho de v${theme.version}, no ar v${liveVersion}` : `rascunho de v${theme.version}, nunca publicado`;
}

function Editor({ themeId, grammarPointIds, onClose, onDirtyChange }: { themeId: string; grammarPointIds: string[]; onClose(): void; onDirtyChange(dirty: boolean): void }) {
  const [loaded, setLoaded] = useState<ThemeDetail | null>(null);
  const [theme, setTheme] = useState<Theme | null>(null);
  const [packs, setPacks] = useState<ThemeLevelPack[]>([]);
  const [tab, setTab] = useState<Tab>('core');
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [newLevel, setNewLevel] = useState<CefrLevel | ''>('');
  const [preview, setPreview] = useState<ThemePreviewResult | null>(null);
  const [previewLevel, setPreviewLevel] = useState<CefrLevel>('A1');
  const [showPreview, setShowPreview] = useState(false);

  useEffect(() => {
    let alive = true;
    api()
      .get(themeId)
      .then((d) => {
        if (!alive) return;
        setLoaded(d);
        setTheme(structuredClone(d.theme));
        setPacks(sortPacks(structuredClone(d.packs)));
      })
      .catch((e) => alive && setError(errMsg(e)));
    return () => {
      alive = false;
    };
  }, [themeId]);

  const loadedPack = (level: CefrLevel) => loaded?.packs.find((p) => p.level === level);
  const coreDirty = !!theme && !!loaded && !sameTheme(theme, loaded.theme);
  const packDirty = (p: ThemeLevelPack) => !samePack(p, loadedPack(p.level));
  const removedPacks = loaded ? loaded.packs.filter((lp) => !packs.some((p) => p.level === lp.level)) : [];
  const anyDirty = coreDirty || packs.some(packDirty) || removedPacks.length > 0;

  useEffect(() => {
    onDirtyChange(anyDirty);
    if (!anyDirty) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [anyDirty]);

  /** Applies a fresh ThemeDetail; `keepCore` keeps unsaved core edits, `keepLevels` unsaved packs. */
  const apply = (d: ThemeDetail, opts: { keepCore: boolean; touched?: CefrLevel }) => {
    const prevLoaded = loaded;
    setLoaded(d);
    if (!opts.keepCore) setTheme(structuredClone(d.theme));
    setPacks((local) => {
      const next = new Map<CefrLevel, ThemeLevelPack>(d.packs.map((p) => [p.level, structuredClone(p)]));
      for (const p of local) {
        if (p.level === opts.touched) continue;
        const was = prevLoaded?.packs.find((x) => x.level === p.level);
        if (!samePack(p, was)) next.set(p.level, p); // unsaved local edits survive
      }
      return sortPacks([...next.values()]);
    });
  };

  const run = async (what: () => Promise<void>) => {
    setError(null);
    setSaved(null);
    setBusy(true);
    try {
      await what();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  const update = (fn: (t: Theme) => void) =>
    setTheme((prev) => {
      if (!prev) return prev;
      const n = structuredClone(prev);
      fn(n);
      return n;
    });
  const updatePack = (level: CefrLevel, fn: (p: ThemeLevelPack) => void) =>
    setPacks((prev) =>
      prev.map((p) => {
        if (p.level !== level) return p;
        const n = structuredClone(p);
        fn(n);
        return n;
      }),
    );

  const checkTheme = (): Theme => {
    if (!theme) throw new Error('Tema não carregado.');
    const t = cleanTheme(theme);
    validateTheme(t); // throws with a pt-BR message
    return t;
  };

  const saveCore = async () => {
    const t = checkTheme();
    const d = await api().save(themeId, t);
    apply(d, { keepCore: false });
    return d;
  };

  const onSave = () =>
    run(async () => {
      await saveCore();
      setSaved('Salvo.');
    });

  const onPublish = () =>
    run(async () => {
      if (coreDirty) {
        if (!window.confirm('Há mudanças não salvas no núcleo. Salvar o rascunho e publicar?')) return;
        await saveCore();
      }
      const d = await api().publish(themeId);
      apply(d, { keepCore: false });
      setSaved(`Publicado como v${d.liveVersion ?? d.theme.version}.`);
    });

  const onDelete = () => {
    if (!window.confirm(`Excluir o tema "${theme?.title ?? themeId}" e todos os apoios? Isso não pode ser desfeito.`)) return;
    void run(async () => {
      await api().remove(themeId);
      onClose();
    });
  };

  const onBack = () => {
    if (anyDirty && !window.confirm('Há mudanças não salvas. Sair do editor e descartá-las?')) return;
    onClose();
  };

  const onPreview = () =>
    run(async () => {
      if (!theme) return;
      const r = await api().preview(themeId, { level: previewLevel, theme: cleanTheme(theme), packs: packs.map(cleanPack) });
      setPreview(r);
    });

  const savePack = (level: CefrLevel) =>
    run(async () => {
      const p = packs.find((x) => x.level === level);
      if (!p) return;
      const clean = cleanPack(p);
      validateLevelPack(clean);
      const d = await api().savePack(themeId, level, clean);
      apply(d, { keepCore: true, touched: level });
      setSaved('Salvo.');
    });

  const removePack = (level: CefrLevel) => {
    if (!window.confirm(`Excluir o apoio ${level}?`)) return;
    if (!loadedPack(level)) {
      setPacks((prev) => prev.filter((p) => p.level !== level));
      setTab('core');
      return;
    }
    void run(async () => {
      const d = await api().removePack(themeId, level);
      apply(d, { keepCore: true, touched: level });
      setPacks((prev) => prev.filter((p) => p.level !== level));
      setTab('core');
      setSaved('Apoio excluído.');
    });
  };

  const addPack = () => {
    if (!newLevel) return;
    setPacks((prev) => sortPacks([...prev, newLevelPack(themeId, newLevel)]));
    setTab(newLevel);
    setNewLevel('');
  };

  const freeLevels = CEFR_LEVELS.filter((l) => !packs.some((p) => p.level === l));
  const openPreview = () => {
    setPreviewLevel(tab === 'core' ? 'A1' : tab);
    setPreview(null);
    setShowPreview(true);
  };

  if (!theme || !loaded) {
    return (
      <main className="content__body">
        <button className="link-btn" onClick={onClose}>
          ← Voltar para os temas
        </button>
        {error ? <p className="notice notice--error">{error}</p> : <p className="hint">Carregando…</p>}
      </main>
    );
  }

  const pack = tab === 'core' ? null : packs.find((p) => p.level === tab) ?? null;

  return (
    <main className="content__body">
      <button className="link-btn" onClick={onBack} style={{ justifySelf: 'start' }}>
        ← Voltar para os temas
      </button>
      <div className="content__head">
        <h1>
          {loaded.theme.title} ({loaded.theme.kind} · {loaded.theme.durationHintMin} min · {statusText(loaded.theme, loaded.liveVersion)})
          {anyDirty && <span className="hint"> — mudanças não salvas</span>}
        </h1>
        <div className="content__actions">
          <button className="btn btn--outline" onClick={() => void onSave()} disabled={busy || !coreDirty}>
            Salvar rascunho
          </button>
          <button className="btn btn--outline" onClick={openPreview} disabled={busy}>
            Prévia do prompt
          </button>
          <button className="btn btn--primary" onClick={() => void onPublish()} disabled={busy || (loaded.theme.status === 'published' && !coreDirty)}>
            Publicar
          </button>
          <button className="btn btn--ghost" onClick={onDelete} disabled={busy}>
            Excluir tema
          </button>
        </div>
      </div>
      {error && (
        <p className="notice notice--error" role="alert">
          {error}
        </p>
      )}
      {saved && (
        <p className="content__saved" role="status">
          {saved}
        </p>
      )}

      {showPreview && (
        <section className="content-card" aria-label="Prévia do prompt">
          <div className="content-card__head">
            <h3>Prévia do prompt (rascunho local, sem salvar)</h3>
            <button className="content-mini" onClick={() => setShowPreview(false)}>
              Fechar prévia
            </button>
          </div>
          <div className="content-inline-form">
            <Field label="Nível do aluno">
              <select name="preview-level" value={previewLevel} onChange={(e) => setPreviewLevel(e.target.value as CefrLevel)}>
                {CEFR_LEVELS.map((l) => (
                  <option key={l} value={l}>
                    {l}
                  </option>
                ))}
              </select>
            </Field>
            <button className="btn btn--outline" onClick={() => void onPreview()} disabled={busy}>
              Gerar prévia
            </button>
          </div>
          {preview && (
            <>
              <p className="hint">
                {preview.chars} caracteres · {preview.packLevel ? `apoio usado: ${preview.packLevel}` : 'sem apoio para este nível'}
              </p>
              <pre className="content-preview" data-testid="prompt-preview">
                {preview.prompt}
              </pre>
            </>
          )}
        </section>
      )}

      <div className="content-tabs" role="tablist">
        <button className="content-tab" role="tab" aria-selected={tab === 'core'} onClick={() => setTab('core')}>
          <span className={coreDirty ? 'content-tab--dirty' : ''}>Núcleo</span>
        </button>
        {packs.map((p) => (
          <button key={p.level} className="content-tab" role="tab" aria-selected={tab === p.level} onClick={() => setTab(p.level)}>
            <span className={packDirty(p) ? 'content-tab--dirty' : ''}>Apoio {p.level}</span>
          </button>
        ))}
        {freeLevels.length > 0 && (
          <span className="content-tabs__new">
            <select name="new-pack-level" aria-label="Nível do novo apoio" value={newLevel} onChange={(e) => setNewLevel(e.target.value as CefrLevel | '')}>
              <option value="">nível…</option>
              {freeLevels.map((l) => (
                <option key={l} value={l}>
                  {l}
                </option>
              ))}
            </select>
            <button className="content-mini" onClick={addPack} disabled={!newLevel}>
              + nível
            </button>
          </span>
        )}
      </div>

      {tab === 'core' && <CoreTab theme={theme} update={update} grammarPointIds={grammarPointIds} />}
      {pack && (
        <PackTab
          key={pack.level}
          pack={pack}
          theme={theme}
          saved={!!loadedPack(pack.level)}
          dirty={packDirty(pack)}
          busy={busy}
          update={(fn) => updatePack(pack.level, fn)}
          onSave={() => void savePack(pack.level)}
          onRemove={() => removePack(pack.level)}
        />
      )}
    </main>
  );
}

// ---------------------------------------------------------------------------
// Núcleo tab.

function uniqueId(prefix: string, taken: string[]): string {
  let n = 1;
  while (taken.includes(`${prefix}${n}`)) n++;
  return `${prefix}${n}`;
}
const allQuestionIds = (t: Theme) => [...t.blocks.flatMap((b) => b.questions.map((q) => q.id)), ...(t.warmUp ? [t.warmUp.id] : [])];
const emptyQuestion = (id: string): ThemeQuestion => ({ id, text: '', variations: [], followUps: [], checks: [] });

export function CoreTab({ theme, update, grammarPointIds }: { theme: Theme; update(fn: (t: Theme) => void): void; grammarPointIds: string[] }) {
  const moveBlock = (i: number, d: -1 | 1) =>
    update((t) => {
      const [b] = t.blocks.splice(i, 1);
      t.blocks.splice(i + d, 0, b);
    });

  return (
    <>
      <section className="content-card">
        <h2>Tema</h2>
        <div className="content-grid">
          <Field label="Id">
            <input name="theme-id" value={theme.id} readOnly />
          </Field>
          <Field label="Título">
            <input name="theme-title" value={theme.title} onChange={(e) => update((t) => void (t.title = e.target.value))} />
          </Field>
          <Field label="Resumo" wide>
            <textarea name="theme-summary" rows={2} value={theme.summary} onChange={(e) => update((t) => void (t.summary = e.target.value))} />
          </Field>
          <Field label="Tipo">
            <select name="theme-kind" value={theme.kind} onChange={(e) => update((t) => void (t.kind = e.target.value as ThemeKind))}>
              {THEME_KINDS.map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Duração sugerida (min)">
            <input
              name="theme-duration"
              type="number"
              min={1}
              max={60}
              value={theme.durationHintMin}
              onChange={(e) => update((t) => void (t.durationHintMin = Number(e.target.value)))}
            />
          </Field>
          <Field label="Papel do entrevistador (opcional)">
            <input
              name="interviewer-role"
              value={theme.interviewer?.role ?? ''}
              onChange={(e) => update((t) => void (t.interviewer = { ...(t.interviewer ?? { role: '' }), role: e.target.value }))}
            />
          </Field>
          <Field label="Tom do entrevistador (opcional)">
            <input
              name="interviewer-tone"
              value={theme.interviewer?.tone ?? ''}
              onChange={(e) => update((t) => void (t.interviewer = { ...(t.interviewer ?? { role: '' }), tone: e.target.value }))}
            />
          </Field>
        </div>
      </section>

      <section className="content-card">
        <div className="content-card__head">
          <h2>Aquecimento (opcional)</h2>
          {theme.warmUp ? (
            <button className="content-mini" onClick={() => update((t) => void delete t.warmUp)}>
              Remover aquecimento
            </button>
          ) : (
            <button className="content-mini" onClick={() => update((t) => void (t.warmUp = emptyQuestion(uniqueId('warm-up-', allQuestionIds(t)))))}>
              + Aquecimento
            </button>
          )}
        </div>
        {theme.warmUp && (
          <QuestionEditor
            name="warmup"
            label="Pergunta de aquecimento"
            q={theme.warmUp}
            grammarPointIds={grammarPointIds}
            update={(fn) => update((t) => t.warmUp && fn(t.warmUp))}
          />
        )}
      </section>

      {theme.blocks.map((b, i) => (
        <section className="content-card" key={i} aria-label={`Bloco ${i + 1}`}>
          <div className="content-card__head">
            <h2>
              Bloco {i + 1}: {b.title || b.id}
            </h2>
            <span className="content__actions">
              <button className="content-mini" aria-label={`Mover bloco ${i + 1} para cima`} disabled={i === 0} onClick={() => moveBlock(i, -1)}>
                ↑
              </button>
              <button className="content-mini" aria-label={`Mover bloco ${i + 1} para baixo`} disabled={i === theme.blocks.length - 1} onClick={() => moveBlock(i, 1)}>
                ↓
              </button>
              <button
                className="content-mini"
                aria-label={`Excluir bloco ${i + 1}`}
                disabled={theme.blocks.length <= 1}
                onClick={() => window.confirm(`Excluir o bloco "${b.title || b.id}"?`) && update((t) => void t.blocks.splice(i, 1))}
              >
                🗑
              </button>
            </span>
          </div>
          <div className="content-grid">
            <Field label="Id do bloco">
              <input name={`block-${i}-id`} value={b.id} onChange={(e) => update((t) => void (t.blocks[i].id = e.target.value))} />
            </Field>
            <Field label="Título do bloco">
              <input name={`block-${i}-title`} value={b.title} onChange={(e) => update((t) => void (t.blocks[i].title = e.target.value))} />
            </Field>
            <Field label="O que o bloco avalia" wide>
              <textarea name={`block-${i}-purpose`} rows={2} value={b.purpose} onChange={(e) => update((t) => void (t.blocks[i].purpose = e.target.value))} />
            </Field>
            <Field label="Estrutura de resposta">
              <select
                name={`block-${i}-framework`}
                value={b.answerFramework ?? ''}
                onChange={(e) =>
                  update((t) => {
                    if (e.target.value) t.blocks[i].answerFramework = e.target.value as AnswerFramework;
                    else delete t.blocks[i].answerFramework;
                  })
                }
              >
                <option value="">(nenhuma)</option>
                {ANSWER_FRAMEWORKS.map((f) => (
                  <option key={f} value={f}>
                    {f}
                  </option>
                ))}
              </select>
            </Field>
            <label className="content-check">
              <input
                type="checkbox"
                name={`block-${i}-waits`}
                checked={!!b.waitsForCandidateQuestion}
                onChange={(e) => update((t) => void (t.blocks[i].waitsForCandidateQuestion = e.target.checked))}
              />
              Espera a pergunta do candidato (bloco final)
            </label>
            <IdChecks
              label="Foco de gramática"
              name={`block-${i}-grammar`}
              options={grammarPointIds}
              value={b.grammarPointIds}
              onChange={(v) => update((t) => void (t.blocks[i].grammarPointIds = v))}
            />
          </div>
          {b.questions.map((q, j) => (
            <div className="content-card content-card--nested" key={j}>
              <div className="content-card__head">
                <h4>Pergunta {j + 1}</h4>
                <button
                  className="content-mini"
                  aria-label={`Remover pergunta ${j + 1} do bloco ${i + 1}`}
                  disabled={b.questions.length <= 1}
                  onClick={() => update((t) => void t.blocks[i].questions.splice(j, 1))}
                >
                  Remover pergunta
                </button>
              </div>
              <QuestionEditor
                name={`q-${i}-${j}`}
                label={`Pergunta ${j + 1}`}
                q={q}
                grammarPointIds={grammarPointIds}
                update={(fn) => update((t) => fn(t.blocks[i].questions[j]))}
              />
            </div>
          ))}
          <button
            className="content-mini content-add"
            onClick={() => update((t) => void t.blocks[i].questions.push(emptyQuestion(uniqueId('q', allQuestionIds(t)))))}
          >
            + Pergunta
          </button>
        </section>
      ))}
      <button
        className="btn btn--outline content-add"
        onClick={() =>
          update((t) => {
            const id = uniqueId('block-', t.blocks.map((b) => b.id));
            t.blocks.push({ id, title: `Bloco ${t.blocks.length + 1}`, purpose: '', grammarPointIds: [], questions: [emptyQuestion(uniqueId('q', allQuestionIds(t)))] });
          })
        }
      >
        + Bloco
      </button>

      <section className="content-card">
        <h2>Autoavaliação (relatório)</h2>
        <StringList label="Item da autoavaliação" name="selfcheck" items={theme.selfCheck} onChange={(v) => update((t) => void (t.selfCheck = v))} />
      </section>
    </>
  );
}

function QuestionEditor({ name, label, q, grammarPointIds, update }: { name: string; label: string; q: ThemeQuestion; grammarPointIds: string[]; update(fn: (q: ThemeQuestion) => void): void }) {
  const ga = q.goodAnswer ?? { mustHave: [], avoid: [], lengthHint: '' };
  const setGa = (fn: (g: NonNullable<ThemeQuestion['goodAnswer']>) => void) =>
    update((x) => {
      const g = x.goodAnswer ?? { mustHave: [], avoid: [], lengthHint: '' };
      fn(g);
      x.goodAnswer = g;
    });
  return (
    <div className="content-grid">
      <Field label={`Id (${label})`}>
        <input name={`${name}-id`} value={q.id} onChange={(e) => update((x) => void (x.id = e.target.value))} />
      </Field>
      <Field label={`Texto (${label})`} wide>
        <textarea name={`${name}-text`} rows={2} value={q.text} onChange={(e) => update((x) => void (x.text = e.target.value))} />
      </Field>
      <StringList label="Variação" name={`${name}-variations`} items={q.variations} onChange={(v) => update((x) => void (x.variations = v))} addLabel="+ Variação" />
      <StringList label="Follow-up" name={`${name}-followups`} items={q.followUps} onChange={(v) => update((x) => void (x.followUps = v))} addLabel="+ Follow-up" />
      <Field label="O que a pergunta quer saber (pt, opcional)" wide>
        <input name={`${name}-intent`} value={q.intentPt ?? ''} onChange={(e) => update((x) => void (x.intentPt = e.target.value))} />
      </Field>
      <StringList label="Boa resposta: precisa ter" name={`${name}-musthave`} items={ga.mustHave} onChange={(v) => setGa((g) => void (g.mustHave = v))} />
      <StringList label="Boa resposta: evitar" name={`${name}-avoid`} items={ga.avoid} onChange={(v) => setGa((g) => void (g.avoid = v))} />
      <Field label="Boa resposta: tamanho" wide>
        <input name={`${name}-length-hint`} value={ga.lengthHint} onChange={(e) => setGa((g) => void (g.lengthHint = e.target.value))} />
      </Field>
      <IdChecks label="Checagens (biblioteca de gramática)" name={`${name}-checks`} options={grammarPointIds} value={q.checks} onChange={(v) => update((x) => void (x.checks = v))} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Apoio {level} tab.

export function PackTab({
  pack,
  theme,
  saved,
  dirty,
  busy,
  update,
  onSave,
  onRemove,
}: {
  pack: ThemeLevelPack;
  theme: Theme;
  saved: boolean;
  dirty: boolean;
  busy: boolean;
  update(fn: (p: ThemeLevelPack) => void): void;
  /** Without onSave/onRemove (the import review), the save and delete buttons are not shown. */
  onSave?(): void;
  onRemove?(): void;
}) {
  const blocks = theme.blocks;
  const questions = useMemo(() => blocks.flatMap((b) => b.questions.map((q) => ({ id: q.id, label: `${b.id} / ${q.id}: ${q.text.slice(0, 60)}` }))), [blocks]);
  const setOpt = <T extends object, K extends keyof T>(o: T, k: K, v: T[K] | '') => {
    if (v === '' || v === undefined) delete o[k];
    else o[k] = v as T[K];
  };

  return (
    <>
      <div className="content__head">
        <h2 style={{ margin: 0 }}>
          Apoio {pack.level} {!saved && <span className="hint">(novo, ainda não salvo)</span>}
        </h2>
        {onSave && onRemove && (
          <div className="content__actions">
            <button className="btn btn--primary" onClick={onSave} disabled={busy || !dirty}>
              Salvar apoio
            </button>
            <button className="btn btn--ghost" onClick={onRemove} disabled={busy}>
              Excluir apoio
            </button>
          </div>
        )}
      </div>
      <p className="hint">O apoio vale para este nível e os acima, até o próximo apoio. Salvar muda o tema no ar na hora (o apoio não tem versão).</p>

      <section className="content-card">
        <fieldset className="content-radio">
          <legend>Quando mostrar a ajuda</legend>
          <label className="content-check">
            <input type="radio" name="pack-hint-timing" value="immediate" checked={pack.hintTiming === 'immediate'} onChange={() => update((p) => void (p.hintTiming = 'immediate'))} />
            na hora
          </label>
          <label className="content-check">
            <input
              type="radio"
              name="pack-hint-timing"
              value="after-attempt"
              checked={pack.hintTiming === 'after-attempt'}
              onChange={() => update((p) => void (p.hintTiming = 'after-attempt'))}
            />
            só depois que o aluno tentar
          </label>
        </fieldset>
      </section>

      <section className="content-card">
        <h2>Frases-modelo</h2>
        {pack.frames.map((f, k) => (
          <div className="content-card content-card--nested" key={k}>
            <div className="content-card__head">
              <h4>Frase {k + 1}</h4>
              <button className="content-mini" aria-label={`Remover frase ${k + 1}`} onClick={() => update((p) => void p.frames.splice(k, 1))}>
                Remover
              </button>
            </div>
            <div className="content-grid">
              <BlockSelect name={`frame-${k}-block`} label="Bloco" blocks={blocks} value={f.blockId} onChange={(v) => update((p) => void (p.frames[k].blockId = v))} />
              <Field label="Passo STAR (opcional)">
                <select name={`frame-${k}-step`} value={f.step ?? ''} onChange={(e) => update((p) => setOpt(p.frames[k], 'step', e.target.value as StarStep | ''))}>
                  <option value="">(nenhum)</option>
                  {STAR_STEPS.map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </select>
              </Field>
              <label className="content-check">
                <input type="checkbox" name={`frame-${k}-followup`} checked={!!f.forFollowUp} onChange={(e) => update((p) => void (p.frames[k].forFollowUp = e.target.checked))} />
                Para o follow-up
              </label>
              <Field label="Modelo da frase" wide>
                <input name={`frame-${k}-template`} value={f.template} onChange={(e) => update((p) => void (p.frames[k].template = e.target.value))} />
              </Field>
              <fieldset className="content-list content-field--wide">
                <legend>Lacunas (nome → opções separadas por vírgula)</legend>
                {Object.entries(f.slots).map(([slot, opts], s) => (
                  <div className="content-grid" key={s}>
                    <SlotName
                      name={`frame-${k}-slot-${s}-name`}
                      label={`Nome da lacuna ${s + 1}`}
                      value={slot}
                      taken={Object.keys(f.slots).filter((x) => x !== slot)}
                      onRename={(next) =>
                        update((p) => {
                          const entries = Object.entries(p.frames[k].slots);
                          entries[s] = [next, entries[s][1]];
                          p.frames[k].slots = Object.fromEntries(entries);
                        })
                      }
                    />
                    <CommaInput
                      name={`frame-${k}-slot-${s}-options`}
                      label={`Opções da lacuna ${s + 1}`}
                      value={opts}
                      onChange={(v) =>
                        update((p) => {
                          const entries = Object.entries(p.frames[k].slots);
                          entries[s] = [entries[s][0], v];
                          p.frames[k].slots = Object.fromEntries(entries);
                        })
                      }
                    />
                    <button
                      className="content-mini content-add"
                      aria-label={`Remover lacuna ${s + 1} da frase ${k + 1}`}
                      onClick={() => update((p) => p.frames[k].slots && void delete p.frames[k].slots[slot])}
                    >
                      Remover lacuna
                    </button>
                  </div>
                ))}
                <button
                  className="content-mini content-add"
                  onClick={() => update((p) => void (p.frames[k].slots[uniqueId('slot', Object.keys(p.frames[k].slots))] = []))}
                >
                  + Lacuna
                </button>
              </fieldset>
            </div>
          </div>
        ))}
        <button className="content-mini content-add" onClick={() => update((p) => void p.frames.push({ blockId: blocks[0]?.id ?? '', template: '', slots: {} }))}>
          + Frase
        </button>
      </section>

      <section className="content-card">
        <h2>Vocabulário</h2>
        {pack.vocabulary.map((v, k) => (
          <div className="content-grid content-card content-card--nested" key={k}>
            <Field label="Termo">
              <input name={`vocab-${k}-term`} value={v.term} onChange={(e) => update((p) => void (p.vocabulary[k].term = e.target.value))} />
            </Field>
            <Field label="Significado (pt, opcional)">
              <input name={`vocab-${k}-gloss`} value={v.glossPt ?? ''} onChange={(e) => update((p) => void (p.vocabulary[k].glossPt = e.target.value))} />
            </Field>
            <Field label="Categoria">
              <input name={`vocab-${k}-category`} value={v.category} onChange={(e) => update((p) => void (p.vocabulary[k].category = e.target.value))} />
            </Field>
            <BlockSelect optional name={`vocab-${k}-block`} label="Bloco (opcional)" blocks={blocks} value={v.blockId} onChange={(x) => update((p) => setOpt(p.vocabulary[k], 'blockId', x))} />
            <button className="content-mini content-add" aria-label={`Remover termo ${k + 1}`} onClick={() => update((p) => void p.vocabulary.splice(k, 1))}>
              Remover termo
            </button>
          </div>
        ))}
        <button className="content-mini content-add" onClick={() => update((p) => void p.vocabulary.push({ term: '', category: '' }))}>
          + Termo
        </button>
      </section>

      <section className="content-card">
        <h2>Erros comuns</h2>
        {pack.commonMistakes.map((m, k) => (
          <div className="content-grid content-card content-card--nested" key={k}>
            <Field label="Errado">
              <input name={`mistake-${k}-wrong`} value={m.wrong} onChange={(e) => update((p) => void (p.commonMistakes[k].wrong = e.target.value))} />
            </Field>
            <Field label="Certo">
              <input name={`mistake-${k}-right`} value={m.right} onChange={(e) => update((p) => void (p.commonMistakes[k].right = e.target.value))} />
            </Field>
            <Field label="Explicação (pt, opcional)" wide>
              <input name={`mistake-${k}-explanation`} value={m.explanationPt ?? ''} onChange={(e) => update((p) => void (p.commonMistakes[k].explanationPt = e.target.value))} />
            </Field>
            <button className="content-mini content-add" aria-label={`Remover erro ${k + 1}`} onClick={() => update((p) => void p.commonMistakes.splice(k, 1))}>
              Remover erro
            </button>
          </div>
        ))}
        <button className="content-mini content-add" onClick={() => update((p) => void p.commonMistakes.push({ wrong: '', right: '' }))}>
          + Erro comum
        </button>
      </section>

      <section className="content-card">
        <h2>Explicações em português</h2>
        {pack.explanationsPt.map((x, k) => (
          <div className="content-grid content-card content-card--nested" key={k}>
            <BlockSelect optional name={`explanation-${k}-block`} label="Bloco (opcional)" blocks={blocks} value={x.blockId} onChange={(v) => update((p) => setOpt(p.explanationsPt[k], 'blockId', v))} />
            <Field label="Explicação" wide>
              <textarea name={`explanation-${k}-text`} rows={2} value={x.text} onChange={(e) => update((p) => void (p.explanationsPt[k].text = e.target.value))} />
            </Field>
            <button className="content-mini content-add" aria-label={`Remover explicação ${k + 1}`} onClick={() => update((p) => void p.explanationsPt.splice(k, 1))}>
              Remover explicação
            </button>
          </div>
        ))}
        <button className="content-mini content-add" onClick={() => update((p) => void p.explanationsPt.push({ text: '' }))}>
          + Explicação
        </button>
      </section>

      <section className="content-card">
        <h2>Respostas-modelo (só para o coach)</h2>
        {pack.modelAnswers.map((m, k) => (
          <div className="content-grid content-card content-card--nested" key={k}>
            <BlockSelect optional name={`model-${k}-block`} label="Bloco (opcional)" blocks={blocks} value={m.blockId} onChange={(v) => update((p) => setOpt(p.modelAnswers[k], 'blockId', v))} />
            <Field label="Resposta-modelo" wide>
              <textarea name={`model-${k}-text`} rows={5} value={m.text} onChange={(e) => update((p) => void (p.modelAnswers[k].text = e.target.value))} />
            </Field>
            <button className="content-mini content-add" aria-label={`Remover resposta-modelo ${k + 1}`} onClick={() => update((p) => void p.modelAnswers.splice(k, 1))}>
              Remover resposta-modelo
            </button>
          </div>
        ))}
        <button className="content-mini content-add" onClick={() => update((p) => void p.modelAnswers.push({ text: '' }))}>
          + Resposta-modelo
        </button>
      </section>

      <section className="content-card">
        <h2>Perguntas simplificadas</h2>
        {(pack.questionOverrides ?? []).map((o, k) => (
          <div className="content-grid content-card content-card--nested" key={k}>
            <Field label="Pergunta">
              <select
                name={`override-${k}-question`}
                value={o.questionId}
                onChange={(e) => update((p) => p.questionOverrides && void (p.questionOverrides[k].questionId = e.target.value))}
              >
                {!o.questionId && <option value="">(escolha)</option>}
                {questions.map((q) => (
                  <option key={q.id} value={q.id}>
                    {q.label}
                  </option>
                ))}
                {o.questionId && !questions.some((q) => q.id === o.questionId) && <option value={o.questionId}>{o.questionId} (não existe)</option>}
              </select>
            </Field>
            <Field label="Texto mais simples" wide>
              <input
                name={`override-${k}-text`}
                value={o.simplerText}
                onChange={(e) => update((p) => p.questionOverrides && void (p.questionOverrides[k].simplerText = e.target.value))}
              />
            </Field>
            <button
              className="content-mini content-add"
              aria-label={`Remover pergunta simplificada ${k + 1}`}
              onClick={() => update((p) => p.questionOverrides && void p.questionOverrides.splice(k, 1))}
            >
              Remover pergunta simplificada
            </button>
          </div>
        ))}
        <button
          className="content-mini content-add"
          onClick={() => update((p) => void (p.questionOverrides = [...(p.questionOverrides ?? []), { questionId: questions[0]?.id ?? '', simplerText: '' }]))}
        >
          + Pergunta simplificada
        </button>
      </section>
    </>
  );
}
