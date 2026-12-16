// "Vagas" (plan, wireframe 4.6): the student's job targets. A list (active and archived apart) and an
// editor: title, company, who the interviewer speaks for (the real company, as a simulation, or the
// practice company), the posting as Markdown, its requirements (extracted from the text by a heuristic,
// then edited by hand) and the cross-reference with the CV (evidence, gap and linked card stories per
// requirement). "Atualizar cruzamento com meu Claude" drafts requirements and notes through the content
// drafting flow (target `job`): the same MCP command and copy/paste fallback as the admin import screen,
// then a review side by side with the current values before applying.
//
// Everything here is the student's own data: the server keeps it private (`/api/jobs`).

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  extractRequirements,
  MAX_JOB_MARKDOWN_BYTES,
  MAX_JOB_REQUIREMENTS,
  nextRequirementId,
  validateJobTarget,
  type JobCompanyMode,
  type JobMatchNote,
  type JobRequirement,
  type JobTarget,
  type JobTargetInput,
} from '../../../shared/jobTargets';
import { isOpen, type ContentImport } from '../../../shared/contentImports';
import type { NewContentImportRequest } from '../../../shared/contentImportsApi';
import type { StarStory } from '../../../shared/types';
import type { Screen } from '../App';
import type { SettingsSection } from './Settings';
import { Icon } from '../components/Icon';
import { MarkdownPreview } from '../components/MarkdownPreview';
import { DOCUMENT_ACCEPT, extractErrorText, warningTexts } from '../components/StudentDocumentPanel';
// Types only: the extraction module (and its workers) is loaded on demand, when a file is picked.
import type { ExtractResult } from '../extract/textExtraction.ts';
import { fileLabel, jobTextFromFile } from '../jobFile.ts';
import { DRAFT_COMMAND } from './ContentImport';
import './content.css';
import './jobs.css';

const POLL_MS = 2500;
/** Stories a match note may link (validateMatchNotes). */
const MAX_NOTE_STORIES = 4;

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

interface Props {
  onNavigate(screen: Screen, section?: SettingsSection): void;
  /** Back to the Lobby (it reads the jobs again). */
  onBack(): void;
  /** Back to the Lobby with this job chosen. */
  onUseJob(id: string): void;
}

const emptyDraft = (): JobTargetInput => ({
  title: '',
  company: '',
  companyMode: 'real',
  markdown: '',
  requirements: [],
  matchNotes: [],
  archived: false,
});

const inputOf = (j: JobTarget): JobTargetInput => ({
  title: j.title,
  company: j.company,
  companyMode: j.companyMode,
  markdown: j.markdown,
  requirements: j.requirements.map((r) => ({ ...r })),
  matchNotes: j.matchNotes.map((m) => ({ ...m, storyIds: [...m.storyIds] })),
  archived: j.archived,
});

/** "6 requisitos: 4 obrigatórios, 2 desejáveis". */
export function requirementsSummary(reqs: readonly Pick<JobRequirement, 'kind'>[]): string {
  const must = reqs.filter((r) => r.kind === 'must').length;
  const nice = reqs.length - must;
  if (reqs.length === 0) return 'Nenhum requisito';
  return `${reqs.length} ${reqs.length === 1 ? 'requisito' : 'requisitos'}: ${must} ${must === 1 ? 'obrigatório' : 'obrigatórios'}, ${nice} ${nice === 1 ? 'desejável' : 'desejáveis'}`;
}

/** The field names of the validator's messages, in Portuguese (the messages are already pt-BR). */
function friendlyError(message: string, reqs: readonly JobRequirement[]): string {
  const reqNo = (i: string) => `${Number(i) + 1}`;
  return message
    .replace(/campo "title"/g, 'campo "título"')
    .replace(/campo "company"/g, 'campo "empresa"')
    .replace(/campo "markdown"/g, 'campo "texto da vaga"')
    .replace(/campo "requirements\[(\d+)\]\.text"/g, (_, i: string) => `texto do requisito ${reqNo(i)}`)
    .replace(/campo "requirements"/g, 'lista de requisitos')
    .replace(/campo "matchNotes\[(\d+)\]\.(evidence|gap)"/g, (_, _i: string, f: string) => (f === 'evidence' ? 'a evidência de um requisito' : 'a lacuna de um requisito'))
    .replace(/a nota do requisito "([^"]+)"/g, (_, id: string) => {
      const n = reqs.findIndex((r) => r.id === id);
      return n >= 0 ? `o cruzamento do requisito ${n + 1}` : `o cruzamento do requisito "${id}"`;
    });
}

