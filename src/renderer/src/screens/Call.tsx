import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { LobbyOptions } from '../../../shared/types';
import type { LobbyJob } from '../../../shared/jobTargets';
import { effectiveThemeMinutes, lobbyThemes, themeMinutesRequest } from '../lobbyChoice';
import type { CefrLevel } from '../../../shared/levelProfiles';
import type { Screen } from '../App';
import type { SettingsSection } from './Settings';
import { useMedia } from '../media';
import {
  endInterview,
  endReasonText,
  ensureInterview,
  restartInterview,
  sendToInterview,
  useInterview,
  type InterviewView,
} from '../interview';
import { setRecordingStage, useRecorder, useRecordVideoSetting } from '../recorder';
import {
  disengageVoice,
  engageVoice,
  holdListening,
  releaseListening,
  setVoiceCast,
  setVoiceOutputDevice,
  stopVoice,
  useVoice,
  voiceOutput,
  type VoicePhase,
} from '../voice';
import { Icon } from '../components/Icon';
import { SelfView } from '../components/SelfView';
import { Conversation } from '../components/Conversation';
import { AvatarView } from '../avatar/AvatarView';
import { castSpeakerNames, firstName as firstNameOf, speakerOf } from '../../../shared/avatars';
import { capitalize, genderWords, loadCast } from '../castChoice';
import type { AvatarStatus } from '../avatar/AvatarRig';
import { useConnector } from '../connector';
import { useCoachPresence } from '../useCoachPresence';
import { coachOnStage, coachStatusText } from '../coachPresence';
import { useCoachStill } from '../useCoachStill';
import { AVATAR_PORTRAITS } from '../avatar-portraits';

interface Props {
  /** Lobby options (company, themes); null until they load. */
  lobby: LobbyOptions | null;
  /** The themes picked in the Lobby (remembered, so a reload asks for the same session). */
  themeIds: string[];
  /** Level of this session only; null = the saved level. */
  level: CefrLevel | null;
  /** The job target picked in the Lobby (null = none). */
  job: LobbyJob | null;
  /** Minutes the student changed per theme in the Lobby. */
  themeMinutes: Record<string, number>;
  onNavigate(screen: Screen, section?: SettingsSection): void;
}

