import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { InterviewTurn } from '../../../shared/types';
import { castSpeakerNames, speakerOf, type SpeakerNames } from '../../../shared/avatars';
import { coachMarks, type CoachMark } from '../coachPresence';
import { sendToInterview, useInterview } from '../interview';
import { holdListening, releaseListening, replayLast, useVoice, type VoicePhase, type VoiceView } from '../voice';
import { useMedia } from '../media';
import { MicMeter } from './MicMeter';
import { Icon } from './Icon';

// Conversa com a entrevistadora: histórico + estado da voz + campo de resposta.
// A fala transcrita (voice.tsx) e o texto digitado entram pelo mesmo sendToInterview;
// digitar continua valendo como alternativa à voz.

const MAX_CHARS = 2000; // o servidor corta a fala do aluno neste tamanho

interface Props {
  /** Substitui o campo de resposta (ex.: o aviso de fim da chamada). */
  footer?: ReactNode;
  /** O coach está na chamada (ou entrando): é ele quem aparece pensando. */
  coachPresent?: boolean;
}

function prefersReducedMotion() {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function Turn({ turn, names }: { turn: InterviewTurn; names: SpeakerNames }) {
  const who = speakerOf(turn, names);
  if (who.speaker === 'student') {
    return (
      <li className="turn turn--student">
        <span className="turn__who">{who.name}</span>
        <p className="turn__text">{turn.text}</p>
      </li>
    );
  }
  const coach = who.speaker === 'coach';
  return (
    <li className={`turn turn--sarah${coach ? ' turn--coach' : ''}`}>
      <span className="turn__who">
        {who.name}
        {coach && <span className="coach-tag">Coach</span>}
      </span>
      <p className="turn__text" lang={coach ? 'pt-BR' : 'en'}>
        {turn.text}
      </p>
    </li>
  );
}

/** Linha de sistema: "Miguel (coach) entrou na chamada" / "… saiu da chamada". */
function CoachMarkLine({ mark, names }: { mark: CoachMark; names: SpeakerNames }) {
  const { label } = speakerOf({ role: 'interviewer', mode: 'coach' }, names);
  return (
    <li className={`turn turn--system turn--system-${mark.kind}`}>
      <p className="turn__text">
        {label} {mark.kind === 'joined' ? 'entrou na chamada' : 'saiu da chamada'}
      </p>
    </li>
  );
}

function phaseText(phase: VoicePhase, interviewer: string): string {
  switch (phase) {
    case 'speaking':
      return `${interviewer} está falando…`;
    case 'listening':
      return 'Ouvindo… pode falar';
    case 'hearing':
      return 'Você está falando…';
    case 'transcribing':
      return 'Transcrevendo…';
    case 'muted':
      return 'Microfone desligado. Ligue para responder falando ou escreva abaixo.';
    case 'unavailable':
      return 'Responda digitando.';
    default:
      return 'Aguarde a sua vez';
  }
}

/** Linha com o estado da voz: medidor do microfone, o que está acontecendo e "Repetir". */
function VoiceBar({ voice, interviewer, yourTurn }: { voice: VoiceView; interviewer: string; yourTurn: boolean }) {
  const m = useMedia();
  const live = voice.phase === 'listening' || voice.phase === 'hearing';
  const note = voice.phase === 'unavailable' ? voice.inputError : (voice.heardNote ?? voice.speechNote);
  // Leitor de tela: só o essencial, para a fala dele não ser captada pelo microfone a cada mudança.
  const announce =
    voice.phase === 'listening' ? 'Sua vez. Pode falar.' : voice.phase === 'unavailable' ? (voice.inputError ?? '') : '';
  return (
    <div className={`voice-bar voice-bar--${voice.phase}`}>
      <span className="voice-bar__state">
        <span className={`voice-bar__mic${live ? ' is-live' : ''}`} aria-hidden="true">
          <MicMeter stream={m.stream} active={m.micOn} />
        </span>
        <span>{phaseText(voice.phase, interviewer)}</span>
      </span>
      {voice.canReplay && (
        <button
          type="button"
          className="voice-bar__replay"
          onClick={replayLast}
          disabled={voice.phase === 'speaking' || !yourTurn}
        >
          <Icon name="refresh" size={16} />
          Repetir
        </button>
      )}
      {note && <p className="voice-bar__note">{note}</p>}
      <span className="sr-only" aria-live="polite">
        {announce}
      </span>
    </div>
  );
}

export function Conversation({ footer, coachPresent = false }: Props) {
  const iv = useInterview();
  const names = castSpeakerNames(iv.cast);
  const interviewer = names.interviewer.split(' ')[0];
  const voice = useVoice();
  const voiceInput = voice.phase !== 'unavailable' && voice.phase !== 'off';
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const listRef = useRef<HTMLOListElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const yourTurn = iv.state === 'student_turn';
  const canSend = yourTurn && !sending && draft.trim().length > 0;
  const lastSarah = [...iv.transcript].reverse().find((t) => t.role === 'interviewer');
  const marks = coachMarks(iv.transcript, iv.state === 'ended' || iv.state === 'error');
  const markAt = (i: number) => marks.filter((m) => m.before === i).map((m) => <CoachMarkLine key={`mark-${i}-${m.kind}`} mark={m} names={names} />);
  // Quem aparece pensando: o coach, se ele está na chamada (ou entrando pelo botão de ajuda).
  const thinker = coachPresent ? speakerOf({ role: 'interviewer', mode: 'coach' }, names).name : interviewer;

  // Mantém a última fala à vista.
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  }, [iv.transcript.length, iv.thinking, marks.length]);

  // Chegou a vez do aluno: o cursor vai para o campo, sem roubar o foco de outro controle.
  useEffect(() => {
    if (yourTurn && (document.activeElement === document.body || document.activeElement === null)) {
      inputRef.current?.focus();
    }
  }, [yourTurn]);

  const submit = async () => {
    const text = draft.trim();
    if (!canSend) return;
    setSending(true);
    setSendError(null);
    setDraft('');
    // Mandou por texto: a escuta para até a próxima vez do aluno.
    holdListening();
    try {
      await sendToInterview(text);
    } catch (e) {
      releaseListening();
      setDraft(text);
      setSendError((e as Error).message);
    } finally {
      setSending(false);
      inputRef.current?.focus();
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void submit();
    }
  };

  return (
    <section className="convo" aria-label="Conversa da entrevista">
      <header className="convo__head">
        <h2>Conversa</h2>
      </header>

      <ol className="convo__list" ref={listRef}>
        {iv.transcript.map((t, i) => [...markAt(i), <Turn key={`${t.at}-${i}`} turn={t} names={names} />])}
        {markAt(iv.transcript.length)}
        {iv.thinking && (
          <li className={`turn turn--sarah turn--thinking${coachPresent ? ' turn--coach' : ''}`}>
            <span className="turn__who">{thinker}</span>
            <p className="turn__text">
              <span className="dots" aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
              {iv.transcript.length === 0 ? `${interviewer} está entrando na chamada…` : `${thinker} está pensando…`}
            </p>
          </li>
        )}
      </ol>

      {/* Leitor de tela: anuncia só as falas novas da entrevistadora. */}
      <div className="sr-only" aria-live="polite">
        {lastSarah && `${speakerOf(lastSarah, names).label}: ${lastSarah.text}`}
      </div>

      {footer ?? (
        <form
          className="composer"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          {/* Quem fala agora: o coach no modo coach, senão quem entrevista. */}
          <VoiceBar voice={voice} interviewer={lastSarah ? speakerOf(lastSarah, names).name : interviewer} yourTurn={yourTurn} />
          <label htmlFor="answer" className="sr-only">
            Sua resposta
          </label>
          <textarea
            id="answer"
            ref={inputRef}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onKeyDown}
            // readOnly em vez de disabled: o campo continua com o foco enquanto a entrevistadora pensa.
            readOnly={!yourTurn}
            aria-disabled={!yourTurn}
            aria-describedby="answer-hint"
            maxLength={MAX_CHARS}
            rows={3}
            placeholder={
              yourTurn
                ? voiceInput
                  ? 'Fale a sua resposta ou escreva aqui'
                  : 'Escreva sua resposta em inglês'
                : `Aguarde ${interviewer} terminar de falar`
            }
          />
          {sendError && (
            <p className="composer__error" role="alert">
              {sendError}
            </p>
          )}
          <div className="composer__row">
            <p className="composer__hint" id="answer-hint">
              {iv.mode === 'coach'
                ? 'Responda em inglês para voltar à entrevista. Pode pedir mais ajuda quando quiser.'
                : voiceInput
                  ? 'Travou? Fale em português ou peça “help” ou “me ajuda” a qualquer momento.'
                  : 'Travou? Escreva em português ou peça “help” ou “me ajuda” a qualquer momento.'}
              <span> Enter envia, Shift+Enter quebra a linha.</span>
            </p>
            <button type="submit" className="btn btn--primary" disabled={!canSend}>
              Enviar
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
