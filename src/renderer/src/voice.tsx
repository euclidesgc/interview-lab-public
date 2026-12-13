// Voz na interface (Fase 4): a entrevistadora fala pelo WebAudio e o aluno responde falando.
//
// Fica fora do React, como o interview.tsx: o StrictMode monta a chamada duas vezes em dev, e isso
// não pode criar dois VADs nem tocar a mesma fala duas vezes.
//
// Turnos em half-duplex: o microfone só escuta quando a entrevista está em `student_turn`, a fala
// da entrevistadora terminou de tocar e passou uma pequena folga. Enquanto ela fala ou pensa o VAD fica
// pausado; senão o microfone pega a voz dela e o Whisper devolve as palavras dela como se fossem
// do aluno.

import { useSyncExternalStore } from 'react';
import { MicVAD } from '@ricky0123/vad-web';
import type { InterviewMode, InterviewTurn, VoiceAudio, VoiceStatus } from '../../shared/types';
import { cleanError, getInterview, sendToInterview, subscribeInterview } from './interview';
import { splitForSpeech, splitSentences } from './speechSplit';
import {
  abandonTurnTiming,
  beginTurnTiming,
  finishTurnTiming,
  markTurn,
  recordTtsTurn,
  setTurnSentences,
  setTurnTts,
  type TtsSentence,
} from './turnTimings';
import { decideVoicePlacement, type VoiceCapabilitiesReport, type VoicePlacement } from '../../shared/voiceCapabilities';
import { detectVoiceCapabilities } from './voiceCapabilities';
import { castVoices, DEFAULT_CAST, type Cast, type CastRole } from '../../shared/avatars';
import { speakerForMode, visibleSpeaker } from './voiceSpeaker';
import { genderWords } from './castChoice';
import { cleanForSpeech } from '../../shared/speechText';
import { speakCoachSentence } from './tts/coachSpeech';
import { sessionTtsSpeed } from './ttsSpeed';
import { chooseTtsPath, parseTtsDebug, toProbeReport, toVoiceProbe, type TtsDebug } from './ttsPolicy';
import {
  browserCoachOff,
  browserSpeak,
  browserSpeakPhonemes,
  browserTtsReady,
  browserTtsView,
  cancelBrowserSpeech,
  initBrowserTts,
  onBrowserTts,
  releaseBrowserTts,
  setBrowserTtsLog,
  type BrowserTtsView,
} from './tts/browserTts';
import { compareStt, prefetchSttPrompt, setSttDebug, setSttLog, sttSnapshot, transcribeSpeech, warmBrowserStt } from './stt/sttClient';
import { browserSttReady } from './stt/browserStt';

/** Ajustes da escuta e da fala. Falantes A1/A2 fazem pausas no meio da frase: o silêncio é generoso. */
export const VOICE_TUNING = {
  /** Silêncio que encerra a fala do aluno (redemptionMs do VAD). */
  silenceMs: 1500,
  /** Fala mais curta que isso (só os quadros com voz) é descartada: tosse, estalo, "hum". */
  minSpeechMs: 300,
  /** Áudio de antes do começo detectado que entra no trecho (pega o início da primeira palavra). */
  preSpeechPadMs: 500,
  /** Folga depois do fim da fala da entrevistadora antes de começar a escutar (eco da sala e do alto-falante). */
  tailMs: 350,
  /** Probabilidades do Silero v5 para "é fala" e "acabou a fala". */
  positiveSpeechThreshold: 0.35,
  negativeSpeechThreshold: 0.2,
  /** Abaixo disso de voz, frases típicas de alucinação do Whisper ("Thank you.") são ignoradas. */
  shortSpeechMs: 900,
  /** Limite do transcribe no servidor é 120 s; corta um pouco antes. */
  maxClipSec: 115,
  /** Pausa entre as frases da entrevistadora. */
  sentenceGapMs: 120,
  /** Quantas frases pedir ao TTS à frente da que está tocando. */
  lookahead: 2,
} as const;

const SAMPLE_RATE_IN = 16000; // o vad-web entrega o trecho em 16 kHz mono, o formato do transcribe
const MS_PER_FRAME = 32; // Silero v5: quadros de 512 amostras em 16 kHz

/**
 * off: fora da chamada. waiting: não é a vez do aluno (a entrevistadora pensa) ou a escuta está sendo
 * preparada. speaking: a entrevistadora está falando. listening: o microfone está escutando.
 * hearing: o aluno está falando. transcribing: a fala está virando texto.
 * muted: a vez é do aluno, mas o microfone está desligado. unavailable: sem voz, só digitando.
 */
export type VoicePhase = 'off' | 'waiting' | 'speaking' | 'listening' | 'hearing' | 'transcribing' | 'muted' | 'unavailable';

export interface VoiceView {
  /** Último status da voz no servidor (null antes do primeiro warmup). */
  status: VoiceStatus | null;
  warming: boolean;
  phase: VoicePhase;
  /** pt-BR: por que não dá para responder falando (STT ou VAD indisponível). */
  inputError: string | null;
  /** pt-BR: por que a fala da entrevistadora não saiu em áudio (ela aparece só em texto). */
  speechNote: string | null;
  /** pt-BR: aviso curto sobre a última fala do aluno (ex.: não deu para entender). */
  heardNote: string | null;
  /** Há áudio da última fala da entrevistadora para repetir. */
  canReplay: boolean;
  /** Voz da entrevistadora no navegador: carga do modelo (para um progresso discreto) e estado. */
  browserTts: BrowserTtsView;
  /**
   * Quem está falando: do turno do agente chegar (síntese incluída) até o fim do áudio, sem a folga;
   * null no resto do tempo. Segue `turn.mode` (coach → 'coach').
   */
  speaker: CastRole | null;
}

let view: VoiceView = {
  status: null,
  warming: false,
  phase: 'off',
  inputError: null,
  speechNote: null,
  heardNote: null,
  canReplay: false,
  browserTts: browserTtsView(),
  speaker: null,
};
const listeners = new Set<() => void>();

function set(patch: Partial<VoiceView>) {
  const next = { ...view, ...patch };
  const changed = (Object.keys(patch) as (keyof VoiceView)[]).some((k) => next[k] !== view[k]);
  if (!changed) return;
  view = next;
  for (const l of listeners) l();
}

