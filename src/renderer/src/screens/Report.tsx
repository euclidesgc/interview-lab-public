import { useEffect, useRef, useState } from 'react';
import type { InterviewTurn, RecordingInfo, SessionReport, TranscriptEntry } from '../../../shared/types';
import { castSpeakerNames, LEGACY_SPEAKER_NAMES, speakerOf, type SpeakerNames } from '../../../shared/avatars';
import type { Screen } from '../App';
import { Icon } from '../components/Icon';
import { endReasonText, useInterview } from '../interview';
import { clock, formatWhen } from '../format';

/** Última gravação do aluno; undefined enquanto carrega. Acompanha a finalização. */
function useRecordingInfo(): RecordingInfo | null | undefined {
  const [info, setInfo] = useState<RecordingInfo | null | undefined>(undefined);
  useEffect(() => {
    let alive = true;
    let pushed = false; // um evento novo vale mais que a resposta do info() que chegar depois
    const off = window.api.recording.onState((i) => {
      pushed = true;
      setInfo(i);
    });
    window.api.recording
      .info()
      .then((i) => {
        if (alive && !pushed) setInfo(i);
      })
      .catch(() => alive && !pushed && setInfo(null));
    return () => {
      alive = false;
      off();
    };
  }, []);
  return info;
}

/** Relatório de uma entrevista passada ("Minhas entrevistas"); undefined enquanto carrega. */
function usePastReport(sessionId: string | null): { report?: SessionReport; error?: string } {
  const [state, setState] = useState<{ report?: SessionReport; error?: string }>({});
  useEffect(() => {
    if (!sessionId) return;
    let alive = true;
    setState({});
    window.api.web.sessions
      .get(sessionId)
      .then((report) => alive && setState({ report }))
      .catch((e: Error) => alive && setState({ error: e.message }));
    return () => {
      alive = false;
    };
  }, [sessionId]);
  return state;
}

const turnsToEntries = (turns: InterviewTurn[], names: SpeakerNames): TranscriptEntry[] =>
  turns.map((t) => {
    const who = speakerOf(t, names);
    return { atMs: null, speaker: who.speaker, name: who.label, text: t.text };
  });

/** Lê as cues do legendas.vtt (escrito pelo servidor). */
function parseVtt(text: string): { start: number; end: number; text: string }[] {
  const toSec = (t: string) => t.split(':').reduce((acc, p) => acc * 60 + Number(p), 0);
  const out: { start: number; end: number; text: string }[] = [];
  for (const block of text.split(/\n{2,}/)) {
    const lines = block.split('\n');
    const i = lines.findIndex((l) => l.includes('-->'));
    if (i < 0) continue;
    const [a, b] = lines[i].split('-->').map((s) => s.trim().split(/\s+/)[0]);
    const body = lines.slice(i + 1).join('\n').trim();
    const start = toSec(a);
    const end = toSec(b);
    if (body && Number.isFinite(start) && end > start) out.push({ start, end, text: body });
  }
  return out;
}

function Player({ info, videoRef }: { info: RecordingInfo; videoRef: React.RefObject<HTMLVideoElement | null> }) {
  const trackRef = useRef<TextTrack | null>(null);

  // Legendas como texto (RecordingInfo.vtt) + VTTCue: dispensa um <track src> com outra URL assinada. Uma trilha só por vídeo (o StrictMode roda o efeito duas vezes).
  useEffect(() => {
    const v = videoRef.current;
    if (!v || !info.vtt) return;
    const track = trackRef.current ?? v.addTextTrack('subtitles', 'Legendas', 'pt-BR');
    trackRef.current = track;
    for (const c of [...(track.cues ?? [])]) track.removeCue(c);
    for (const c of parseVtt(info.vtt)) track.addCue(new VTTCue(c.start, c.end, c.text));
    track.mode = 'showing';
  }, [info.vtt, videoRef]);

  return (
    <video
      ref={videoRef}
      className="report__video"
      src={info.videoUrl ?? undefined}
      controls
      preload="metadata"
      aria-label="Gravação da chamada"
    />
  );
}

