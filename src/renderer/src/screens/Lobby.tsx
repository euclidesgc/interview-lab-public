import { useEffect, useState } from 'react';
import type { LobbyOptions, LobbyTheme, ProfileGetResult } from '../../../shared/types';
import { CEFR_LEVELS, isCefrLevel, type CefrLevel } from '../../../shared/levelProfiles';
import {
  clampThemeMinutes,
  jobThemeAvailable,
  lobbyThemes,
  MAX_SESSION_MINUTES,
  MAX_THEME_MINUTES,
  orderedThemes,
  setThemeMinutes,
  THEME_KIND_LABEL,
  themeMinutesOf,
  toggleTheme,
  totalMinutes,
} from '../lobbyChoice';
import { JOB_THEME_MIN_REQUIREMENTS, JOB_THEME_TITLE, type LobbyJob } from '../../../shared/jobTargets';
import type { Screen } from '../App';
import type { SettingsSection } from './Settings';
import { useMedia } from '../media';
import { Icon } from '../components/Icon';
import { SelfView } from '../components/SelfView';
import { DeviceSelect } from '../components/DeviceSelect';
import { setVoiceCast, unlockAudio, useVoice, warmVoice, type VoiceView } from '../voice';
import { AVATAR_IDS, castName, castSpeakerNames, type AvatarId, type Cast } from '../../../shared/avatars';
import { assignRole, capitalize, genderWords, loadCast, saveCast, type GenderWords } from '../castChoice';
import { AVATAR_PORTRAITS } from '../avatar-portraits';
import { refreshRecordVideoSetting, useRecordVideoSetting } from '../recorder';
import { useConnector } from '../connector';
import { ConnectorSection } from '../components/ConnectorSection';
import { dismissLocalRunTip, isLocalRunTipDismissed, PUBLIC_REPO_URL, shouldShowLocalRunTip } from '../localRunTip';
import { WebAccount } from '../components/WebAccount';
import { minutesLabel, useVideoLimit } from './useVideoLimit';
import { BrowserSttProgress } from '../stt/SttProgress';

interface Props {
  /** Themes and company (null until `GET /api/lobby` answers). */
  lobby: LobbyOptions | null;
  loadError: string | null;
  /** The checked themes (App state, remembered in `il.themes`). */
  themeIds: string[];
  onThemesChange(ids: string[]): void;
  /** Level of this session only (null = the saved level). Never saved to the settings. */
  level: CefrLevel | null;
  onLevelChange(level: CefrLevel | null): void;
  /** The job target of the call (`il.jobTargetId`, one of `lobby.jobs`) or null. */
  jobTargetId: string | null;
  onJobChange(id: string | null): void;
  /** Minutes the student changed per theme (`il.themeMinutes`). */
  themeMinutes: Record<string, number>;
  onThemeMinutesChange(minutes: Record<string, number>): void;
  onNavigate(screen: Screen, section?: SettingsSection): void;
}

/** Estado discreto da voz no lobby: preparando, pronta ou o que vai faltar na chamada. */
function VoiceHint({ voice, interviewer, words }: { voice: VoiceView; interviewer: string; words: GenderWords }) {
  const s = voice.status;
  let tone = 'wait';
  let text = 'Preparando a voz…';
  if (s && !voice.warming) {
    if (s.stt === 'error') {
      tone = 'warn';
      text = `${s.sttError ?? 'A transcrição de voz não está disponível.'} Na chamada, você responde digitando.`;
    } else if (s.tts === 'error') {
      tone = 'warn';
      text = `${s.ttsError ?? `A voz ${words.article === 'a' ? 'da' : 'do'} ${words.interviewerNoun} não está disponível.`} ${capitalize(words.article)} ${interviewer} vai aparecer só em texto.`;
    } else if (s.stt === 'ready' && s.tts === 'ready') {
      tone = 'ok';
      text = `Voz pronta: ${words.article} ${interviewer} fala e você responde falando.`;
    }
  }
  return (
    <>
      <p className={`hint voice-hint voice-hint--${tone}`} role="status">
        <span className="voice-hint__dot" aria-hidden="true" />
        <span>{text}</span>
      </p>
      <BrowserVoiceProgress voice={voice} />
      <BrowserSttProgress />
    </>
  );
}

/**
 * Carga da voz no navegador (Kokoro, ~340 MB na primeira vez; depois vem do cache). Discreto: some
 * quando termina, e se falhar a voz continua vindo do servidor sem aviso.
 */