// ---------------------------------------------------------------------------
// Registro de depuração (sem áudio nem texto falado): fases, tempos e erros.

const debugLog: string[] = [];
function log(msg: string) {
  debugLog.push(`${new Date().toISOString().slice(11, 23)} ${msg}`);
  if (debugLog.length > 200) debugLog.shift();
}
window.addEventListener('securitypolicyviolation', (e) => log(`csp: ${e.violatedDirective} ${e.blockedURI}`));
window.addEventListener('error', (e) => log(`error: ${e.message}`));
window.addEventListener('unhandledrejection', (e) => log(`unhandledrejection: ${String(e.reason)}`));
setBrowserTtsLog(log);
onBrowserTts(() => set({ browserTts: browserTtsView() }));
setSttLog(log);

// ---------------------------------------------------------------------------
// Onde a fala da entrevistadora é sintetizada (etapa 4): Kokoro WebGPU no navegador quando o aquecimento passa,
// senão o servidor. Em desenvolvimento dá para forçar: `?ilTts=browser|server` (ou VITE_IL_TTS) e
// injetar falhas com `?ilTtsFault=load|probe|silent|nan|sentence|sentence-silent|phonemes` (ver
// ttsPolicy.ts). Vale para a entrevistadora e para a coach.

const ttsDebug: TtsDebug = import.meta.env.DEV ? devTtsDebug() : { force: null, fault: null };
function devTtsDebug(): TtsDebug {
  const d = parseTtsDebug(location.search);
  const envForce = import.meta.env.VITE_IL_TTS;
  if (!d.force && (envForce === 'browser' || envForce === 'server')) d.force = envForce;
  return d;
}
/** Decisão final para a fala da entrevistadora (depois do teste no navegador); null antes de decidir. */
let ttsPlacement: VoicePlacement | null = null;
/** O mesmo para a coach, que usa o mesmo worker e modelo. */
let coachPlacement: VoicePlacement | null = null;
/** Elenco da entrevista atual: escolhe as vozes no navegador (a mesma regra do servidor, `voiceFor`). */
let cast: Cast = { ...DEFAULT_CAST };

/**
 * Velocidade do Kokoro no navegador para uma fala no modo `mode`: a do nível da sessão (start ou snapshot,
 * guardado no estado da entrevista) para quem entrevista; 1 para o coach e sem nível conhecido. A fala pelo
 * servidor não leva parâmetro: o servidor tira a velocidade da própria sessão.
 */
function speedFor(mode: InterviewMode): number {
  return sessionTtsSpeed(getInterview().level, mode);
}
/** A última velocidade pedida ao Kokoro no navegador para quem entrevista (depuração). */
let lastInterviewSpeed: number | null = null;

/** O elenco escolhido (lobby ou chamada): quem entrevista fala inglês e o coach pt-BR, cada um com a voz do seu avatar. */
export function setVoiceCast(next: Cast | null | undefined) {
  cast = { ...(next ?? DEFAULT_CAST) };
}

/** "A voz da entrevistadora…" / "A voz do entrevistador…", pelo gênero de quem entrevista no elenco. */
function interviewerVoiceMissing(): string {
  const w = genderWords(cast.interviewer);
  return `A voz d${w.article} ${w.interviewerNoun} não está disponível.`;
}

// ---------------------------------------------------------------------------
// Saída de áudio: um único AudioContext e um barramento de saída com toda a voz do agente. Cada participante
// tem o seu sub-barramento (quem entrevista e o coach), e os dois convergem no barramento de saída.

let ctx: AudioContext | null = null;
let sarahGain: GainNode | null = null;
let interviewerGain: GainNode | null = null;
let coachGain: GainNode | null = null;
let sinkId = '';

function audio(): AudioContext {
  if (!ctx) {
    ctx = new AudioContext();
    sarahGain = ctx.createGain();
    sarahGain.connect(ctx.destination);
    interviewerGain = ctx.createGain();
    interviewerGain.connect(sarahGain);
    coachGain = ctx.createGain();
    coachGain.connect(sarahGain);
    applySink();
  }
  return ctx;
}

function applySink() {
  const c = ctx as (AudioContext & { setSinkId?(id: string): Promise<void> }) | null;
  c?.setSinkId?.(sinkId).catch((e: unknown) => log(`setSinkId: ${String(e)}`));
}

/**
 * Toda a voz da entrevistadora passa por este GainNode antes do alto-falante. O avatar (Fase 5, lip sync)
 * e a gravação (Fase 6) se ligam nele: `sarahOutput().node.connect(...)`.
 */
export function sarahOutput(): { context: AudioContext; node: GainNode } {
  const context = audio();
  return { context, node: sarahGain! };
}

/**
 * O sub-barramento de um participante: só a voz dele, antes de juntar no barramento de saída
 * (`sarahOutput()`). É onde o lip sync de cada avatar escuta.
 */
export function voiceOutput(speaker: CastRole): { context: AudioContext; node: GainNode } {
  const context = audio();
  return { context, node: speaker === 'coach' ? coachGain! : interviewerGain! };
}

/**
 * Libera o áudio dentro de um gesto do aluno (o clique em "Entrar na chamada"). No navegador, um
 * AudioContext criado ou retomado fora de um gesto fica suspenso (política de autoplay), e aí a voz
 * da entrevistadora, o lip sync e a gravação ficariam mudos. Chame de forma síncrona no onClick.
 */
export function unlockAudio() {
  const c = audio();
  if (c.state !== 'running') void c.resume().catch((e: unknown) => log(`resume: ${String(e)}`));
}

/**
 * Tempos da fala para as legendas da gravação (Fase 6), no relógio do AudioContext (segundos), o
 * mesmo do áudio gravado. `sarah`: uma frase agendada (começo e fim previstos); `cut`: a fala foi
 * interrompida nesse instante (o que viria depois não tocou); `student`: o VAD ouviu o aluno
 * (começo e fim aproximados) e o texto transcrito vai virar a fala dele.
 */
export type VoiceTiming =
  | { kind: 'sarah'; turn: InterviewTurn; text: string; start: number; end: number }
  | { kind: 'cut'; at: number }
  | { kind: 'student'; text: string; start: number; end: number };