function Transcript({ entries, onSeek }: { entries: TranscriptEntry[]; onSeek?(ms: number): void }) {
  if (!entries.length) return <p className="hint">A conversa não teve falas.</p>;
  return (
    <ol className="transcript">
      {entries.map((e, i) => (
        <li key={i} className={`transcript__item transcript__item--${e.speaker}`}>
          {onSeek ? (
            <button className="transcript__time" onClick={() => onSeek(e.atMs ?? 0)} aria-label={`Ir para ${clock(e.atMs)}`}>
              {clock(e.atMs)}
            </button>
          ) : (
            <span className="transcript__time">{e.atMs === null ? '' : clock(e.atMs)}</span>
          )}
          <span className="transcript__who">{e.name}</span>
          <p lang={e.speaker === 'coach' ? 'pt-BR' : e.speaker === 'interviewer' ? 'en' : undefined}>{e.text}</p>
        </li>
      ))}
    </ol>
  );
}

interface ReportProps {
  onNavigate(screen: Screen): void;
  /** Web: abre uma entrevista passada (de "Minhas entrevistas") em vez da chamada que acabou. */
  pastSessionId?: string | null;
}

export function Report({ onNavigate, pastSessionId = null }: ReportProps) {
  const iv = useInterview();
  const liveInfo = useRecordingInfo();
  const past = usePastReport(pastSessionId);
  const isPast = Boolean(pastSessionId);
  // Passada: undefined carregando, null sem gravação. Atual: a última gravação do usuário.
  const info: RecordingInfo | null | undefined = isPast ? (past.report ? past.report.recording : past.error ? null : undefined) : liveInfo;
  const fallbackTurns = isPast ? (past.report?.transcript ?? []) : iv.transcript;
  // Passada: os nomes gravados nela (as antigas, "entrevistadora"). Atual: o elenco da sessão.
  const speakerNames = isPast ? (past.report?.speakers ?? LEGACY_SPEAKER_NAMES) : castSpeakerNames(iv.cast);
  const videoRef = useRef<HTMLVideoElement>(null);
  const answers = isPast ? (past.report?.summary.studentTurns ?? 0) : iv.transcript.filter((t) => t.role === 'student').length;
  const preparing = info?.state === 'recording' || info?.state === 'finalizing';
  // Chamada sem vídeo (a opção do aluno estava desligada quando ela começou): o relatório é só a
  // transcrição e os downloads dela. Vale por chamada: uma gravada antes continua com o vídeo.
  const videoOn = info?.video === true;
  const hasPlayer = videoOn && info?.state === 'ready' && Boolean(info.videoUrl);

  const seek = (ms: number) => {
    const v = videoRef.current;
    if (!v) return;
    // Falas depois do corte do vídeo (limite por chamada): não há imagem para elas, então não mexe no player.
    if (info?.durationMs != null && info.videoLimitMinutes !== null && ms >= info.durationMs) return;
    v.currentTime = ms / 1000;
    void v.play().catch(() => {});
  };

  return (
    <div className="report">
      <header className="topbar">
        <button className="btn btn--ghost" onClick={() => onNavigate('lobby')}>
          <Icon name="back" />
          Início
        </button>
        <span className="topbar__title">Relatório da entrevista</span>
        <div className="topbar__actions">
          <button className="btn btn--ghost" onClick={() => onNavigate('sessions')}>
            Minhas entrevistas
          </button>
        </div>
      </header>
      <main className="report__body">
        <h1>{isPast ? (past.report?.summary.roteiroTitle ?? 'Entrevista') : 'Chamada encerrada'}</h1>
        {isPast && past.error && <p className="notice notice--error">{past.error}</p>}
        {isPast && past.report && (
          <dl className="facts report__facts">
            <div>
              <dt>Quando</dt>
              <dd>{formatWhen(past.report.summary.startedAt)}</dd>
            </div>
            <div>
              <dt>Como terminou</dt>
              <dd>{past.report.summary.endReason ? endReasonText[past.report.summary.endReason] : 'Sem registro do fim'}</dd>
            </div>
            <div>
              <dt>Suas respostas</dt>
              <dd>{answers}</dd>
            </div>
          </dl>
        )}
        {!isPast && iv.sessionId && (
          <dl className="facts report__facts">
            <div>
              <dt>Como terminou</dt>
              <dd>{iv.endReason ? endReasonText[iv.endReason] : 'Encerrando a chamada…'}</dd>
            </div>
            <div>
              <dt>Suas respostas</dt>
              <dd>{answers}</dd>
            </div>
          </dl>
        )}

        {videoOn && (
          <section className="report__recording" aria-labelledby="report-recording">
            <h2 id="report-recording">Gravação</h2>
            {preparing ? (
              <p className="report__preparing" role="status">
                <span className="dots" aria-hidden="true">
                  <i />
                  <i />
                  <i />
                </span>
                Preparando a gravação…
              </p>
            ) : (
              <>
                {hasPlayer && <Player info={info} videoRef={videoRef} />}
                {info.videoLimitMinutes !== null && (
                  <p className="hint" role="status">
                    O vídeo parou ao chegar a {info.videoLimitMinutes} {info.videoLimitMinutes === 1 ? 'minuto' : 'minutos'}, o limite
                    de gravação por chamada. A transcrição cobre a chamada inteira.
                  </p>
                )}
                {info.state === 'error' && (
                  <p className="notice notice--error">{info.error ?? 'A gravação falhou.'} A transcrição foi salva, se havia falas.</p>
                )}
                {info.state === 'ready' && info.error && <p className="hint">{info.error}</p>}
                {/* Downloads pelas URLs assinadas (com Content-Disposition). */}
                <div className="report__actions">
                  {info.downloads?.video && (
                    <a className="btn btn--outline" href={info.downloads.video} download>
                      Baixar o vídeo
                    </a>
                  )}
                  {info.downloads?.vtt && (
                    <a className="btn btn--outline" href={info.downloads.vtt} download>
                      Baixar as legendas (.vtt)
                    </a>
                  )}
                  {info.downloads?.md && (
                    <a className="btn btn--outline" href={info.downloads.md} download>
                      Baixar a transcrição (.md)
                    </a>
                  )}
                </div>
              </>
            )}
          </section>
        )}

        {videoOn && info && !preparing && (
          <section className="report__transcript" aria-labelledby="report-transcript">
            <h2 id="report-transcript">Transcrição</h2>
            <Transcript entries={info.transcript} onSeek={hasPlayer ? seek : undefined} />
          </section>
        )}
        {!videoOn && info && (
          // Sem gravação em vídeo: só a transcrição, com os downloads dela (.md e .vtt).
          <section className="report__transcript" aria-labelledby="report-transcript">
            <h2 id="report-transcript">Transcrição</h2>
            {preparing ? (
              <p className="report__preparing" role="status">
                <span className="dots" aria-hidden="true">
                  <i />
                  <i />
                  <i />
                </span>
                Preparando a transcrição…
              </p>
            ) : (
              <>
                {info.state === 'error' && (
                  <p className="notice notice--error">{info.error ?? 'Não foi possível preparar a transcrição.'}</p>
                )}
                <div className="report__actions">
                  {info.downloads?.md && (
                    <a className="btn btn--outline" href={info.downloads.md} download>
                      Baixar a transcrição (.md)
                    </a>
                  )}
                  {info.downloads?.vtt && (
                    <a className="btn btn--outline" href={info.downloads.vtt} download>
                      Baixar as legendas (.vtt)
                    </a>
                  )}
                </div>
                <Transcript entries={info.transcript} />
              </>
            )}
          </section>
        )}
        {info === null && fallbackTurns.length > 0 && (
          // Sem gravação: a transcrição vem da própria entrevista.
          <section className="report__transcript" aria-labelledby="report-transcript">
            <h2 id="report-transcript">Transcrição</h2>
            <Transcript entries={turnsToEntries(fallbackTurns, speakerNames)} />
          </section>
        )}

        <p className="hint">Os pontos para melhorar em cada resposta chegam na Fase 7.</p>
        <button className="btn btn--primary" onClick={() => onNavigate('lobby')}>
          Voltar para o início
        </button>
      </main>
    </div>
  );
}