/**
 * Quem participa: um cartão por avatar, com o retrato e o nome no papel atual. Escolher um como quem
 * entrevista faz do outro o coach (grupo de opções: setas do teclado trocam a escolha).
 */
function CastPicker({ cast, onChange }: { cast: Cast; onChange(next: Cast): void }) {
  const pick = (id: AvatarId) => onChange(assignRole(cast, 'interviewer', id));
  return (
    <div className="cast-picker" role="radiogroup" aria-label="Quem entrevista você">
      {AVATAR_IDS.map((id, i) => {
        const interviewer = cast.interviewer === id;
        const role = interviewer ? 'interviewer' : 'coach';
        const words = genderWords(id);
        return (
          <button
            key={id}
            type="button"
            role="radio"
            aria-checked={interviewer}
            tabIndex={interviewer ? 0 : -1}
            data-avatar={id}
            data-role={role}
            className={`cast-card cast-card--${role}`}
            onClick={() => pick(id)}
            onKeyDown={(e) => {
              if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
              e.preventDefault();
              const step = e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 1;
              const next = AVATAR_IDS[(i + step + AVATAR_IDS.length) % AVATAR_IDS.length];
              pick(next);
              const group = e.currentTarget.parentElement;
              requestAnimationFrame(() => group?.querySelector<HTMLButtonElement>(`[data-avatar="${next}"]`)?.focus());
            }}
          >
            <img className="cast-card__portrait" src={AVATAR_PORTRAITS[id]} alt="" width={160} height={90} />
            <span className="cast-card__text">
              <span className="cast-card__role">{interviewer ? `${words.interviewerTitle} · inglês` : 'Coach · português'}</span>
              <span className="cast-card__name">{castName(id, role)}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

/**
 * The themes of the call: 1 to `max` checkboxes. The interview runs them in the canonical order
 * (screening → behavioral → technical → custom), with one closing at the end; the student does not reorder.
 */
function ThemePicker({
  themes,
  chosen,
  max,
  onChange,
  themeMinutes,
  onMinutesChange,
}: {
  themes: LobbyTheme[];
  chosen: string[];
  max: number;
  onChange(ids: string[]): void;
  themeMinutes: Record<string, number>;
  onMinutesChange(minutes: Record<string, number>): void;
}) {
  const full = chosen.length >= max;
  const ordered = orderedThemes(chosen, themes);
  const minutes = totalMinutes(chosen, themes, themeMinutes);
  const order = ordered.map((t) => t.title).concat(ordered.length >= 2 ? ['Encerramento'] : []);
  return (
    <fieldset className="theme-picker">
      <legend className="cast-section__title">Temas desta entrevista (até {max}, na ordem da entrevista)</legend>
      {themes.length === 0 ? (
        <p className="hint">Nenhum tema publicado ainda.</p>
      ) : (
        <ul className="theme-list">
          {themes.map((t) => {
            const checked = chosen.includes(t.id);
            return (
              <li key={t.id} className="theme-row">
                <label className={`theme-option${checked ? ' theme-option--on' : ''}${!checked && full ? ' theme-option--off' : ''}`}>
                  <input
                    type="checkbox"
                    name="lobby-theme"
                    value={t.id}
                    checked={checked}
                    disabled={!checked && full}
                    onChange={() => onChange(toggleTheme(chosen, t.id, max))}
                  />
                  <span className="theme-option__text">
                    <span className="theme-option__head">
                      <span className="theme-option__title" lang="en">
                        {t.title}
                      </span>
                      <span className="theme-option__meta">
                        {THEME_KIND_LABEL[t.kind] ?? t.kind} · ~{t.durationHintMin} min
                      </span>
                    </span>
                    {t.summary && <span className="theme-option__summary">{t.summary}</span>}
                  </span>
                </label>
                {/* Outside the label: clicking the field must not toggle the theme. */}
                {checked && (
                  <MinutesField
                    theme={t}
                    value={themeMinutesOf(t, themeMinutes)}
                    onChange={(v) => onMinutesChange(setThemeMinutes(themeMinutes, t, v))}
                  />
                )}
              </li>
            );
          })}
        </ul>
      )}
      {full && themes.length > max && <p className="hint">Limite de {max} temas: desmarque um para trocar.</p>}
      <p className="theme-total" role="status">
        {ordered.length === 0 ? (
          'Escolha pelo menos um tema.'
        ) : (
          <>
            Total previsto: {minutes} min · {ordered.length} {ordered.length === 1 ? 'tema' : 'temas'} · ordem: {order.join(' → ')}
          </>
        )}
      </p>
      {minutes > MAX_SESSION_MINUTES && (
        <p className="notice notice--error theme-total__over" role="alert">
          Passa do limite de {MAX_SESSION_MINUTES} minutos por entrevista: diminua os minutos ou desmarque um tema.
        </p>
      )}
    </fieldset>
  );
}

/**
 * Minutes of one checked theme. The text is local while typing (it may be empty for a moment); a valid
 * number is applied at once (clamped to 1..12) and leaving the field shows the applied value again.
 */
function MinutesField({ theme, value, onChange }: { theme: LobbyTheme; value: number; onChange(v: number): void }) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  return (
    <label className="theme-minutes">
      <input
        type="number"
        name="theme-minutes"
        data-theme={theme.id}
        min={1}
        max={MAX_THEME_MINUTES}
        step={1}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          const m = clampThemeMinutes(e.target.value);
          if (m !== null) {
            onChange(m);
            if (String(m) !== e.target.value) setText(String(m));
          }
        }}
        onBlur={() => setText(String(value))}
        aria-label={`Minutos de ${theme.title}`}
      />
      <span>min</span>
    </label>
  );
}

/** The job target of this interview ("Vagas" manages them). */
function JobPicker({ jobs, value, onChange, onManage }: { jobs: LobbyJob[]; value: string | null; onChange(id: string | null): void; onManage(): void }) {
  return (
    <div className="job-picker">
      <label htmlFor="lobby-job">Vaga-alvo</label>
      <select id="lobby-job" name="lobby-job" value={value ?? ''} onChange={(e) => onChange(e.target.value || null)}>
        <option value="">Nenhuma</option>
        {jobs.map((j) => (
          <option key={j.id} value={j.id}>
            {j.title} – {j.company}
          </option>
        ))}
      </select>
      <button type="button" className="link-btn" name="lobby-manage-jobs" onClick={onManage}>
        {jobs.length === 0 ? 'Colar uma vaga' : 'Gerenciar vagas'}
      </button>
    </div>
  );
}

/** Level of this interview only: starts at the saved level; changing it never touches the settings. */
function LevelPicker({ saved, level, onChange }: { saved: CefrLevel | null; level: CefrLevel | null; onChange(level: CefrLevel | null): void }) {
  const value = level ?? saved ?? '';
  return (
    <div className="level-picker">
      <label htmlFor="lobby-level">Seu nível nesta entrevista</label>
      <select
        id="lobby-level"
        name="lobby-level"
        value={value}
        onChange={(e) => {
          const v = e.target.value;
          if (isCefrLevel(v)) onChange(v === saved ? null : v);
        }}
      >
        {value === '' && <option value="">…</option>}
        {CEFR_LEVELS.map((l) => (
          <option key={l} value={l}>
            {l}
          </option>
        ))}
      </select>
      {saved && <small className="level-picker__saved">(salvo: {saved})</small>}
    </div>
  );
}

function BrowserVoiceProgress({ voice }: { voice: VoiceView }) {
  const b = voice.browserTts;
  if (b.state !== 'loading' && b.state !== 'probing') return null;
  const pct = b.total > 0 ? Math.min(100, Math.round((b.loaded / b.total) * 100)) : null;
  const text =
    b.state === 'probing' ? 'Testando a voz neste navegador…' : `Baixando a voz para este navegador${pct === null ? '…' : `: ${pct}%`} (só na primeira vez)`;
  return (
    <p className="hint voice-hint voice-hint--browser" aria-live="off">
      <small>{text}</small>
    </p>
  );
}

export function Lobby({
  lobby,
  loadError,
  themeIds,
  onThemesChange,
  level,
  onLevelChange,
  jobTargetId,
  onJobChange,
  themeMinutes,
  onThemeMinutesChange,
  onNavigate,
}: Props) {
  const m = useMedia();
  const connector = useConnector();
  const chip = !connector
    ? { tone: 'wait', text: 'Verificando o conector de IA…' }
    : connector.phase === 'none'
      ? { tone: 'warn', text: 'Conector de IA não configurado' }
      : connector.phase === 'rejected'
        ? { tone: 'warn', text: 'Conector de IA com token antigo' }
        : connector.phase === 'pending'
          ? { tone: 'wait', text: 'Conector de IA aguardando o seu agente' }
          : connector.phase === 'ready'
            ? { tone: 'ok', text: 'Conector de IA pronto' }
            : { tone: 'ok', text: 'Agente de IA conectado' };
  // "Conectado" = o aluno já gerou o token do conector. O agente só entra depois que a chamada começa
  // (o aluno começa a entrevista no agente de IA dele), então não dá para exigir o agente on-line aqui.
  // O microfone não é obrigatório: sem ele, o aluno responde digitando.
  const connected = Boolean(connector?.hasToken);
  // Dica de rodar na máquina do aluno: só no site publicado, até o aluno fechar.
  const [tipDismissed, setTipDismissed] = useState(() => isLocalRunTipDismissed());
  const showLocalRunTip = shouldShowLocalRunTip(connector?.serverName, tipDismissed);
  const agentMissing = connector !== null && !connected;

  // Sobe o Whisper e o Kokoro enquanto o aluno confere câmera e microfone.
  const voice = useVoice();
  // A opção "Gravar a chamada em vídeo" do aluno (guardada no servidor; null enquanto não chega).
  const recordVideo = useRecordVideoSetting();
  const videoLimit = useVideoLimit();
  useEffect(() => {
    void refreshRecordVideoSetting();
  }, []);
  // Elenco escolhido no seletor (a última escolha fica guardada). Lido já no primeiro render: as vozes
  // do navegador seguem o elenco antes do aquecimento (efeito abaixo), que testa a voz de quem entrevista.
  const [cast, setCast] = useState<Cast>(loadCast);
  const chooseCast = (next: Cast) => {
    saveCast(next);
    setCast(next);
  };
  const names = castSpeakerNames(cast);
  const interviewerFirst = names.interviewer.split(' ')[0];
  const interviewerWords = genderWords(cast.interviewer);
  const coachWords = genderWords(cast.coach);
  useEffect(() => {
    setVoiceCast(cast);
  }, [cast]);
  useEffect(() => {
    void warmVoice();
  }, []);

  // The saved level (settings), for the level picker's default and its "(salvo: X)" hint.
  const [savedLevel, setSavedLevel] = useState<CefrLevel | null>(null);
  useEffect(() => {
    window.api.web.settings
      .get()
      .then((s) => setSavedLevel(isCefrLevel(s.englishLevel) ? s.englishLevel : null))
      .catch(() => setSavedLevel(null));
  }, []);
  const jobs = lobby?.jobs ?? [];
  const job = jobs.find((j) => j.id === jobTargetId) ?? null;
  // The published themes plus, with a job that has enough requirements, "Requisitos da vaga".
  const themes = lobby ? lobbyThemes(lobby.themes, job) : [];
  const chosenThemes = orderedThemes(themeIds, themes);
  const minutes = totalMinutes(themeIds, themes, themeMinutes);
  const tooLong = minutes > MAX_SESSION_MINUTES;
  const sessionLevel = level ?? savedLevel;
  // With a real-company job the interviewer speaks for the posting's company (a simulation); otherwise
  // the practice company as before.
  const realJob = job && job.companyMode === 'real' ? job : null;
  const company = realJob ? null : (lobby?.company ?? null);

  // Context line: whether a CV is saved (the job comes from the list).
  const [hasCv, setHasCv] = useState<boolean | null>(null);
  useEffect(() => {
    window.api.web.documents
      .get('cv')
      .then((d) => setHasCv(d !== null))
      .catch(() => setHasCv(null));
  }, []);

  // Só para o lembrete do perfil; a entrevista funciona sem ele.
  const [profile, setProfile] = useState<ProfileGetResult | null>(null);
  useEffect(() => {
    window.api.profile
      .get()
      .then(setProfile)
      .catch(() => setProfile(null));
  }, []);

  return (
    <div className="lobby">
      <header className="topbar">
        <span className="wordmark">
          Interview<span>Lab</span>
        </span>
        <div className="topbar__actions">
          <WebAccount />
          <button className="btn btn--ghost" onClick={() => onNavigate('sessions')}>
            Minhas entrevistas
          </button>
          <button className="btn btn--ghost" name="open-jobs" onClick={() => onNavigate('jobs')}>
            Vagas
          </button>
          {window.api.web.user?.admin === true && (
            <button className="btn btn--ghost" onClick={() => onNavigate('content')}>
              Conteúdo
            </button>
          )}
          <button className={`agent-chip agent-chip--${chip.tone}`} onClick={() => onNavigate('settings')}>
            <span className="agent-chip__dot" />
            {chip.text}
          </button>
          <button className="btn btn--ghost" onClick={() => onNavigate('settings')}>
            <Icon name="settings" />
            Configurações
          </button>
        </div>
      </header>

      <main className="lobby__main">
        <section className="lobby__stage" aria-label="Sua câmera e microfone">
          <div className="stage-frame">
            <SelfView />
            <div className="stage-controls">
              <button
                className={`round-btn${m.micOn ? '' : ' round-btn--off'}`}
                onClick={m.toggleMic}
                aria-pressed={!m.micOn}
                aria-label={m.micOn ? 'Desligar microfone' : 'Ligar microfone'}
              >
                <Icon name={m.micOn ? 'mic' : 'micOff'} />
              </button>
              <button
                className={`round-btn${m.camOn ? '' : ' round-btn--off'}`}
                onClick={m.toggleCam}
                aria-pressed={!m.camOn}
                aria-label={m.camOn ? 'Desligar câmera' : 'Ligar câmera'}
                disabled={!m.hasVideo}
              >
                <Icon name={m.camOn ? 'cam' : 'camOff'} />
              </button>
            </div>
          </div>

          {m.error && <p className="notice notice--error">{m.error}</p>}

          <div className="device-row">
            <DeviceSelect
              icon="mic"
              label="Microfone"
              devices={m.devices.audioinput}
              value={m.micId}
              onChange={m.setMicId}
              emptyText="Nenhum microfone"
            />
            <DeviceSelect
              icon="speaker"
              label="Alto-falante"
              devices={m.devices.audiooutput}
              value={m.speakerId}
              onChange={m.setSpeakerId}
              emptyText="Nenhum alto-falante"
            />
            <DeviceSelect
              icon="cam"
              label="Câmera"
              devices={m.devices.videoinput}
              value={m.camId}
              onChange={m.setCamId}
              emptyText="Nenhuma câmera"
            />
          </div>
        </section>

        <section className="lobby__panel">
          <h1>Pronto para a entrevista?</h1>

          {showLocalRunTip && (
            <p className="notice notice--tip local-run-tip" data-testid="local-run-tip">
              <span>
                Dica: rodando o Interview Lab na sua máquina, a voz e o agente respondem mais rápido.{' '}
                <a href={PUBLIC_REPO_URL} target="_blank" rel="noreferrer">
                  Como rodar
                </a>
              </span>
              <button
                type="button"
                className="local-run-tip__close"
                aria-label="Fechar dica"
                onClick={() => {
                  dismissLocalRunTip();
                  setTipDismissed(true);
                }}
              >
                ×
              </button>
            </p>
          )}

          {loadError && (
            <p className="notice notice--error">Não foi possível ler os temas da entrevista. Detalhe: {loadError}</p>
          )}

          {lobby && (
            <article className="invite" aria-label="Detalhes da entrevista">
              <header className="invite__head">
                <h2>{realJob ? realJob.title : company ? company.role : 'Entrevista de prática'}</h2>
                <p>
                  {realJob
                    ? `Entrevista com ${realJob.company}`
                    : company
                      ? `Entrevista com ${company.name}, ${company.sector.toLowerCase()}`
                      : 'Entrevista em inglês com o Interview Lab'}
                </p>
                {realJob && (
                  <p className="simulation-notice" data-testid="lobby-simulation">
                    <strong>Simulação</strong>: entrevista de prática; a {realJob.company} não participa nem sabe desta conversa.
                  </p>
                )}
              </header>
              <dl className="invite__rows">
                <div>
                  <dt>{interviewerWords.interviewerTitle}</dt>
                  <dd>
                    {names.interviewer}
                    {chosenThemes[0]?.interviewerRole && <small>{chosenThemes[0].interviewerRole}</small>}
                  </dd>
                </div>
                {company && (
                  <>
                    <div>
                      <dt>A empresa</dt>
                      <dd>{company.description}</dd>
                    </div>
                    {company.stack.length > 0 && (
                      <div>
                        <dt>Stack da vaga</dt>
                        <dd className="invite__stack">
                          {company.stack.map((s) => (
                            <span key={s}>{s}</span>
                          ))}
                        </dd>
                      </div>
                    )}
                  </>
                )}
                <div>
                  <dt>Formato</dt>
                  <dd>
                    {chosenThemes.length === 0
                      ? 'Escolha pelo menos um tema abaixo'
                      : `${chosenThemes.map((t) => t.title).join(' + ')}${chosenThemes.length >= 2 ? ' + encerramento' : ''}, cerca de ${minutes} minutos`}
                    {sessionLevel && `, inglês ${sessionLevel}`}
                  </dd>
                </div>
                <div>
                  <dt>Contexto</dt>
                  <dd data-testid="lobby-context">
                    CV {hasCv === null ? '…' : hasCv ? '✓' : '—'} · Vaga{' '}
                    {job ? `✓ (${job.requirements} ${job.requirements === 1 ? 'requisito' : 'requisitos'})` : '—'}
                  </dd>
                </div>
              </dl>
            </article>
          )}

          {lobby && (
            <section className="cast-section lobby-choice" aria-label="Nível e temas">
              <div className="lobby-choice__row">
                <LevelPicker saved={savedLevel} level={level} onChange={onLevelChange} />
                <JobPicker jobs={jobs} value={job?.id ?? null} onChange={onJobChange} onManage={() => onNavigate('jobs')} />
              </div>
              {job && !jobThemeAvailable(job) && (
                <p className="hint">
                  Esta vaga tem menos de {JOB_THEME_MIN_REQUIREMENTS} requisitos: o tema "{JOB_THEME_TITLE}" aparece quando ela tiver pelo menos{' '}
                  {JOB_THEME_MIN_REQUIREMENTS}.
                </p>
              )}
              <ThemePicker
                themes={themes}
                chosen={themeIds}
                max={lobby.maxThemes}
                onChange={onThemesChange}
                themeMinutes={themeMinutes}
                onMinutesChange={onThemeMinutesChange}
              />
            </section>
          )}

          <section className="cast-section" aria-labelledby="cast-title">
            <h2 id="cast-title" className="cast-section__title">
              Quem entrevista você
            </h2>
            <CastPicker cast={cast} onChange={chooseCast} />
          </section>

          <ConnectorSection compact />

          <button
            className="btn btn--primary btn--large"
            disabled={!lobby || chosenThemes.length === 0 || tooLong || !connected}
            onClick={() => {
              // Dentro do clique: o navegador só deixa tocar áudio depois de um gesto do aluno.
              unlockAudio();
              onNavigate('call');
            }}
          >
            Entrar na chamada
          </button>
          {agentMissing && <p className="hint">Para começar, gere o token do conector de IA acima.</p>}
          <VoiceHint voice={voice} interviewer={interviewerFirst} words={interviewerWords} />

          <p className="hint">
            Travou numa pergunta? Fale em português ou peça ajuda. {names.coach}, {coachWords.possessive} coach, entra na conversa,
            explica em português como responder e depois a entrevista continua.
          </p>

          <p className="hint">
            {/* null: a opção ainda não chegou do servidor (ou não deu para ler): não afirma nem que grava nem que não. */}
            {recordVideo === true
              ? `A chamada é gravada em vídeo (com áudio, legendas e transcrição)${videoLimit !== null ? `, por até ${minutesLabel(videoLimit)}` : ''}, e fica guardada no servidor do Interview Lab, visível só para você, em Minhas entrevistas. Para não gravar, desligue em `
              : recordVideo === false
                ? 'A transcrição da chamada fica guardada no servidor do Interview Lab, visível só para você, em Minhas entrevistas. A chamada não é gravada em vídeo; para gravar, ligue em '
                : 'A transcrição da chamada fica guardada no servidor do Interview Lab, visível só para você, em Minhas entrevistas. Se ela também é gravada em vídeo, você escolhe em '}
            <button className="link-btn" onClick={() => onNavigate('settings', 'session')}>
              Configurações
            </button>
            .
          </p>

          {profile && (!profile.exists || profile.error) && (
            <p className="hint profile-hint">
              <Icon name="user" size={18} />
              <span>
                {profile.error ? 'Não deu para ler o seu perfil. ' : ''}
                <button className="link-btn" onClick={() => onNavigate('settings', 'profile')}>
                  {profile.error ? 'Revise o seu perfil' : 'Preencha o seu perfil'}
                </button>{' '}
                para {interviewerWords.article} {interviewerFirst} fazer perguntas sobre a sua
                história.
              </span>
            </p>
          )}
        </section>
      </main>
    </div>
  );
}