const timingListeners = new Set<(t: VoiceTiming) => void>();

/** A gravação acompanha os tempos da fala. Devolve a função que cancela. */
export function onVoiceTiming(cb: (t: VoiceTiming) => void): () => void {
  timingListeners.add(cb);
  return () => timingListeners.delete(cb);
}

function emitTiming(t: VoiceTiming) {
  for (const l of timingListeners) l(t);
}

/** Alto-falante escolhido no lobby ('' = o padrão do sistema). */
export function setVoiceOutputDevice(id: string) {
  if (id === sinkId) return;
  sinkId = id;
  applySink();
}

// ---------------------------------------------------------------------------
// Estado interno.

let engaged = false; // a tela da chamada está aberta
let teardownTimer: ReturnType<typeof setTimeout> | undefined;
let micStream: MediaStream | null = null;
let micOn = true;

// Fala da entrevistadora.
let playGen = 0; // muda a cada fala nova ou parada; continuações antigas se descartam
let turnBusy = false; // de quando o turno chega até o fim do último áudio (inclui a síntese)
let currentSpeaker: CastRole | null = null; // quem diz o turno atual (vale enquanto turnBusy)
let tailPending = false;
let tailTimer: ReturnType<typeof setTimeout> | undefined;
const sources = new Set<AudioBufferSourceNode>();
let lastBuffers: AudioBuffer[] = [];
// Texto de cada buffer guardado e o turno (as legendas do "Repetir").
let lastSentences: string[] = [];
let lastTurn: InterviewTurn | null = null;

// Turnos da entrevista.
let seenSession: string | null = null;
let seenCount = 0;
let lastState = getInterview().state;
let lastEndReason = getInterview().endReason;
const finished = (st: string) => st === 'ended' || st === 'error';
let studentEpoch = 0; // muda a cada nova vez do aluno
let held = false; // o aluno enviou (texto ou voz): não escuta até a próxima vez dele

// Escuta.
let vad: MicVAD | null = null;
let vadStream: MediaStream | null = null;
let vadState: 'none' | 'loading' | 'ready' | 'error' = 'none';
let vadError: string | null = null;
let vadFailedStream: MediaStream | null = null; // não tenta de novo com a mesma trilha
let vadGen = 0;
let vadOp: Promise<void> = Promise.resolve();
let vadListening = false;
let hearing = false;
let speechFrames = 0;
let speechStartAt = 0; // relógio do AudioContext no começo da fala do aluno (legendas da gravação)
let transcribing = false;

// Debug: escuta sem precisar da vez do aluno (testes sem gastar turnos do Claude).
let forceListen = false;

// Debug (só dev): o VAD escuta o microfone misturado com áudio injetado (`__ilVoice.injectSpeech`),
// e com `echo` também a própria voz da entrevistadora, para testar o half-duplex sem sala nem alto-falante.
const inject: { on: boolean; echo: boolean; bus: GainNode | null; meter: AnalyserNode | null } = {
  on: false,
  echo: false,
  bus: null,
  meter: null,
};

// A gravação grava o mesmo stream que o VAD recebe: um só por trilha (e por `echo`).
let injectCache: { track: MediaStreamTrack; echo: boolean; stream: MediaStream } | null = null;

function injectedStream(track: MediaStreamTrack): MediaStream {
  if (injectCache && injectCache.track === track && injectCache.echo === inject.echo) return injectCache.stream;
  const c = audio();
  inject.bus ??= c.createGain();
  const dest = c.createMediaStreamDestination();
  c.createMediaStreamSource(new MediaStream([track])).connect(dest);
  inject.bus.connect(dest);
  if (inject.echo) sarahGain!.connect(dest);
  // Medidor na mesma trilha que o VAD recebe (prova que o eco chega mesmo à entrada dele).
  inject.meter = c.createAnalyser();
  c.createMediaStreamSource(dest.stream).connect(inject.meter);
  log(`vad com áudio injetado${inject.echo ? ' + eco da voz do agente' : ''}`);
  injectCache = { track, echo: inject.echo, stream: dest.stream };
  return dest.stream;
}

let plainCache: { track: MediaStreamTrack; stream: MediaStream } | null = null;

/**
 * O áudio do aluno que a gravação deve usar: exatamente o que o VAD recebe (a trilha do microfone;
 * em dev com injeção, o microfone + a injeção). null sem microfone.
 */
export function studentInputStream(): MediaStream | null {
  const track = micStream?.getAudioTracks()[0];
  if (!track) return null;
  if (import.meta.env.DEV && inject.on) return injectedStream(track);
  if (plainCache?.track !== track) plainCache = { track, stream: new MediaStream([track]) };
  return plainCache.stream;
}

/** A entrevistadora ainda está falando (inclui a síntese do turno). A gravação espera a despedida acabar. */
export function sarahBusy(): boolean {
  return turnBusy;
}

// ---------------------------------------------------------------------------
// Warmup e status.

let warming: Promise<VoiceStatus> | null = null;
let capabilities: Promise<VoiceCapabilitiesReport | null> | null = null;

/**
 * Capacidades de voz do navegador e onde cada peça roda (uma vez por carga da página), mandadas ao
 * servidor como telemetria depois dos testes no navegador. As falas da entrevistadora e da coach e a
 * transcrição seguem a decisão. Nunca rejeita e não segura o aquecimento. Fica em
 * `window.__ilVoiceCapabilities` para depuração.
 */