/** Cronômetro da chamada; para quando a chamada termina e zera numa sessão nova ("Tentar de novo"). */
function useElapsed(running: boolean, sessionKey: string | null): string {
  const [start, setStart] = useState(() => Date.now());
  const [now, setNow] = useState(start);
  const [key, setKey] = useState(sessionKey);
  if (key !== sessionKey) {
    setKey(sessionKey);
    if (key !== null) {
      const t = Date.now();
      setStart(t);
      setNow(t);
    }
  }
  useEffect(() => {
    if (!running) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [running]);
  const s = Math.floor((now - start) / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

/** Só em desenvolvimento (IL_NO_INTERVIEW=1): a chamada abre sem começar a entrevista. */
const noInterview = import.meta.env.DEV && new URLSearchParams(window.location.search).has('nointerview');

function initials(name: string): string {
  return name
    .split(' ')
    .map((p) => p[0])
    .slice(0, 2)
    .join('');
}

/** O lip sync do coach escuta só o sub-barramento dele (estável: lido na montagem do rig). */
const coachAudio = () => voiceOutput('coach').node;

/** Fase da voz vista por um participante: a fala do outro não conta como fala dele. */
function phaseFor(phase: VoicePhase, speaking: boolean): VoicePhase {
  return phase === 'speaking' && !speaking ? 'waiting' : phase;
}

/** Aviso no lugar do avatar 3D quando ele não pode aparecer (o quadro mostra as iniciais). */
function avatarFallbackNote(status: AvatarStatus): string | null {
  if (status.kind !== 'fallback') return null;
  switch (status.reason) {
    case 'no-model':
      return 'Avatar 3D indisponível: falta o modelo em models/avatar.';
    case 'parse-error':
      return 'Avatar 3D indisponível: o arquivo do modelo não abriu.';
    default:
      return 'Avatar 3D indisponível neste computador.';
  }
}

/** Without the number the titles may carry ("2. Motivation"): the count already shows it. */
const blockTitle = (t: string) => t.replace(/^\d+\.\s*/, '');

function BlockProgress({ iv }: { iv: InterviewView }) {
  const index = iv.blocks.findIndex((b) => b.id === iv.blockId);
  if (index < 0) return null;
  const block = iv.blocks[index];
  const title = blockTitle(block.title);
  // With 2+ themes: which part of the call (theme or closing) and the block inside that part.
  const realThemes = iv.themes.filter((t) => t.themeId !== null);
  const part = realThemes.length >= 2 && block.theme ? iv.themes.find((t) => t.key === block.theme) : undefined;
  let text: ReactNode = (
    <>
      Bloco {index + 1} de {iv.blocks.length}: <span lang="en">{title}</span>
    </>
  );
  if (part) {
    const inPart = iv.blocks.filter((b) => b.theme === part.key);
    const pos = inPart.findIndex((b) => b.id === block.id);
    const blockText = (
      <>
        Bloco {pos + 1} de {inPart.length}: <span lang="en">{title}</span>
      </>
    );
    text =
      part.themeId === null ? (
        <>Encerramento · {blockText}</>
      ) : (
        <>
          Tema {realThemes.findIndex((t) => t.key === part.key) + 1} de {realThemes.length}: <span lang="en">{part.title}</span> ·{' '}
          {blockText}
        </>
      );
  }
  return (
    <span className="block-progress">
      <span className="block-progress__bars" aria-hidden="true">
        {iv.blocks.map((b, i) => (
          <i key={b.id} className={i <= index ? 'is-done' : ''} />
        ))}
      </span>
      <span>{text}</span>
    </span>
  );
}

function endDetail(iv: InterviewView): string {
  switch (iv.endReason) {
    case 'completed':
      return 'Ela passou por todos os blocos do roteiro e se despediu.';
    case 'turn_limit':
      return `O app encerra a chamada depois de ${iv.maxStudentTurns} respostas suas.`;
    case 'aborted':
      return 'Outra chamada começou no lugar desta ou o servidor reiniciou.';
    case 'user_ended':
      return 'A conversa até aqui foi salva.';
    default:
      return '';
  }
}

export function Call({ lobby, themeIds, level, job, themeMinutes, onNavigate }: Props) {
  const m = useMedia();
  const iv = useInterview();
  const voice = useVoice();
  const rec = useRecorder();
  const recordVideo = useRecordVideoSetting();
  const connector = useConnector();
  const [captions, setCaptions] = useState(true);
  // Legendas: o padrão vem do nível da sessão (`captionsDefault`) até o aluno usar o botão nesta chamada.
  const captionsChosen = useRef(false);
  const levelCaptions = iv.level?.captionsDefault;
  useEffect(() => {
    if (levelCaptions !== undefined && !captionsChosen.current) setCaptions(levelCaptions);
  }, [levelCaptions]);
  const [leaving, setLeaving] = useState(false);
  const [avatar, setAvatar] = useState<AvatarStatus>({ kind: 'loading' });
  const [coachAvatar, setCoachAvatar] = useState<AvatarStatus>({ kind: 'loading' });
  // O rig do coach nasce (pausado) no começo da chamada, depois que o de quem entrevista ficou pronto:
  // a montagem trava a tela por 0,1–0,3 s (etapa 0) e não deve cair na primeira ajuda.
  const [coachMounted, setCoachMounted] = useState(false);
  const endRef = useRef<HTMLHeadingElement>(null);
  // Elenco: o escolhido no lobby (lido ao montar). Com uma sessão viva, o dela (o pedido até o servidor
  // confirmar); uma encerrada antes desta tela (outra chamada na mesma página) não conta, senão o avatar
  // e os nomes antigos apareceriam até a sessão nova começar.
  const [chosenCast] = useState(loadCast);
  const cast = ['starting', 'interviewer_turn', 'student_turn'].includes(iv.state) ? iv.cast : chosenCast;
  const names = castSpeakerNames(cast);
  const interviewer = names.interviewer;
  const firstName = interviewer.split(' ')[0];
  const coachName = firstNameOf(names.coach);
  const article = genderWords(cast.interviewer).article;

  // The call waits for the Lobby options (the themes are checked against them) and a non-empty choice.
  const ready = lobby !== null;
  const jobTargetId = job?.id ?? null;
  const offered = lobby ? lobbyThemes(lobby.themes, job) : [];
  const minutes = themeMinutesRequest(themeIds, offered, themeMinutes);
  const expectedMinutes = effectiveThemeMinutes(themeIds, offered, themeMinutes);
  const minutesKey = JSON.stringify(expectedMinutes);
  const request =
    ready && themeIds.length > 0 ? { themeIds, level, cast: chosenCast, jobTargetId, themeMinutes: minutes, expectedMinutes } : null;
  // A real-company job: the interviewer speaks for the posting's company, with a "simulação" notice.
  const realJob = job && job.companyMode === 'real' ? job : null;
  const company = realJob ? null : (lobby?.company ?? null);
  // "Conectado" = o aluno já gerou o token do conector (o agente entra depois que a chamada começa).
  const agentsKnown = connector !== null;
  const connected = Boolean(connector?.hasToken);
  const blocked = agentsKnown && !connected && iv.sessionId === null;

  // Entrar na tela começa (ou retoma) a sessão. Idempotente: o StrictMode chama duas vezes.
  // Não há "end" na limpeza de propósito: só o botão Sair desliga.
  useEffect(() => {
    if (noInterview) return;
    if (request && agentsKnown && connected) void ensureInterview(request);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the request is compared by value
  }, [ready, themeIds.join(','), level, jobTargetId, minutesKey, agentsKnown, connected]);

  // Voz: a tela da chamada liga a fala e a escuta e as libera ao sair (seguro no StrictMode).
  useEffect(() => setVoiceCast(cast), [cast]);
  useEffect(() => {
    engageVoice();
    return disengageVoice;
  }, []);
  useEffect(() => setVoiceOutputDevice(m.speakerId), [m.speakerId]);

  const finished = iv.state === 'ended' || iv.state === 'error';
  const elapsed = useElapsed(!finished, iv.sessionId);
  const yourTurn = iv.state === 'student_turn';
  // O coach é um participante: entra num quadro próprio enquanto o agente está no modo coach.
  const { presence, requestHelp, cancelHelp } = useCoachPresence(iv, voice);
  const coach = coachOnStage(presence);
  // A gravação (recorder.ts) mostra quem entrevista e, enquanto ele está na chamada, a caixa do coach.
  useEffect(
    () => setRecordingStage({ interviewer, coach: { name: coachName, avatar: cast.coach, present: coach } }),
    [interviewer, coachName, cast.coach, coach],
  );
  const coachShown = presence !== 'absent';
  const coachSpeaking = voice.speaker === 'coach';
  const interviewerSpeaking = voice.phase === 'speaking' && voice.speaker !== 'coach';
  const lastSarah = [...iv.transcript].reverse().find((t) => t.role === 'interviewer');
  const lastWho = lastSarah ? speakerOf(lastSarah, names) : null;
  const showCaption = captions && Boolean(lastSarah || iv.thinking);
  // Weak machine (coachStillPolicy.ts): the coach shows its portrait PNG and its rig is freed.
  const coachStill = useCoachStill({ interviewer: avatar, coach: coachAvatar, coachOnStage: coach, finished }).still;
  const coachLive = !coachStill && coachAvatar.kind === 'ready';
  const coachStatus = coachStatusText(presence);
  // Avatar 3D pronto: o canvas ocupa o quadro. Carregando ou sem avatar: as iniciais de sempre.
  const avatarLive = avatar.kind === 'ready';
  const avatarNote = avatarFallbackNote(avatar);
  // A chamada começou, mas o agente do aluno ainda não entrou (ele precisa rodar o comando).
  const awaitingAgent = iv.state === 'starting' && Boolean(connector?.awaitingAgent);
  const slash = connector?.slashCommand ?? '/mcp__interview-lab__entrevista';

  useEffect(() => {
    if (finished) endRef.current?.focus();
  }, [finished]);
  useEffect(() => {
    if (avatar.kind !== 'loading') setCoachMounted(true);
  }, [avatar.kind]);

  const leave = async (to: Screen) => {
    setLeaving(true);
    stopVoice();
    await endInterview();
    onNavigate(to);
  };

  const askHelp = () => {
    // O próximo passo é responder: o cursor volta para o campo de resposta.
    document.getElementById('answer')?.focus();
    holdListening();
    // Entrada otimista: o coach aparece "Entrando…" enquanto o agente pensa.
    requestHelp();
    void sendToInterview(iv.mode === 'coach' ? 'Ainda não entendi. Me ajuda mais?' : 'Me ajuda, por favor.').catch(() => {
      // O botão só fica ativo na vez do aluno; uma recusa aqui não precisa de aviso.
      cancelHelp();
      releaseListening();
    });
  };

  let footer: ReactNode = undefined;
  if (blocked) {
    footer = (
      <div className="call-end">
        <h2 ref={endRef} tabIndex={-1}>
          O conector de IA não está configurado
        </h2>
        <p>Gere o token do conector e ligue o seu agente de IA para {article} {firstName} poder conduzir a entrevista.</p>
        <div className="call-end__actions">
          <button className="btn btn--primary" onClick={() => onNavigate('settings', 'connector')}>
            Abrir configurações
          </button>
        </div>
      </div>
    );
  } else if (finished) {
    const isError = iv.state === 'error';
    footer = (
      <div className={`call-end${isError ? ' call-end--error' : ''}`}>
        <h2 ref={endRef} tabIndex={-1}>
          {iv.endReason ? endReasonText[iv.endReason] : 'A chamada caiu por um erro'}
        </h2>
        {isError ? <p>{iv.error ?? 'Não foi possível falar com o seu agente de IA.'}</p> : <p>{endDetail(iv)}</p>}
        <div className="call-end__actions">
          {isError && request && (
            <button className="btn btn--primary" onClick={() => void restartInterview(request)}>
              <Icon name="refresh" size={18} />
              Tentar de novo
            </button>
          )}
          {!isError && (
            <button className="btn btn--primary" onClick={() => onNavigate('report')}>
              Ver relatório
            </button>
          )}
          <button className="btn btn--night" onClick={() => onNavigate('lobby')}>
            Voltar para o início
          </button>
        </div>
      </div>
    );
  } else if (awaitingAgent) {
    footer = (
      <div className="call-end agent-wait" role="status">
        <h2>Aguardando seu agente de IA…</h2>
        <p>
          No seu agente de IA (de preferência numa conversa nova), use o prompt <code>entrevista</code> do conector; no Claude Code,
          é o comando abaixo. {capitalize(article)} {firstName} entra na chamada assim que ele conectar.
        </p>
        <code>{slash}</code>
      </div>
    );
  }

  const chip = finished
    ? { cls: ' mode-chip--off', text: 'Chamada encerrada' }
    : coach
      ? { cls: '', text: 'Coach em português' }
      : { cls: '', text: 'Entrevista em inglês' };

  return (
    <div className={`call call--${coach ? 'coach' : 'interview'}`}>
      <header className="call__top">
        <div className="call__meta">
          <span className="call__time">{elapsed}</span>
          {/* Só com o MediaRecorder gravando de fato; se ele falhar, o aviso muda. Com a opção de gravar em vídeo desligada, nenhum dos dois. */}
          {rec.phase === 'recording' && (
            <span className="rec-badge" role="status">
              <i aria-hidden="true" />
              Gravando
            </span>
          )}
          {/* O vídeo parou no limite por chamada; a chamada, as legendas e a transcrição seguem. Nunca junto com "Sem gravação". */}
          {rec.videoLimitMinutes !== null && (
            <span
              className="rec-badge rec-badge--off"
              role="status"
              title="A chamada, as legendas e a transcrição continuam normalmente."
            >
              Vídeo parou aos {rec.videoLimitMinutes} min
            </span>
          )}
          {recordVideo === true && rec.phase === 'error' && rec.videoLimitMinutes === null && (
            <span className="rec-badge rec-badge--off" role="status" title={rec.error ?? undefined}>
              Sem gravação
            </span>
          )}
          <span>{realJob ? `${realJob.company}, ${realJob.title}` : company ? `${company.name}, ${company.role}` : 'Entrevista'}</span>
          {realJob && (
            <span className="call-simulation" role="note" data-testid="call-simulation">
              Simulação — entrevista de prática; a empresa real não participa
            </span>
          )}
          <BlockProgress iv={iv} />
        </div>
        <span className={`mode-chip${chip.cls}`} role="status" aria-live="polite">
          {chip.text}
        </span>
      </header>

      <main className="call__stage">
        <div className={`call__main${coach ? ' call__main--coach' : ''}`}>
          <div
            className={`interviewer-tile${avatarLive ? ' interviewer-tile--avatar' : ''}${iv.thinking && !coach ? ' interviewer-tile--thinking' : ''}${interviewerSpeaking ? ' interviewer-tile--speaking' : ''}`}
          >
            {/* Espera as opções do Lobby; o personagem 3D é o de quem entrevista no elenco. */}
            {ready && (
              <AvatarView
                avatarId={cast.interviewer}
                role="interviewer"
                preloadAfterReady={[cast.coach]}
                // Com o coach na chamada, quem entrevista fica quieta, ouvindo (sem a pose do coach).
                thinking={iv.thinking && !coach}
                phase={phaseFor(voice.phase, !coachSpeaking)}
                coach={false}
                finished={finished}
                studentTurn={yourTurn || coach}
                onStatus={setAvatar}
              />
            )}
            {!avatarLive && (
              <div className="interviewer-tile__avatar" aria-hidden="true">
                {initials(interviewer)}
              </div>
            )}
            <p className="interviewer-tile__name">{interviewer}</p>
            {/* Sem legenda por cima: uma fala longa cobria este aviso. */}
            {!showCaption && avatarNote && <p className="interviewer-tile__note">{avatarNote}</p>}

            {showCaption && (
              // Legenda da fala atual; o leitor de tela recebe a fala pelo painel da conversa.
              <p className={`captions${lastSarah ? '' : ' captions--muted'}`} aria-hidden="true">
                {lastSarah && lastWho ? (
                  <>
                    <span className={`captions__who${lastWho.speaker === 'coach' ? ' captions__who--coach' : ''}`}>{lastWho.name}</span>
                    <span className="captions__text">{lastSarah.text}</span>
                  </>
                ) : awaitingAgent ? (
                  'Aguardando seu agente de IA…'
                ) : (
                  `${firstName} está entrando na chamada…`
                )}
              </p>
            )}
          </div>

          {/* O coach: quadro menor abaixo de quem entrevista. O rig nasce pausado no começo da chamada,
              no tamanho final (a linha da grade é que abre), e só anima enquanto ele está na chamada. */}
          {ready && (
            <div className={`coach-slot coach-slot--${presence}`} aria-hidden={!coachShown}>
              <div
                className={`coach-tile${coachLive ? ' coach-tile--avatar' : ''}${coachStill ? ' coach-tile--still' : ''}${presence === 'speaking' ? ' coach-tile--speaking' : ''}${presence === 'thinking' || presence === 'joining' ? ' coach-tile--thinking' : ''}`}
              >
                {coachStill && <img className="coach-tile__portrait" src={AVATAR_PORTRAITS[cast.coach]} alt="" />}
                {coachMounted && !coachStill && (
                  <AvatarView
                    avatarId={cast.coach}
                    role="coach"
                    audio={coachAudio}
                    paused={!coach}
                    className="coach-tile__scene"
                    canvasClassName="coach-tile__canvas"
                    thinking={presence === 'thinking' || presence === 'joining'}
                    phase={phaseFor(voice.phase, coachSpeaking)}
                    coach
                    finished={finished}
                    studentTurn={yourTurn}
                    onStatus={setCoachAvatar}
                  />
                )}
                {!coachLive && !coachStill && (
                  <div className="coach-tile__avatar" aria-hidden="true">
                    {initials(names.coach)}
                  </div>
                )}
                <p className="coach-tile__name">
                  <span>{coachName} · Coach</span>
                  {coachStatus && <span className="coach-tile__status">{coachStatus}</span>}
                </p>
              </div>
            </div>
          )}

          <div className="call__self">
            <SelfView compact />
          </div>
        </div>

        <Conversation footer={footer} coachPresent={coach} />
      </main>

      <footer className="call__controls">
        <button
          className={`round-btn round-btn--dark${m.micOn ? '' : ' round-btn--off'}`}
          onClick={m.toggleMic}
          aria-pressed={!m.micOn}
          aria-label={m.micOn ? 'Desligar microfone' : 'Ligar microfone'}
        >
          <Icon name={m.micOn ? 'mic' : 'micOff'} />
        </button>
        <button
          className={`round-btn round-btn--dark${m.camOn ? '' : ' round-btn--off'}`}
          onClick={m.toggleCam}
          aria-pressed={!m.camOn}
          aria-label={m.camOn ? 'Desligar câmera' : 'Ligar câmera'}
          disabled={!m.hasVideo}
        >
          <Icon name={m.camOn ? 'cam' : 'camOff'} />
        </button>
        <button
          className={`round-btn round-btn--dark${captions ? ' round-btn--on' : ''}`}
          onClick={() => {
            captionsChosen.current = true;
            setCaptions((v) => !v);
          }}
          aria-pressed={captions}
          aria-label={captions ? 'Esconder legendas' : 'Mostrar legendas'}
        >
          <Icon name="captions" />
        </button>
        <button
          className={`help-btn${coach && !finished ? ' help-btn--active' : ''}`}
          onClick={askHelp}
          disabled={!yourTurn}
        >
          <Icon name="help" />
          {coach ? 'Pedir mais ajuda' : 'Pedir ajuda'}
        </button>
        <button
          className="leave-btn"
          onClick={() => void leave('report')}
          disabled={leaving}
          aria-label="Sair da chamada"
        >
          <Icon name="leave" size={22} />
          Sair
        </button>
      </footer>
    </div>
  );
}