/**
 * What goes to the validator: notes only for existing requirements, and a note with no evidence, no gap
 * and no linked story is just dropped (nothing was filled in).
 */
function cleanDraft(d: JobTargetInput): JobTargetInput {
  const ids = new Set(d.requirements.map((r) => r.id));
  return {
    ...d,
    matchNotes: d.matchNotes
      .filter((m) => ids.has(m.requirementId))
      .filter((m) => m.evidence.trim() || (m.gap ?? '').trim() || m.storyIds.length > 0)
      .map((m) => ({ ...m, evidence: m.evidence.trim(), ...(m.gap?.trim() ? { gap: m.gap.trim() } : { gap: undefined }) })),
  };
}

const utf8 = (s: string) => new TextEncoder().encode(s).length;
const kb = (bytes: number) => (bytes / 1024).toLocaleString('pt-BR', { maximumFractionDigits: 1, minimumFractionDigits: 1 });

/** The job draft of the content-drafting flow, read loosely (the server validated it). */
function jobDraftOf(imp: ContentImport | null): { requirements: JobRequirement[]; matchNotes: JobMatchNote[] } | null {
  const d = imp?.draft as { requirements?: unknown; matchNotes?: unknown } | null | undefined;
  if (!d || !Array.isArray(d.requirements)) return null;
  return { requirements: d.requirements as JobRequirement[], matchNotes: Array.isArray(d.matchNotes) ? (d.matchNotes as JobMatchNote[]) : [] };
}