export function voiceCapabilities(): Promise<VoiceCapabilitiesReport | null> {
  capabilities ??= detectVoiceCapabilities()
    .then(async (caps) => {
      const report: VoiceCapabilitiesReport = { capabilities: caps, plan: decideVoicePlacement(caps) };
      const tryBrowser = ttsDebug.force === 'browser' || (ttsDebug.force !== 'server' && report.plan.tts.where === 'browser');
      if (tryBrowser) {
        // Carrega o Kokoro no navegador e mede; enquanto isso, a fala sai do servidor.
        const outcome = await initBrowserTts(castVoices(cast).interview, ttsDebug.fault);
        const probe = toVoiceProbe(outcome); // o teste vale para a entrevistadora e para a coach (mesmo modelo)
        report.plan = decideVoicePlacement(caps, { tts: probe, coachTts: probe });
        report.ttsProbe = toProbeReport(outcome, report.plan.tts);
        if (ttsDebug.force === 'browser' && outcome.ok) report.plan.tts = { where: 'browser', reason: 'ok' };
        if (report.plan.tts.where === 'server' && outcome.ok) releaseBrowserTts('teste lento');
      }
      ttsPlacement = report.plan.tts;
      coachPlacement = report.plan.coachTts;
      // Transcrição no navegador (etapa 7): testada depois da fala, para não disputarem a CPU (a fala já
      // segue a decisão dela enquanto o Whisper baixa).
      await warmBrowserStt(caps, report);
      if (ttsDebug.force) log(`tts forçado (dev): ${ttsDebug.force}${ttsDebug.fault ? `, falha injetada: ${ttsDebug.fault}` : ''}`);
      (window as unknown as { __ilVoiceCapabilities: VoiceCapabilitiesReport }).__ilVoiceCapabilities = report;
      const p = report.plan;
      log(
        `capabilities webgpu=${caps.webgpu.state}${caps.webgpu.vendor ? `/${caps.webgpu.vendor}` : ''} coi=${caps.crossOriginIsolated} ` +
          `cores=${caps.cores ?? '-'} mem=${caps.deviceMemoryGb ?? '-'} browser=${caps.browser} ` +
          `plan tts=${p.tts.where}(${p.tts.reason}) coachTts=${p.coachTts.where}(${p.coachTts.reason}) stt=${p.stt.where}(${p.stt.reason})` +
          (report.ttsProbe ? ` ttsProbe=${report.ttsProbe.result} load=${report.ttsProbe.loadMs ?? '-'} first=${report.ttsProbe.firstMs ?? '-'} rtf=${report.ttsProbe.rtf ?? '-'}` : '') +
          (report.sttProbe
            ? ` sttProbe=${report.sttProbe.result} model=${report.sttProbe.model ?? '-'} threads=${report.sttProbe.threads ?? '-'} ` +
              `load=${report.sttProbe.loadMs ?? '-'} first=${report.sttProbe.firstMs ?? '-'} rtf=small:${report.sttProbe.rtf.small ?? '-'},base:${report.sttProbe.rtf.base ?? '-'}`
            : ''),
      );
      window.api.voice.reportCapabilities(report).catch((e: unknown) => log(`capabilities report failed: ${(e as Error)?.message ?? e}`));
      return report;
    })
    .catch((e: unknown) => {
      log(`capabilities failed: ${(e as Error)?.message ?? e}`);
      return null;
    });
  return capabilities;
}

/** Sobe o Whisper e o Kokoro (idempotente). Chamado no lobby e ao entrar na chamada. */
export function warmVoice(): Promise<VoiceStatus> {
  void voiceCapabilities();
  if (warming) return warming;
  set({ warming: true });
  const t0 = performance.now();
  warming = window.api.voice
    .warmup()
    .then((s) => {
      log(`warmup ${Math.round(performance.now() - t0)} ms stt=${s.stt} tts=${s.tts}`);
      set({ status: s, warming: false });
      reconcile();
      return s;
    })
    .finally(() => {
      warming = null;
    });
  return warming;
}

function refreshStatus() {
  void window.api.voice
    .status()
    .then((s) => {
      set({ status: s });
      reconcile();
    })
    .catch(() => {});
}

// ---------------------------------------------------------------------------
// Fala da entrevistadora: frase a frase, pedindo o TTS à frente e tocando em sequência.

export { splitSentences };

function stopPlayback() {
  playGen++;
  cancelBrowserSpeech();
  if (sources.size && ctx) emitTiming({ kind: 'cut', at: ctx.currentTime });
  for (const s of sources) {
    s.onended = null;
    try {
      s.stop();
    } catch {
      // já tinha terminado
    }
  }
  sources.clear();
  turnBusy = false;
  tailPending = false;
  clearTimeout(tailTimer);
}

/** Agenda um buffer no sub-barramento de quem fala; devolve quando ele termina (em segundos do AudioContext). */
function schedule(buf: AudioBuffer, at: number, gen: number, speaker: CastRole, onEnd: () => void): number {
  const src = voiceOutput(speaker).context.createBufferSource();
  src.buffer = buf;
  src.connect(voiceOutput(speaker).node);
  src.onended = () => {
    sources.delete(src);
    if (gen === playGen) onEnd();
  };
  sources.add(src);
  src.start(at);
  return at + buf.duration;
}

/** Fim da fala: espera a folga e libera a escuta. */
function finishTurn(gen: number) {
  if (gen !== playGen) return;
  turnBusy = false;
  tailPending = true;
  clearTimeout(tailTimer);
  // O `onended` marca o fim no grafo do WebAudio; o som ainda leva a latência de saída para sair do
  // alto-falante (dezenas de ms no do Mac, bem mais num fone Bluetooth). A folga conta a partir dali.
  const outMs = ctx ? Math.min(500, (ctx.outputLatency + ctx.baseLatency) * 1000) : 0;
  tailTimer = setTimeout(() => {
    if (gen !== playGen) return;
    tailPending = false;
    reconcile();
  }, VOICE_TUNING.tailMs + outMs);
  log('fala do agente terminou');
  reconcile();
}

type SynthOut = VoiceAudio & { info: TtsSentence };

function ttsPath(mode: InterviewMode) {
  const coach = mode === 'coach';
  return chooseTtsPath({
    placement: coach ? coachPlacement : ttsPlacement,
    ready: browserTtsReady(),
    disabled: coach && browserCoachOff(),
    force: ttsDebug.force,
  });
}

function fromServer(text: string, mode: InterviewMode, t0: number, where: TtsSentence['where']): Promise<SynthOut> {
  return window.api.voice.speak(text, mode).then((out) => ({
    ...out,
    info: { where, ms: performance.now() - t0, synthMs: out.ms, audioS: out.pcm.length / out.sampleRate },
  }));
}

/**
 * Uma frase da fala: no navegador quando ele está pronto e escolhido, senão no servidor. Se o navegador
 * falhar (erro, prazo, áudio inválido), a mesma frase vai para o servidor, sem aviso ao aluno.
 */
function synthesize(text: string, mode: InterviewMode, index: number, gen: number): Promise<SynthOut> {
  const t0 = performance.now();
  if (ttsPath(mode) !== 'browser' || !cleanForSpeech(text)) return fromServer(text, mode, t0, 'server');
  const fault = ttsDebug.fault === 'sentence' && index === 1 ? 'error' : undefined;
  let spoken: Promise<VoiceAudio>;
  if (mode === 'coach') spoken = coachInBrowser(text, index, gen, fault);
  else {
    const speed = speedFor(mode);
    lastInterviewSpeed = speed;
    spoken = browserSpeak(text, castVoices(cast).interview, speed, fault);
  }
  return spoken.then(
    (out) => ({ ...out, info: { where: 'browser' as const, ms: performance.now() - t0, synthMs: out.ms, audioS: out.pcm.length / out.sampleRate } }),
    (e: unknown) => {
      if (gen !== playGen) throw e; // interrompida: não pede ao servidor
      log(`tts navegador falhou na frase ${index + 1} (${(e as Error)?.message ?? e}); servidor`);
      return fromServer(text, mode, t0, 'fallback');
    },
  );
}

function coachInBrowser(text: string, index: number, gen: number, fault: 'error' | undefined): Promise<VoiceAudio> {
  const silent = ttsDebug.fault === 'sentence-silent' && index === 1 ? 'silent' : undefined;
  return speakCoachSentence({
    phonemes: () => (ttsDebug.fault === 'phonemes' ? Promise.reject(new Error('falha injetada nos fonemas (dev)')) : window.api.voice.phonemes(text)),
    synth: (chunks) => browserSpeakPhonemes(text, chunks, castVoices(cast).coach, fault ?? silent),
    stale: () => gen !== playGen,
  });
}

async function speakTurn(turn: InterviewTurn, gen: number) {
  const { text, mode } = turn;
  const speaker = speakerForMode(mode);
  const sentences = splitForSpeech(text);
  setTurnSentences(sentences.length);
  const buffers: AudioBuffer[] = [];
  const spoken: string[] = [];
  let note: string | null = null;
  const c = audio();
  await c.resume().catch(() => {});

  if (mode === 'interview' && view.status?.tts === 'error' && ttsPath(mode) !== 'browser') {
    note = view.status.ttsError ?? interviewerVoiceMissing();
    sentences.length = 0;
  }

  const pending: (Promise<SynthOut> | undefined)[] = [];
  const request = (i: number) => {
    if (i >= sentences.length || pending[i]) return;
    const job = synthesize(sentences[i], mode, i, gen);
    job.catch(() => {}); // a rejeição é tratada quando chega a vez desta frase
    pending[i] = job;
  };
  const synthLog: TtsSentence[] = [];
  for (let k = 0; k < VOICE_TUNING.lookahead; k++) request(k);

  let at = 0;
  let last: Promise<void> = Promise.resolve();
  const t0 = performance.now();
  for (let i = 0; i < sentences.length; i++) {
    let out: SynthOut;
    try {
      out = (await pending[i])!;
      synthLog.push(out.info);
    } catch (e) {
      if (gen !== playGen) return;
      note =
        mode === 'coach'
          ? `${cleanError(e)} A ajuda da coach aparece só em texto.`
          : `${cleanError(e)} A fala aparece só em texto.`;
      log(`speak falhou (${mode}): ${cleanError(e)}`);
      break;
    }
    if (gen !== playGen) return;
    request(i + VOICE_TUNING.lookahead);
    if (i === 0) {
      // A velocidade só vale no navegador (no servidor ela vem da sessão de lá).
      const speed = out.info.where === 'browser' ? `, speed ${speedFor(mode).toFixed(2)}` : '';
      log(`primeira frase pronta em ${Math.round(performance.now() - t0)} ms (${mode}, tts ${out.info.where === 'browser' ? 'navegador' : out.info.where}${speed})`);
    }
    if (out.pcm.length === 0) continue; // createBuffer com tamanho 0 lança erro
    const buf = c.createBuffer(1, out.pcm.length, out.sampleRate);
    buf.getChannelData(0).set(out.pcm);
    buffers.push(buf);
    spoken.push(sentences[i]);
    at = Math.max(at, c.currentTime + 0.03);
    if (spoken.length === 1) {
      setTurnTts(out.info);
      markTurn('firstAudio', performance.now() + (at - c.currentTime) * 1000);
      finishTurnTiming();
    }
    emitTiming({ kind: 'sarah', turn, text: sentences[i], start: at, end: at + buf.duration });
    last = new Promise<void>((resolve) => {
      at = schedule(buf, at, gen, speaker, resolve) + VOICE_TUNING.sentenceGapMs / 1000;
    });
  }
  if (gen !== playGen) return;
  abandonTurnTiming(); // nenhum áudio tocou (erro ou sem frases)
  if (synthLog.length) recordTtsTurn(mode, synthLog);
  lastBuffers = buffers;
  lastSentences = spoken;
  lastTurn = turn;
  set({ speechNote: note, canReplay: buffers.length > 0 });
  await last;
  finishTurn(gen);
}

function startTurn(turn: InterviewTurn) {
  stopPlayback();
  const gen = playGen;
  turnBusy = true;
  currentSpeaker = speakerForMode(turn.mode);
  lastBuffers = [];
  lastSentences = [];
  set({ canReplay: false, heardNote: null });
  markTurn('turnReceived');
  log(`turno do agente (${turn.mode}), ${splitForSpeech(turn.text).length} trecho(s)`);
  reconcile();
  void speakTurn(turn, gen).catch((e) => {
    log(`speakTurn: ${String(e)}`);
    finishTurn(gen);
  });
}

/** Toca de novo a última fala da entrevistadora (áudio guardado, sem chamar o TTS). */
export function replayLast() {
  if (turnBusy || lastBuffers.length === 0 || !engaged) return;
  stopPlayback();
  const gen = playGen;
  turnBusy = true;
  const speaker = speakerForMode(lastTurn?.mode);
  currentSpeaker = speaker;
  reconcile();
  const c = audio();
  void c.resume().catch(() => {});
  let at = c.currentTime + 0.05;
  const n = lastBuffers.length;
  lastBuffers.forEach((buf, i) => {
    if (lastTurn && lastSentences[i]) emitTiming({ kind: 'sarah', turn: lastTurn, text: lastSentences[i], start: at, end: at + buf.duration });
    at = schedule(buf, at, gen, speaker, () => (i === n - 1 ? finishTurn(gen) : undefined)) + VOICE_TUNING.sentenceGapMs / 1000;
  });
  log('repetindo a última fala');
}