export function Jobs({ onNavigate, onBack, onUseJob }: Props) {
  const [jobs, setJobs] = useState<JobTarget[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  // The job being edited (id null = a new one, not saved yet).
  const [editing, setEditing] = useState<{ id: string | null; draft: JobTargetInput } | null>(null);
  const [saved, setSaved] = useState<JobTarget | null>(null);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<null | 'extract' | 'delete' | 'leave'>(null);
  // Where "Sair sem salvar" goes: back to the list (null) or to "Seu perfil".
  const [leaveTo, setLeaveTo] = useState<null | 'profile'>(null);
  const [preview, setPreview] = useState(false);
  // The student's card stories (linked per requirement) and whether a CV is saved.
  const [stories, setStories] = useState<StarStory[] | null>(null);
  const [hasCv, setHasCv] = useState<boolean | null>(null);
  // The cross-reference import of this job (pending or drafted).
  const [imp, setImp] = useState<ContentImport | null>(null);
  const [promptText, setPromptText] = useState<string | null>(null);
  const [reply, setReply] = useState('');
  const [copied, setCopied] = useState(false);
  // Job text from a PDF/DOCX, read in the browser (the file is never uploaded).
  const [reading, setReading] = useState<string | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [fileNotes, setFileNotes] = useState<string[]>([]);
  const [fileSource, setFileSource] = useState<string | null>(null);
  // The text the file replaced, for [Desfazer] (null = nothing to undo).
  const [beforeFile, setBeforeFile] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // The latest editor state: reading a file takes a while, and the student may keep typing meanwhile.
  const editingRef = useRef(editing);
  editingRef.current = editing;

  const reload = async () => {
    try {
      setJobs(await window.api.web.jobs.list());
      setListError(null);
    } catch (e) {
      setListError(errMsg(e));
    }
  };

  useEffect(() => {
    void reload();
    window.api.profile
      .get()
      .then((p) => setStories(p.profile?.stories ?? []))
      .catch(() => setStories([]));
    window.api.web.documents
      .get('cv')
      .then((d) => setHasCv(d !== null))
      .catch(() => setHasCv(null));
  }, []);

  const resetFile = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setReading(null);
    setFileError(null);
    setFileNotes([]);
    setFileSource(null);
    setBeforeFile(null);
  };
  useEffect(() => () => abortRef.current?.abort(), []);

  const resetImport = () => {
    setImp(null);
    setPromptText(null);
    setReply('');
    setCopied(false);
  };

  const open = async (job: JobTarget | null) => {
    setError(null);
    setNotice(null);
    setConfirm(null);
    setDirty(false);
    setPreview(false);
    resetImport();
    resetFile();
    setSaved(job);
    setEditing({ id: job?.id ?? null, draft: job ? inputOf(job) : emptyDraft() });
    if (!job) return;
    // An open cross-reference of this job (e.g. the page was reloaded): continue it.
    try {
      const { imports } = await window.api.web.contentImports.list();
      const mine = imports.find((i) => i.target === 'job' && isOpen(i) && i.params.jobTargetId === job.id);
      if (mine) setImp((await window.api.web.contentImports.get(mine.id)).import);
    } catch {
      // no open import to show
    }
  };

  const leave = (to: null | 'profile' = leaveTo) => {
    if (editing && dirty && confirm !== 'leave') {
      setLeaveTo(to);
      setConfirm('leave');
      return;
    }
    setLeaveTo(null);
    if (to === 'profile') {
      onNavigate('settings', 'profile');
      return;
    }
    setEditing(null);
    setSaved(null);
    setConfirm(null);
    resetImport();
    resetFile();
    void reload();
  };

  const change = (patch: Partial<JobTargetInput>) => {
    if (!editing) return;
    setEditing({ ...editing, draft: { ...editing.draft, ...patch } });
    setDirty(true);
    setNotice(null);
  };

  // ------------------------------------------------------------ requirements and notes

  const draft = editing?.draft ?? null;
  const reqs = draft?.requirements ?? [];
  const noteOf = (id: string): JobMatchNote => draft?.matchNotes.find((m) => m.requirementId === id) ?? { requirementId: id, evidence: '', storyIds: [] };

  const setReq = (id: string, patch: Partial<JobRequirement>) => change({ requirements: reqs.map((r) => (r.id === id ? { ...r, ...patch } : r)) });
  const removeReq = (id: string) =>
    change({ requirements: reqs.filter((r) => r.id !== id), matchNotes: (draft?.matchNotes ?? []).filter((m) => m.requirementId !== id) });
  const addReq = () => change({ requirements: [...reqs, { id: nextRequirementId(reqs), text: '', kind: 'must' }] });
  const setNote = (id: string, patch: Partial<JobMatchNote>) => {
    const notes = draft?.matchNotes ?? [];
    const next = { ...noteOf(id), ...patch };
    change({ matchNotes: notes.some((m) => m.requirementId === id) ? notes.map((m) => (m.requirementId === id ? next : m)) : [...notes, next] });
  };

  const extract = (force = false) => {
    if (!draft) return;
    const found = extractRequirements(draft.markdown);
    if (found.length === 0) {
      setError('Não achei requisitos no texto (listas com "-" ou "*" sob um título como "Requisitos"). Adicione à mão.');
      return;
    }
    if (reqs.length > 0 && !force) {
      setConfirm('extract');
      return;
    }
    setConfirm(null);
    setError(null);
    // New ids (req-1…): the old notes would point to other requirements, so they go away.
    change({ requirements: found, matchNotes: [] });
  };

  // ------------------------------------------------------------ job text from a file

  const pickFile = async (f: File | undefined) => {
    if (fileInputRef.current) fileInputRef.current.value = ''; // the same file can be picked again
    if (!f || !editing) return;
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setReading(fileLabel(f.name));
    setFileError(null);
    // The previous file's line and notes stay until this one is read: a failed read leaves the text as it was.
    try {
      const mod = await import('../extract/textExtraction.ts');
      const r: ExtractResult = await mod.extractDocumentText(f, { signal: ctrl.signal });
      const cur = editingRef.current;
      // Opening another job or leaving the editor aborts the read (resetFile).
      if (ctrl.signal.aborted || !cur) return;
      const out = jobTextFromFile(r.markdown);
      if (!out.ok) {
        // Nothing read (a scanned PDF): the field keeps what it had.
        setFileError(out.error);
        return;
      }
      const notes = warningTexts(r.warnings.filter((w) => w.code !== 'no-text'));
      if (out.overText) notes.unshift(out.overText);
      setFileNotes(notes);
      const previous = cur.draft.markdown;
      setBeforeFile(previous.trim() && previous !== out.markdown ? previous : null);
      setFileSource(fileLabel(f.name));
      // Functional update: keeps whatever else was edited while the file was being read.
      setEditing((e) => (e ? { ...e, draft: { ...e.draft, markdown: out.markdown } } : e));
      setDirty(true);
      setNotice(null);
    } catch (e) {
      if (ctrl.signal.aborted) return;
      setFileError(extractErrorText(e));
    } finally {
      if (abortRef.current === ctrl) {
        abortRef.current = null;
        setReading(null);
      }
    }
  };

  const undoFile = () => {
    if (beforeFile === null) return;
    change({ markdown: beforeFile });
    setBeforeFile(null);
    setFileSource(null);
    setFileNotes([]);
  };

  // ------------------------------------------------------------ save, archive, delete

  /** Validates and saves; returns the saved job (null on error, already shown). */
  const save = async (patch: Partial<JobTargetInput> = {}): Promise<JobTarget | null> => {
    if (!editing) return null;
    setError(null);
    setNotice(null);
    const next = cleanDraft({ ...editing.draft, ...patch });
    let input: JobTargetInput;
    try {
      input = validateJobTarget(next);
    } catch (e) {
      setError(friendlyError(errMsg(e), next.requirements));
      return null;
    }
    setBusy(true);
    try {
      const job = editing.id ? await window.api.web.jobs.save(editing.id, input) : await window.api.web.jobs.create(input);
      setEditing({ id: job.id, draft: inputOf(job) });
      setSaved(job);
      setDirty(false);
      return job;
    } catch (e) {
      setError(errMsg(e));
      return null;
    } finally {
      setBusy(false);
    }
  };

  const saveClick = async () => {
    if (await save()) setNotice('Vaga salva.');
  };

  const toggleArchive = async () => {
    if (!draft) return;
    const archived = !draft.archived;
    if (await save({ archived })) setNotice(archived ? 'Vaga arquivada: ela não aparece mais no Lobby.' : 'Vaga de volta ao Lobby.');
  };

  const remove = async () => {
    if (!editing?.id) return;
    setBusy(true);
    setError(null);
    try {
      await window.api.web.jobs.remove(editing.id);
      setEditing(null);
      setSaved(null);
      setConfirm(null);
      resetImport();
      await reload();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  const useInLobby = async () => {
    const job = dirty || !editing?.id ? await save() : saved;
    if (job) onUseJob(job.id);
  };

  // ------------------------------------------------------------ cross-reference with the student's Claude

  const startCrossRef = async () => {
    setError(null);
    setNotice(null);
    const job = dirty || !editing?.id ? await save() : saved;
    if (!job) return;
    setBusy(true);
    try {
      // `job` takes only the job id: the server copies the posting and adds the CV and the card stories.
      const req: NewContentImportRequest = { target: 'job', jobTargetId: job.id };
      resetImport();
      setImp((await window.api.web.contentImports.create(req)).import);
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!imp || imp.status !== 'pending') return;
    let alive = true;
    const id = imp.id;
    const timer = window.setInterval(() => {
      window.api.web.contentImports
        .get(id)
        .then((r) => {
          if (!alive) return;
          if (r.import.status === 'drafted') setImp(r.import);
          else if (r.import.status !== 'pending') {
            setImp(null);
            setError('Este cruzamento foi fechado em outra aba.');
          }
        })
        .catch(() => {}); // a missed poll is retried on the next tick
    }, POLL_MS);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [imp?.id, imp?.status]);

  const showPrompt = async () => {
    if (!imp) return;
    try {
      setPromptText((await window.api.web.contentImports.prompt(imp.id)).text);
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
      setImp((await window.api.web.contentImports.submitReply(imp.id, reply)).import);
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  const applyDraft = async () => {
    if (!imp || !editing?.id) return;
    setBusy(true);
    setError(null);
    try {
      await window.api.web.contentImports.apply(imp.id, { draft: imp.draft });
      const job = await window.api.web.jobs.get(editing.id);
      setEditing({ id: job.id, draft: inputOf(job) });
      setSaved(job);
      setDirty(false);
      resetImport();
      setNotice('Cruzamento aplicado: requisitos e notas atualizados.');
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  const discardImport = async () => {
    if (!imp) return;
    setBusy(true);
    setError(null);
    try {
      await window.api.web.contentImports.discard(imp.id);
      resetImport();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  // ------------------------------------------------------------ render

  const active = useMemo(() => (jobs ?? []).filter((j) => !j.archived), [jobs]);
  const archived = useMemo(() => (jobs ?? []).filter((j) => j.archived), [jobs]);
  const storyTitle = (id: string) => {
    const s = stories?.find((x) => x.id === id);
    return s ? s.title || s.id : id;
  };

  const header = (
    <header className="topbar">
      <button className="btn btn--ghost" name="jobs-back" onClick={editing ? () => leave(null) : onBack}>
        <Icon name="back" />
        {editing ? 'Vagas' : 'Início'}
      </button>
      <span className="topbar__title">Vagas</span>
    </header>
  );

  if (!editing || !draft) {
    const row = (j: JobTarget) => (
      <li key={j.id} className="jobs-row" data-testid="job-row" data-job={j.id}>
        <button className="jobs-row__open" name="job-open" onClick={() => void open(j)}>
          <strong>
            {j.title} – {j.company}
          </strong>
          <span className="hint">
            {requirementsSummary(j.requirements)} · {j.companyMode === 'real' ? 'empresa real (simulação)' : 'empresa fictícia'}
          </span>
        </button>
      </li>
    );
    return (
      <div className="content jobs">
        {header}
        <main className="content__body">
          <div className="content__head">
            <h1>Vagas</h1>
            <div className="content__actions">
              <button className="btn btn--primary" name="job-new" onClick={() => void open(null)}>
                + Colar vaga
              </button>
            </div>
          </div>
          <p className="hint">
            Cole o texto de uma vaga real: o app tira os requisitos, cruza com o seu CV e a entrevista pode perguntar sobre eles (tema
            &quot;Requisitos da vaga&quot; no início). Tudo aqui é só seu.
          </p>
          {listError && (
            <p className="notice notice--error" role="alert">
              Não foi possível ler as vagas. Detalhe: {listError}
            </p>
          )}
          {jobs === null && !listError && <p className="hint">Carregando…</p>}
          {jobs !== null && active.length === 0 && <p className="hint">Nenhuma vaga ainda. Use &quot;+ Colar vaga&quot;.</p>}
          {active.length > 0 && (
            <ul className="jobs-list" data-testid="jobs-list">
              {active.map(row)}
            </ul>
          )}
          {archived.length > 0 && (
            <section className="content-card" data-testid="jobs-archived">
              <h2>Arquivadas</h2>
              <ul className="jobs-list">{archived.map(row)}</ul>
            </section>
          )}
        </main>
      </div>
    );
  }

  const bytes = utf8(draft.markdown);
  const review = jobDraftOf(imp);
  const noStories = stories !== null && stories.length === 0;

  return (
    <div className="content jobs">
      {header}
      <main className="content__body" data-testid="job-editor">
        <div className="content__head">
          <h1>{editing.id ? `${saved?.title ?? draft.title} – ${saved?.company ?? draft.company}` : 'Nova vaga'}</h1>
          <div className="content__actions">
            {dirty && <span className="content__saved">Alterações não salvas</span>}
            <button className="btn btn--primary" name="job-save" disabled={busy} onClick={() => void saveClick()}>
              Salvar
            </button>
          </div>
        </div>

        {confirm === 'leave' && (
          <div className="notice notice--error jobs-confirm" role="alert">
            <p>Há alterações não salvas nesta vaga. Sair sem salvar?</p>
            <div className="content__actions">
              <button
                className="btn btn--ghost"
                name="job-leave-cancel"
                onClick={() => {
                  setConfirm(null);
                  setLeaveTo(null);
                }}
              >
                Continuar editando
              </button>
              <button className="btn btn--primary" name="job-leave-confirm" onClick={() => leave()}>
                Sair sem salvar
              </button>
            </div>
          </div>
        )}
        {error && (
          <p className="notice notice--error" role="alert" data-testid="job-error">
            {error}
          </p>
        )}
        {notice && (
          <p className="notice" role="status" data-testid="job-notice">
            {notice}
          </p>
        )}

        <section className="content-card">
          <h2>Vaga</h2>
          <div className="content-grid">
            <label className="content-field">
              <span>Título</span>
              <input name="job-title" value={draft.title} maxLength={120} onChange={(e) => change({ title: e.target.value })} placeholder="Backend Developer" />
            </label>
            <label className="content-field">
              <span>Empresa</span>
              <input name="job-company" value={draft.company} maxLength={120} onChange={(e) => change({ company: e.target.value })} />
            </label>
            <fieldset className="content-checks content-field--wide" role="radiogroup">
              <legend>Quem a entrevistadora representa</legend>
              {(['real', 'fictional'] as JobCompanyMode[]).map((mode) => (
                <label key={mode} className="content-check">
                  <input type="radio" name="job-company-mode" value={mode} checked={draft.companyMode === mode} onChange={() => change({ companyMode: mode })} />
                  {mode === 'real' ? 'A empresa real da vaga' : 'Uma empresa fictícia (a empresa de prática do app)'}
                </label>
              ))}
              <p className="hint jobs-mode-hint">
                {draft.companyMode === 'real'
                  ? 'É uma simulação: a empresa real não participa. O app mostra o aviso "Simulação" na chamada.'
                  : 'A entrevista usa a empresa de prática do app; os requisitos da vaga continuam valendo.'}
              </p>
            </fieldset>
          </div>
        </section>

        <section className="content-card">
          <div className="content-card__head">
            <h2>Texto da vaga</h2>
            <label className="content-check">
              <input type="checkbox" name="job-preview" checked={preview} onChange={(e) => setPreview(e.target.checked)} />
              Pré-visualizar
            </label>
          </div>
          <div className="jobs-file" data-testid="job-file">
            <label className="btn btn--ghost jobs-file__pick">
              <input
                ref={fileInputRef}
                type="file"
                name="job-file"
                className="sr-only"
                accept={DOCUMENT_ACCEPT}
                disabled={reading !== null}
                onChange={(e) => void pickFile(e.target.files?.[0])}
              />
              Ler de um arquivo (PDF ou DOCX)
            </label>
            <span className="hint">O arquivo é lido no seu navegador e não é enviado; só o texto entra no campo abaixo, como se você tivesse colado.</span>
          </div>
          {reading && (
            <p className="notice" role="status" data-testid="job-file-reading">
              Lendo {reading}…
            </p>
          )}
          {fileError && (
            <p className="notice notice--error" role="alert" data-testid="job-file-error">
              {fileError}
            </p>
          )}
          {fileSource && !reading && (
            <div className="notice" role="status" data-testid="job-file-done">
              <p>
                Texto lido de {fileSource}. Confira e corrija antes de extrair os requisitos.
                {beforeFile !== null && ' O texto que estava no campo foi substituído.'}
              </p>
              {fileNotes.length > 0 && (
                <ul data-testid="job-file-notes">
                  {fileNotes.map((n) => (
                    <li key={n}>{n}</li>
                  ))}
                </ul>
              )}
              {beforeFile !== null && (
                <button className="btn btn--ghost" name="job-file-undo" onClick={undoFile}>
                  Desfazer (voltar ao texto anterior)
                </button>
              )}
            </div>
          )}
          <div className={preview ? 'jobs-markdown jobs-markdown--split' : 'jobs-markdown'}>
            <label className="content-field">
              <span>Cole aqui o texto da vaga (Markdown) ou leia de um arquivo</span>
              <textarea name="job-markdown" rows={14} value={draft.markdown} onChange={(e) => change({ markdown: e.target.value })} />
            </label>
            {preview && (
              <div className="jobs-markdown__preview" data-testid="job-preview">
                <MarkdownPreview markdown={draft.markdown} />
              </div>
            )}
          </div>
          <p className={`hint${bytes > MAX_JOB_MARKDOWN_BYTES ? ' jobs-over' : ''}`} data-testid="job-size">
            {kb(bytes)} KB de {MAX_JOB_MARKDOWN_BYTES / 1024} KB
          </p>
        </section>

        <section className="content-card" data-testid="job-requirements">
          <div className="content-card__head">
            <h2>Requisitos</h2>
            <span className="hint" data-testid="job-requirements-summary">
              {requirementsSummary(reqs)}
            </span>
          </div>
          <div className="content__actions jobs-actions-left">
            <button className="btn btn--ghost" name="job-extract" disabled={!draft.markdown.trim()} onClick={() => extract()}>
              Extrair requisitos do texto
            </button>
          </div>
          {confirm === 'extract' && (
            <div className="notice jobs-confirm" role="alert">
              <p>
                Substituir os {reqs.length} requisitos atuais pelos do texto? As notas de cruzamento atuais também saem.
              </p>
              <div className="content__actions">
                <button className="btn btn--ghost" name="job-extract-cancel" onClick={() => setConfirm(null)}>
                  Cancelar
                </button>
                <button className="btn btn--primary" name="job-extract-confirm" onClick={() => extract(true)}>
                  Substituir
                </button>
              </div>
            </div>
          )}
          {reqs.length === 0 ? (
            <p className="hint">Nenhum requisito. Extraia do texto ou adicione à mão.</p>
          ) : (
            <ol className="jobs-reqs">
              {reqs.map((r, i) => {
                const note = noteOf(r.id);
                const full = note.storyIds.length >= MAX_NOTE_STORIES;
                return (
                  <li key={r.id} className="jobs-req" data-req={r.id}>
                    <div className="content-list__row">
                      <input
                        name="req-text"
                        data-req={r.id}
                        aria-label={`Requisito ${i + 1}`}
                        value={r.text}
                        maxLength={200}
                        onChange={(e) => setReq(r.id, { text: e.target.value })}
                      />
                      <label className="content-check">
                        <input type="checkbox" name="req-must" data-req={r.id} checked={r.kind === 'must'} onChange={(e) => setReq(r.id, { kind: e.target.checked ? 'must' : 'nice' })} />
                        obrigatório
                      </label>
                      <button className="content-mini" name="req-remove" data-req={r.id} onClick={() => removeReq(r.id)} aria-label={`Remover o requisito ${i + 1}`}>
                        Remover
                      </button>
                    </div>
                    <div className="jobs-note" data-testid="job-note" data-req={r.id}>
                      <label className="content-field">
                        <span>Evidência no seu CV</span>
                        <input name="note-evidence" data-req={r.id} value={note.evidence} maxLength={400} onChange={(e) => setNote(r.id, { evidence: e.target.value })} />
                      </label>
                      <label className="content-field">
                        <span>Lacuna (o que falta)</span>
                        <input name="note-gap" data-req={r.id} value={note.gap ?? ''} maxLength={400} onChange={(e) => setNote(r.id, { gap: e.target.value })} />
                      </label>
                      {stories && stories.length > 0 && (
                        <fieldset className="content-checks content-field--wide">
                          <legend>Histórias do seu cartão que servem aqui</legend>
                          {stories.map((s) => {
                            const on = note.storyIds.includes(s.id);
                            return (
                              <label key={s.id} className="content-check">
                                <input
                                  type="checkbox"
                                  name="note-story"
                                  data-req={r.id}
                                  value={s.id}
                                  checked={on}
                                  disabled={!on && full}
                                  onChange={() => setNote(r.id, { storyIds: on ? note.storyIds.filter((x) => x !== s.id) : [...note.storyIds, s.id] })}
                                />
                                {s.title || s.id}
                              </label>
                            );
                          })}
                        </fieldset>
                      )}
                    </div>
                  </li>
                );
              })}
            </ol>
          )}
          <div className="content__actions jobs-actions-left">
            <button className="content-mini content-add" name="req-add" disabled={reqs.length >= MAX_JOB_REQUIREMENTS} onClick={addReq}>
              + Requisito
            </button>
          </div>
          {noStories && (
            <p className="hint" data-testid="job-no-stories">
              Para ligar histórias aos requisitos, preencha as histórias reais em{' '}
              <button className="link-btn" name="job-go-profile" onClick={() => leave('profile')}>
                Seu perfil
              </button>
              .
            </p>
          )}
        </section>

        <section className="content-card" data-testid="job-crossref">
          <h2>Cruzamento com o CV</h2>
          <p className="hint">
            O seu agente de IA lê a vaga, o seu CV e o seu cartão e sugere requisitos e notas. Você revisa antes de aplicar.
          </p>
          {hasCv === false && (
            <p className="notice" data-testid="job-no-cv">
              Sem CV salvo: o cruzamento usa só o seu cartão.
            </p>
          )}
          {!imp && (
            <div className="content__actions jobs-actions-left">
              <button className="btn btn--ghost" name="job-crossref" disabled={busy} onClick={() => void startCrossRef()}>
                Atualizar cruzamento com minha IA
              </button>
            </div>
          )}

          {imp && imp.status === 'pending' && (
            <div data-testid="job-draft-step">
              <p className="content-import__status" data-status={imp.status} aria-live="polite">
                Aguardando o seu agente de IA…
              </p>
              <p>No seu agente de IA, com o conector do Interview Lab, use o prompt <code>draft-content</code>. No Claude Code:</p>
              <p>
                <code className="content-import__command">{DRAFT_COMMAND}</code>
              </p>
              <p className="hint">Esta tela confere sozinha a cada poucos segundos e abre a revisão quando o rascunho chegar.</p>
              <details
                className="content-import__fallback"
                onToggle={(e) => {
                  if (e.currentTarget.open && promptText === null) void showPrompt();
                }}
              >
                <summary>Sem o conector? Copie o pedido para qualquer IA e cole a resposta</summary>
                <div className="content__actions jobs-actions-left">
                  <button className="btn btn--ghost" name="job-copy-prompt" disabled={promptText === null} onClick={() => void copyPrompt()}>
                    {copied ? 'Copiado' : 'Copiar pedido'}
                  </button>
                </div>
                <textarea name="job-prompt" rows={8} readOnly value={promptText ?? 'Carregando…'} onFocus={(e) => e.currentTarget.select()} />
                <label className="content-field content-field--wide">
                  <span>Resposta da IA (JSON)</span>
                  <textarea name="job-reply" rows={8} value={reply} onChange={(e) => setReply(e.target.value)} placeholder='{"draft": {...}, "uncertain": [...]}' />
                </label>
                <button className="btn btn--primary" name="job-send-reply" disabled={busy} onClick={() => void sendReply()}>
                  Enviar resposta
                </button>
              </details>
              <div className="content__actions jobs-actions-left">
                <button className="btn btn--ghost" name="job-import-discard" disabled={busy} onClick={() => void discardImport()}>
                  Descartar
                </button>
              </div>
            </div>
          )}

          {imp && imp.status === 'drafted' && (
            <div data-testid="job-review">
              <p>Revise a sugestão. Aplicar troca os requisitos e as notas desta vaga pelos da sugestão.</p>
              {imp.review && (imp.review.uncertain.length > 0 || imp.review.warnings.length > 0) && (
                <ul className="content-import__warnings" data-testid="job-review-notes">
                  {imp.review.uncertain.map((u) => (
                    <li key={`u-${u.field}`}>
                      <code>{u.field}</code>: {u.note}
                    </li>
                  ))}
                  {imp.review.warnings.map((w) => (
                    <li key={`w-${w}`}>{w}</li>
                  ))}
                </ul>
              )}
              {review ? (
                <table className="jobs-review">
                  <thead>
                    <tr>
                      <th scope="col">Sugestão da IA</th>
                      <th scope="col">Agora</th>
                    </tr>
                  </thead>
                  <tbody>
                    {review.requirements.map((r) => {
                      const n = review.matchNotes.find((m) => m.requirementId === r.id);
                      const curReq = reqs.find((x) => x.id === r.id);
                      const cur = draft.matchNotes.find((m) => m.requirementId === r.id);
                      return (
                        <tr key={r.id} data-req={r.id}>
                          <td>
                            <NoteView req={r} note={n} storyTitle={storyTitle} />
                          </td>
                          <td>{curReq ? <NoteView req={curReq} note={cur} storyTitle={storyTitle} /> : <span className="hint">(novo)</span>}</td>
                        </tr>
                      );
                    })}
                    {reqs
                      .filter((r) => !review.requirements.some((x) => x.id === r.id))
                      .map((r) => (
                        <tr key={`gone-${r.id}`} data-req={r.id}>
                          <td>
                            <span className="hint">(sai)</span>
                          </td>
                          <td>
                            <NoteView req={r} note={draft.matchNotes.find((m) => m.requirementId === r.id)} storyTitle={storyTitle} />
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              ) : (
                <p className="notice notice--error">O rascunho não tem requisitos para mostrar.</p>
              )}
              {dirty && <p className="hint">Aplicar descarta as alterações não salvas desta tela.</p>}
              <div className="content__actions jobs-actions-left">
                <button className="btn btn--ghost" name="job-import-discard" disabled={busy} onClick={() => void discardImport()}>
                  Descartar
                </button>
                <button className="btn btn--primary" name="job-import-apply" disabled={busy || !review} onClick={() => void applyDraft()}>
                  Aplicar
                </button>
              </div>
            </div>
          )}
        </section>

        <section className="content-card">
          <div className="content__actions jobs-actions-left">
            <button className="btn btn--primary" name="job-use" disabled={busy || draft.archived} onClick={() => void useInLobby()}>
              Usar no Lobby
            </button>
            {editing.id && (
              <button className="btn btn--ghost" name="job-archive" disabled={busy} onClick={() => void toggleArchive()}>
                {draft.archived ? 'Desarquivar' : 'Arquivar'}
              </button>
            )}
            {editing.id && (
              <button className="btn btn--ghost" name="job-delete" disabled={busy} onClick={() => setConfirm('delete')}>
                Apagar
              </button>
            )}
          </div>
          {draft.archived && <p className="hint">Vaga arquivada: desarquive para usar no Lobby.</p>}
          {confirm === 'delete' && (
            <div className="notice notice--error jobs-confirm" role="alert">
              <p>Apagar esta vaga, os requisitos e o cruzamento? Não dá para desfazer.</p>
              <div className="content__actions">
                <button className="btn btn--ghost" name="job-delete-cancel" onClick={() => setConfirm(null)}>
                  Cancelar
                </button>
                <button className="btn btn--primary" name="job-delete-confirm" disabled={busy} onClick={() => void remove()}>
                  Apagar vaga
                </button>
              </div>
            </div>
          )}
        </section>
      </main>
    </div>
  );
}

/** One requirement and its note, read-only (review table). */
function NoteView({ req, note, storyTitle }: { req: JobRequirement; note: JobMatchNote | undefined; storyTitle(id: string): string }) {
  return (
    <div className="jobs-noteview">
      <strong>{req.text}</strong> <span className="hint">({req.kind === 'must' ? 'obrigatório' : 'desejável'})</span>
      {note?.evidence && <div>Evidência: {note.evidence}</div>}
      {note?.gap && <div>Lacuna: {note.gap}</div>}
      {note && note.storyIds.length > 0 && <div>Histórias: {note.storyIds.map(storyTitle).join(', ')}</div>}
      {!note && <div className="hint">Sem nota</div>}
    </div>
  );
}