// ---------------------------------------------------------------------------
// Escuta (VAD) e transcrição.

const HALLUCINATIONS = new Set([
  'you',
  'thank you',
  'thank you very much',
  'thanks',
  'thanks for watching',
  'thank you for watching',
  'bye',
  'obrigado',
  'obrigada',
  'tchau',
  'legendas pela comunidade amaraorg',
]);

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s']/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function canListen(): boolean {
  const iv = getInterview();
  return (
    engaged &&
    (iv.state === 'student_turn' || forceListen) &&
    !turnBusy &&
    !tailPending &&
    micOn &&
    !held &&
    !transcribing &&
    vadState === 'ready' &&
    view.status?.stt !== 'error'
  );
}

/** Aplica o "escuta ou não" no VAD; as operações ficam em fila para não se atropelarem. */
function syncVad() {
  vadOp = vadOp.then(async () => {
    const v = vad;
    if (!v || vadState !== 'ready') {
      vadListening = false;
      return;
    }
    const want = canListen();
    try {
      if (want && !v.listening) {
        hearing = false;
        speechFrames = 0;
        await v.start();
        log('escutando');
      } else if (!want && v.listening) {
        hearing = false;
        await v.pause();
        log('escuta pausada');
      }
    } catch (e) {
      log(`vad start/pause: ${String(e)}`);
      vadState = 'error';
      vadError = 'A escuta do microfone parou.';
    }
    vadListening = v.listening;
    updatePhase();
    if (vadState === 'ready' && canListen() !== v.listening) syncVad();
  });
}

async function destroyVad() {
  vadGen++;
  const v = vad;
  vad = null;
  vadStream = null;
  vadListening = false;
  hearing = false;
  if (vadState !== 'error') vadState = 'none';
  if (!v) return;
  vadOp = vadOp.then(async () => {
    try {
      await v.destroy();
    } catch (e) {
      log(`vad destroy: ${String(e)}`);
    }
    log('vad liberado');
  });
  await vadOp;
}

function ensureVad() {
  if (!engaged || !micStream || vadState === 'loading' || finished(getInterview().state)) return;
  if (vad && vadStream === micStream) return;
  if (vadState === 'error' && vadFailedStream === micStream) return;
  const stream = micStream;
  const track = stream.getAudioTracks()[0];
  if (!track) return;
  const gen = ++vadGen;
  const old = vad;
  vad = null;
  vadState = 'loading';
  vadError = null;
  updatePhase();
  void (async () => {
    if (old) {
      vadOp = vadOp.then(() => old.destroy().catch(() => {}));
      await vadOp;
    }
    const t0 = performance.now();
    const base = new URL('vad/', document.baseURI).href;
    let v: MicVAD | null = null;
    try {
      v = await MicVAD.new({
        model: 'v5',
        baseAssetPath: base,
        onnxWASMBasePath: base,
        audioContext: audio(),
        startOnLoad: false,
        // Usa a trilha do microfone que o app já abriu (media.tsx). Pausar não pode parar a trilha:
        // ela também alimenta a sua imagem e o medidor do microfone.
        getStream: async () => (import.meta.env.DEV && inject.on ? injectedStream(track) : new MediaStream([track])),
        pauseStream: async () => {},
        resumeStream: async (s) => s,
        ortConfig: (ort) => {
          ort.env.logLevel = 'error';
          ort.env.wasm.numThreads = 1;
        },
        positiveSpeechThreshold: VOICE_TUNING.positiveSpeechThreshold,
        negativeSpeechThreshold: VOICE_TUNING.negativeSpeechThreshold,
        redemptionMs: VOICE_TUNING.silenceMs,
        minSpeechMs: VOICE_TUNING.minSpeechMs,
        preSpeechPadMs: VOICE_TUNING.preSpeechPadMs,
        submitUserSpeechOnPause: false,
        onFrameProcessed: (p) => {
          if (p.isSpeech >= VOICE_TUNING.positiveSpeechThreshold) speechFrames++;
        },
        onSpeechStart: () => {
          speechFrames = 0;
          // O primeiro quadro com voz chega com ~1 quadro de atraso.
          speechStartAt = Math.max(0, (ctx?.currentTime ?? 0) - 0.1);
        },
        onSpeechRealStart: () => {
          prefetchSttPrompt(getInterview().sessionId ?? undefined);
          hearing = true;
          set({ heardNote: null });
          updatePhase();
        },
        onVADMisfire: () => {
          hearing = false;
          updatePhase();
        },
        onSpeechEnd: (clip) => void onSpeechEnd(clip),
      });
      // start + pause já carregam o worklet, para a primeira escuta não demorar.
      await v.start();
      await v.pause();
    } catch (e) {
      if (gen !== vadGen) return;
      log(`vad init: ${String(e)}`);
      vadState = 'error';
      vadFailedStream = stream;
      vadError = 'Não foi possível ligar a escuta do microfone.';
      updatePhase();
      if (v) void v.destroy().catch(() => {});
      return;
    }
    if (gen !== vadGen || !engaged) {
      void v.destroy().catch(() => {});
      return;
    }
    vad = v;
    vadStream = stream;
    vadState = 'ready';
    log(`vad pronto em ${Math.round(performance.now() - t0)} ms`);
    syncVad();
    updatePhase();
  })();
}

async function onSpeechEnd(clip: Float32Array) {
  const epoch = studentEpoch;
  beginTurnTiming();
  // O fim é detectado depois de `silenceMs` de silêncio: a voz acabou um pouco antes.
  const spokenFrom = speechStartAt;
  const spokenTo = Math.max(spokenFrom, (ctx?.currentTime ?? 0) - VOICE_TUNING.silenceMs / 1000 + 0.2);
  const voicedMs = speechFrames * MS_PER_FRAME;
  log(`fim da fala detectado (${(clip.length / SAMPLE_RATE_IN).toFixed(1)} s)`);
  speechFrames = 0;
  hearing = false;
  transcribing = true;
  syncVad(); // pausa a escuta enquanto transcreve
  updatePhase();

  // O trecho termina com o silêncio que encerrou a fala: corta quase tudo (o Whisper inventa
  // frases no silêncio) e respeita o limite de duração.
  const tail = Math.floor(((VOICE_TUNING.silenceMs - 300) * SAMPLE_RATE_IN) / 1000);
  const end = Math.min(Math.max(0, clip.length - tail), VOICE_TUNING.maxClipSec * SAMPLE_RATE_IN);
  const pcm = clip.slice(0, end);
  let sent = false;
  try {
    const sessionId = getInterview().sessionId ?? undefined;
    markTurn('sent');
    const r = await transcribeSpeech(pcm, { sessionId, voicedMs });
    markTurn('transcribed');
    log(`transcrito em ${r.ms} ms (${(pcm.length / SAMPLE_RATE_IN).toFixed(1)} s, voz ${voicedMs} ms, ${r.language ?? '-'}, ${r.text.length} chars)`);
    if (epoch !== studentEpoch || !engaged || held) return; // a vez já passou (digitou, desligou)
    const text = r.text.trim();
    const norm = normalize(text);
    if (!norm) return; // silêncio ou ruído: volta a escutar sem aviso
    if (voicedMs < VOICE_TUNING.shortSpeechMs && HALLUCINATIONS.has(norm)) {
      log('descartado (fala curta, frase típica de alucinação)');
      set({ heardNote: 'Não deu para entender. Pode falar de novo?' });
      return;
    }
    if (forceListen && !getInterview().sessionId) {
      debugHeard.push(text);
      emitTiming({ kind: 'student', text, start: spokenFrom, end: spokenTo });
      return;
    }
    held = true;
    sent = true;
    emitTiming({ kind: 'student', text, start: spokenFrom, end: spokenTo });
    await sendToInterview(text);
    log('fala enviada como turno do aluno');
  } catch (e) {
    if (sent) held = false;
    if (epoch !== studentEpoch || !engaged) return;
    log(`transcribe/send: ${cleanError(e)}`);
    set({ heardNote: cleanError(e) });
    refreshStatus();
  } finally {
    if (!sent) abandonTurnTiming();
    transcribing = false;
    syncVad();
    updatePhase();
  }
}

// ---------------------------------------------------------------------------
// Fase mostrada na chamada.

function inputProblem(): string | null {
  if (view.status?.stt === 'error' && !browserSttReady()) return view.status.sttError ?? 'A transcrição de voz não está disponível.';
  if (vadState === 'error') return vadError;
  return null;
}

function updatePhase() {
  const iv = getInterview();
  const problem = inputProblem();
  let phase: VoicePhase;
  if (!engaged) phase = 'off';
  else if (turnBusy) phase = 'speaking';
  else if (transcribing) phase = 'transcribing';
  else if (iv.state !== 'student_turn' && !forceListen) phase = 'waiting';
  else if (problem) phase = 'unavailable';
  else if (!micOn) phase = 'muted';
  else if (vadListening && hearing) phase = 'hearing';
  else if (vadListening) phase = 'listening';
  else phase = 'waiting';
  if (phase !== view.phase) log(`fase: ${phase}`);
  set({ phase, speaker: visibleSpeaker(turnBusy, currentSpeaker), inputError: engaged ? problem : view.inputError });
}

function reconcile() {
  if (engaged) ensureVad();
  syncVad();
  updatePhase();
}

// ---------------------------------------------------------------------------
// Ligação com a entrevista.

subscribeInterview(() => {
  const iv = getInterview();
  if (iv.sessionId !== seenSession) {
    // Sessão nova ou retomada: só fala os turnos que chegarem daqui em diante.
    seenSession = iv.sessionId;
    seenCount = iv.transcript.length;
    stopPlayback();
    lastBuffers = [];
    lastSentences = [];
    lastTurn = null;
    set({ canReplay: false, speechNote: null, heardNote: null });
  } else if (iv.transcript.length > seenCount) {
    const fresh = iv.transcript.slice(seenCount);
    seenCount = iv.transcript.length;
    const turn = [...fresh].reverse().find((t) => t.role === 'interviewer');
    if (turn && engaged) startTurn(turn);
  } else if (iv.transcript.length < seenCount) {
    seenCount = iv.transcript.length;
  }

  if (iv.state !== lastState) {
    lastState = iv.state;
    if (iv.state === 'student_turn') {
      studentEpoch++;
      held = false;
    }
    if (iv.state === 'error') stopPlayback();
    // Chamada terminada: a escuta não volta mais, então o VAD é liberado já.
    if (finished(iv.state)) void destroyVad();
  }
  // O motivo chega no evento `ended`, depois do `state: ended`. Desligou, caiu ou foi
  // interrompida: corta a fala. No fim normal ("completed") a despedida da entrevistadora termina de tocar.
  if (iv.endReason !== lastEndReason) {
    lastEndReason = iv.endReason;
    if (iv.endReason && iv.endReason !== 'completed') stopPlayback();
  }
  reconcile();
});

// ---------------------------------------------------------------------------
// API para as telas.

/** A chamada abriu: prepara a voz e o VAD. Seguro no StrictMode (a liberação é adiada). */
export function engageVoice() {
  clearTimeout(teardownTimer);
  if (!engaged) log('chamada aberta');
  engaged = true;
  void warmVoice();
  reconcile();
}

/** A chamada fechou: para a fala e a escuta e libera o VAD (um pouco depois, por causa do StrictMode). */
export function disengageVoice() {
  clearTimeout(teardownTimer);
  teardownTimer = setTimeout(() => {
    engaged = false;
    held = false;
    stopPlayback();
    void destroyVad().then(() => {
      // A próxima chamada tenta ligar a escuta de novo.
      if (!engaged && !vad) {
        vadState = 'none';
        vadFailedStream = null;
      }
    });
    log('chamada fechada');
    reconcile();
  }, 200);
}

/** Desligar: corta a fala e a escuta na hora, sem esperar o evento de fim. */
export function stopVoice() {
  stopPlayback();
  held = true;
  reconcile();
}

/** O aluno vai enviar por texto (ou pediu ajuda): para de escutar até a próxima vez dele. */
export function holdListening() {
  held = true;
  reconcile();
}

/** O envio por texto falhou: volta a escutar se ainda for a vez dele. */
export function releaseListening() {
  held = false;
  reconcile();
}

// Só desenvolvimento: microfone falso de `injectMode(true, { fakeMic: true })`.
let fakeMic: MediaStream | null = null;

/** Trilha do microfone escolhida e se ele está ligado (vem do MediaProvider). */
export function setVoiceInput(stream: MediaStream | null, on: boolean) {
  if (import.meta.env.DEV && fakeMic && !stream?.getAudioTracks().length) return;
  const changed = stream !== micStream || on !== micOn;
  micStream = stream;
  micOn = on;
  if (changed) reconcile();
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useVoice(): VoiceView {
  return useSyncExternalStore(subscribe, () => view);
}

// ---------------------------------------------------------------------------
// Depuração (IL_SCRIPT): estado e registro sempre; os controles só em desenvolvimento.

const debugHeard: string[] = [];
const busMeters: Partial<Record<CastRole, AnalyserNode>> = {};
function meterOn({ context, node }: { context: AudioContext; node: GainNode }): AnalyserNode {
  const m = context.createAnalyser();
  node.connect(m);
  return m;
}
(window as unknown as { __ilVoice: unknown }).__ilVoice = {
  snapshot: () => ({
    ...view,
    engaged,
    turnBusy,
    tailPending,
    held,
    transcribing,
    vadState,
    vadListening,
    micOn,
    audioState: ctx?.state ?? null,
    ...(import.meta.env.DEV
      ? {
          outputLatencyMs: ctx ? Math.round((ctx.outputLatency + ctx.baseLatency) * 1000) : null,
          micSettings: micStream?.getAudioTracks()[0]?.getSettings() ?? null,
        }
      : {}),
    lastBuffers: lastBuffers.length,
    heard: [...debugHeard],
    tts: {
      ...browserTtsView(),
      placement: ttsPlacement,
      coachPlacement,
      cast,
      voices: castVoices(cast),
      level: getInterview().level?.level ?? null,
      /** Velocidade de quem entrevista no navegador para a sessão atual, e a última de fato pedida. */
      speed: speedFor('interview'),
      lastSpeed: lastInterviewSpeed,
      ...(import.meta.env.DEV ? { debug: ttsDebug } : {}) },
    stt: sttSnapshot(),
  }),
  log: () => [...debugLog],
  ...(import.meta.env.DEV
    ? {
        engage: engageVoice,
        disengage: disengageVoice,
        replay: replayLast,
        /** Toca um texto pelo mesmo caminho dos turnos da entrevistadora. */
        play: (text: string, mode: InterviewMode = 'interview') =>
          startTurn({ role: 'interviewer', mode, text, blockId: null, at: new Date().toISOString() }),
        /** Força o caminho da fala ou injeta uma falha em tempo de execução (ver ttsPolicy.ts). */
        tts: (d: Partial<TtsDebug>) => {
          Object.assign(ttsDebug, d);
          log(`tts debug: force=${ttsDebug.force} fault=${ttsDebug.fault}`);
        },
        /** Transcrição no navegador: força o caminho/modelo ou injeta uma falha (ver sttPolicy.ts). */
        stt: setSttDebug,
        /** Transcreve o mesmo PCM (Float32Array 16 kHz) no navegador e no servidor e devolve os dois. */
        sttCompare: compareStt,
        /** Escuta sem precisar da vez do aluno; sem sessão, o texto ouvido vai para `heard`. */
        forceListen: (on: boolean) => {
          forceListen = on;
          reconcile();
        },
        /**
         * Liga a injeção de fala: o VAD passa a ouvir o microfone + `injectSpeech` (e, com
         * `echo`, a voz da entrevistadora). Se o VAD já existe, ele é refeito com a nova entrada.
         */
        injectMode: (on: boolean, opts: { echo?: boolean; fakeMic?: boolean } = {}) => {
          inject.on = on;
          inject.echo = Boolean(opts.echo);
          // Sem microfone (ex.: navegador de teste que não dá a permissão): uma trilha muda do próprio
          // AudioContext faz o papel do microfone, e a injeção entra por cima dela.
          if (on && opts.fakeMic) {
            const dest = audio().createMediaStreamDestination();
            fakeMic = dest.stream;
            micStream = fakeMic;
            micOn = true;
            log('microfone falso (só a injeção)');
          }
          vadStream = null;
          reconcile();
        },
        /** Toca um WAV (ArrayBuffer ou base64) só na entrada do VAD; resolve quando termina. */
        injectSpeech: async (wav: ArrayBuffer | string) => {
          if (!inject.on || !inject.bus) throw new Error('injectMode(true) antes de entrar na chamada');
          const bytes = typeof wav === 'string' ? Uint8Array.from(atob(wav), (ch) => ch.charCodeAt(0)).buffer : wav;
          const c = audio();
          const buf = await c.decodeAudioData(bytes);
          const src = c.createBufferSource();
          src.buffer = buf;
          src.connect(inject.bus);
          await new Promise<void>((resolve) => {
            src.onended = () => resolve();
            log(`inject: início (${buf.duration.toFixed(1)} s)`);
            src.start();
          });
          log('inject: fim');
          return Math.round(buf.duration * 1000);
        },
        /** Pico (0..1) agora no sub-barramento de um participante (confere para onde a fala foi). */
        busLevel: (speaker: CastRole) => {
          const m = (busMeters[speaker] ??= meterOn(voiceOutput(speaker)));
          const data = new Float32Array(m.fftSize);
          m.getFloatTimeDomainData(data);
          return data.reduce((max, v) => Math.max(max, Math.abs(v)), 0);
        },
        /** Pico (0..1) agora na entrada do VAD com injeção; null sem injectMode. */
        injectLevel: () => {
          const m = inject.meter;
          if (!m) return null;
          const data = new Float32Array(m.fftSize);
          m.getFloatTimeDomainData(data);
          return data.reduce((max, v) => Math.max(max, Math.abs(v)), 0);
        },
      }
    : {}),
};
