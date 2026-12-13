// Gravação da chamada na interface (Fase 6).
//
// Fica fora do React, como o interview.tsx e o voice.tsx: o StrictMode monta a chamada duas vezes em
// dev, e isso não pode criar dois MediaRecorders nem dois arquivos. Um único gravador por vez, com
// começo e fim idempotentes, guiado pela sessão de entrevista (subscribeInterview).
//
// - Vídeo: um canvas 2D de 1280x720 que imita o palco da chamada (avatar grande, sua imagem no canto,
//   nome da entrevistadora e o anel da cor do modo), desenhado num relógio próprio (setInterval de
//   30 fps), porque o laço do avatar pausa, troca de ritmo e some quando a tela fecha. O quadro do
//   avatar vem do frameTap (slot `interviewer`): o AvatarRig avisa logo depois de cada render e copiamos para um canvas 2D
//   (o canvas WebGL lido fora de hora pode vir em branco).
// - Coach: enquanto ele está presente (`setRecordingStage`, a partir de `coachOnStage` na Call), uma
//   caixa de 384x216 na faixa inferior esquerda, com anel âmbar e o nome; o quadro de quem entrevista
//   encolhe (recordingLayout.ts). A imagem vem do slot `coach` do frameTap, ou do retrato PNG do
//   avatar quando não chegou quadro vivo nesta presença (sem rig 3D: o fallback parado da etapa 7).
// - Áudio: um MediaStreamAudioDestinationNode no MESMO AudioContext da voz, ligado ao GainNode de
//   `sarahOutput()` e ao áudio que o VAD recebe (`studentInputStream()`). O microfone vai só para
//   esse destino (nunca para o alto-falante nem para a saída da entrevistadora).
// - MediaRecorder com timeslice de 1 s; cada pedaço vai por HTTP, em ordem, para o servidor, que é o
//   dono do arquivo e da finalização (src/server/recording.ts).
// - Legendas: os tempos de cada frase da entrevistadora e de cada fala do aluno (VAD) chegam do voice.tsx no
//   relógio do AudioContext e viram tempos relativos ao início do gravador.
// - Quem decide se a chamada é gravada em vídeo é o servidor, pela opção do aluno em Configurações
//   (`UserSettings.recordVideo`, desligada por padrão), lida no começo de cada chamada: a resposta do
//   `begin` diz se há vídeo. Sem vídeo, nem o canvas nem o MediaRecorder são criados, mas os tempos
//   das falas seguem para a transcrição.
// - Limite de duração do vídeo: o `begin` também traz o limite desta chamada (`maxVideoMs`, a
//   configuração do sistema congelada no começo). Ao chegar a ele, só o vídeo para: o MediaRecorder
//   manda o último pedaço, o servidor é avisado (`videoLimitReached`) e o compositor é solto. A
//   chamada segue como uma chamada só de transcrição (fase `transcript`, com `videoLimitMinutes`
//   preenchido para a tela avisar): os tempos das falas continuam e o `stop` só vai no fim. Se o
//   servidor recusar um pedaço por ter passado do limite (`onVideoLimit`), o efeito é o mesmo.

import { useSyncExternalStore } from 'react';
import { castSpeakerNames, DEFAULT_CAST, type AvatarId } from '../../shared/avatars';
import { AVATAR_PORTRAITS } from './avatar-portraits';
import { coachImageSource, fitRect, recordingLayout, STAGE, type Rect } from './recordingLayout';
import type { InterviewState, RecordingBeginResult, RecordingCue, UserSettings } from '../../shared/types';
import { isCefrLevel, type CefrLevel } from '../../shared/levelProfiles';
import { setAvatarFrameTap } from './avatar/frameTap';
import { cleanError, getInterview, subscribeInterview, type InterviewView } from './interview';
import { onVoiceTiming, sarahBusy, sarahOutput, studentInputStream, type VoiceTiming } from './voice';

export const RECORDER_TUNING = {
  width: 1280,
  height: 720,
  fps: 30,
  videoBitsPerSecond: 2_500_000,
  audioBitsPerSecond: 128_000,
  timesliceMs: 1000,
  /** No fim normal, espera a despedida da entrevistadora terminar de tocar (no máximo isto). */
  farewellMaxMs: 30_000,
  /** Folga depois do fim, para o último som sair do grafo de áudio. */
  tailMs: 600,
} as const;

/** Em ordem de preferência; o primeiro que o Chromium aceitar. */
const MIME_CANDIDATES = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];

// ---------------------------------------------------------------------------
// Preferências do aluno (Configurações › Sessão: gravar a chamada em vídeo e o nível de inglês). Ficam
// guardadas no servidor, por aluno; a gravação vem desligada. Aqui fica só uma cópia para as telas (o texto
// do lobby, o interruptor, o seletor de nível): quem decide de verdade é o servidor, no começo de cada
// chamada. O PUT manda as duas juntas (a cópia inteira com a mudança).

/** null = ainda não lidas do servidor (as telas tratam a gravação como desligada). */
let userSettings: UserSettings | null = null;
const settingListeners = new Set<() => void>();
function setUserSettings(v: UserSettings | null) {
  if (userSettings === v) return;
  userSettings = v;
  for (const l of settingListeners) l();
}
function subscribeSettings(l: () => void) {
  settingListeners.add(l);
  return () => {
    settingListeners.delete(l);
  };
}
/** Só os campos conhecidos, com o nível válido (servidor antigo sem nível: null até o aluno escolher). */
function clean(s: UserSettings): UserSettings {
  return { recordVideo: s.recordVideo === true, englishLevel: s.englishLevel };
}

/** A opção de gravar guardada no servidor, ou null enquanto não foi lida. */
export function useRecordVideoSetting(): boolean | null {
  return useSyncExternalStore(subscribeSettings, () => userSettings?.recordVideo ?? null);
}

/** O nível de inglês guardado no servidor, ou null enquanto não foi lido (ou o servidor não mandou). */
export function useEnglishLevelSetting(): CefrLevel | null {
  return useSyncExternalStore(subscribeSettings, () => (isCefrLevel(userSettings?.englishLevel) ? userSettings.englishLevel : null));
}

/** Lê as preferências do servidor (ao abrir o lobby e as configurações: elas podem ter mudado em outra aba). */
export async function refreshRecordVideoSetting(): Promise<void> {
  try {
    setUserSettings(clean(await window.api.web.settings.get()));
  } catch {
    // sem resposta: fica o que já se sabia
  }
}

/**
 * Grava uma mudança nas preferências (manda as duas). Se falhar, a cópia local volta ao que era e o erro
 * (pt-BR) sobe. Antes da primeira leitura, lê primeiro, para não trocar a outra preferência sem querer.
 */
export async function saveUserSettings(patch: Partial<UserSettings>): Promise<void> {
  if (!userSettings) setUserSettings(clean(await window.api.web.settings.get()));
  const before = userSettings!;
  const next: UserSettings = { ...before, ...patch };
  setUserSettings(next);
  try {
    setUserSettings(clean(await window.api.web.settings.save(next)));
  } catch (e) {
    setUserSettings(before);
    throw e;
  }
}

/** Grava a opção de gravar no servidor (o nível guardado vai junto, sem mudar). */
export function saveRecordVideoSetting(on: boolean): Promise<void> {
  return saveUserSettings({ recordVideo: on });
}

// A versão anterior guardava esta escolha no navegador (padrão ligada). Ela não vale mais.
try {
  localStorage.removeItem('il.recordCall');
} catch {
  // armazenamento bloqueado
}

// ---------------------------------------------------------------------------
// Estado para as telas.

/**
 * idle: sem gravação. starting: preparando. recording: o MediaRecorder está gravando de fato.
 * transcript: sem vídeo (opção desligada, ou o vídeo parou no limite de duração: ver
 * `videoLimitMinutes`), só anotando os tempos. stopping: terminando de mandar o arquivo.
 * error: a gravação não começou ou parou por um erro (ver `error`).
 */
export type RecorderPhase = 'idle' | 'starting' | 'recording' | 'transcript' | 'stopping' | 'error';

export interface RecorderView {
  phase: RecorderPhase;
  mimeType: string | null;
  bytesSent: number;
  /** Date.now() do início do MediaRecorder. */
  startedAt: number | null;
  error: string | null;
  /**
   * Não nulo quando o vídeo desta chamada parou no limite de duração (o valor é o limite, em minutos)
   * e a chamada seguiu sem ele. Não é erro: a fase passa a `transcript`. Fica até a próxima chamada começar.
   */
  videoLimitMinutes: number | null;
}

let view: RecorderView = { phase: 'idle', mimeType: null, bytesSent: 0, startedAt: null, error: null, videoLimitMinutes: null };
const listeners = new Set<() => void>();
function set(patch: Partial<RecorderView>) {
  view = { ...view, ...patch };
  for (const l of listeners) l();
}

export function useRecorder(): RecorderView {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => view,
  );
}

const debugLog: string[] = [];
function log(msg: string) {
  debugLog.push(`${new Date().toISOString().slice(11, 23)} ${msg}`);
  if (debugLog.length > 100) debugLog.shift();
}

// ---------------------------------------------------------------------------
// Entradas vindas das telas: câmera (MediaProvider) e nome da entrevistadora (Call).

let mediaStream: MediaStream | null = null;
let cameraOn = true;

/** Quem aparece no vídeo: o nome de quem entrevista e o coach (nome, avatar e se está na chamada). */
export interface RecordingStage {
  interviewer: string;
  coach: { name: string; avatar: AvatarId; present: boolean };
}

let stage: RecordingStage = {
  interviewer: castSpeakerNames(DEFAULT_CAST).interviewer,
  coach: { name: castSpeakerNames(DEFAULT_CAST).coach, avatar: DEFAULT_CAST.coach, present: false },
};

/** Stream da câmera e do microfone e se a câmera está ligada (chamado pelo MediaProvider). */
export function setRecordingMedia(stream: MediaStream | null, camOn: boolean) {
  mediaStream = stream;
  cameraOn = camOn;
  active?.compositor?.setMedia(stream, camOn);
}

/** O palco da gravação (chamado pela tela da chamada, com o elenco da sessão e a presença do coach). */
export function setRecordingStage(next: RecordingStage) {
  const c = stage.coach;
  if (stage.interviewer === next.interviewer && c.name === next.coach.name && c.avatar === next.coach.avatar && c.present === next.coach.present) return;
  stage = { interviewer: next.interviewer, coach: { ...next.coach } };
  active?.compositor?.setCoach(stage.coach);
}

// ---------------------------------------------------------------------------
// Compositor: o palco da chamada num canvas 2D.

const C = {
  night: '#0e171d',
  night2: '#17242c',
  glow: '#1f3540',
  avatarBg: '#2b4450',
  teal: '#0b7f73',
  amber: '#e9a23b',
  tag: 'rgba(14, 23, 29, 0.6)',
  text: '#e8eef2',
};
const FONT = '"Schibsted Grotesk", system-ui, sans-serif';
const W = RECORDER_TUNING.width;
const H = RECORDER_TUNING.height;
/** O maior quadro de quem entrevista (sem o coach): o tamanho da cópia do avatar. */
const TILE = recordingLayout(false, W, H).interviewer;

const finishedState = (st: InterviewState) => st === 'ended' || st === 'error';

function initials(name: string): string {
  return name
    .split(' ')
    .map((p) => p[0] ?? '')
    .slice(0, 2)
    .join('');
}

class Compositor {
  readonly canvas = document.createElement('canvas');
  private readonly g: CanvasRenderingContext2D;
  private readonly snap = document.createElement('canvas');
  private readonly snapG: CanvasRenderingContext2D;
  private readonly glow: CanvasGradient;
  private readonly video = document.createElement('video');
  private videoTrack: MediaStreamTrack | null = null;
  private camOn = true;
  private timer = 0;
  hasAvatar = false;
  frames = 0;
  avatarFrames = 0;
  drawMsAvg = 0;
  // Coach: cópia do quadro do rig dele, retrato PNG e a presença atual.
  private readonly coachSnap = document.createElement('canvas');
  private readonly coachSnapG: CanvasRenderingContext2D;
  private readonly portrait = new Image();
  private portraitFor: AvatarId | null = null;
  private coachName = '';
  private coachPresent = false;
  private coachSince = 0;
  private coachFramesThisPresence = 0;
  hasCoachFrame = false;
  coachFrames = 0;
  /** O que a caixa do coach mostrou no último quadro (depuração). */
  coachDrawn: 'live' | 'portrait' | 'initials' | null = null;

  constructor() {
    this.canvas.width = W;
    this.canvas.height = H;
    this.g = this.canvas.getContext('2d', { alpha: false })!;
    this.snapG = this.snap.getContext('2d')!;
    const cx = TILE.x + TILE.w / 2;
    const cy = TILE.y + TILE.h * 0.35;
    this.glow = this.g.createRadialGradient(cx, cy, 0, cx, cy, TILE.w * 0.62);
    this.glow.addColorStop(0, C.glow);
    this.glow.addColorStop(1, C.night2);
    this.video.muted = true;
    this.video.playsInline = true;
    this.coachSnapG = this.coachSnap.getContext('2d')!;
    this.portrait.decoding = 'async';
    this.setCoach(stage.coach);
  }

  setCoach(c: RecordingStage['coach']) {
    this.coachName = c.name;
    if (this.portraitFor !== c.avatar) {
      this.portraitFor = c.avatar;
      this.portrait.src = AVATAR_PORTRAITS[c.avatar];
    }
    if (c.present && !this.coachPresent) {
      this.coachSince = performance.now();
      this.coachFramesThisPresence = 0;
    }
    this.coachPresent = c.present;
  }

  start() {
    setAvatarFrameTap(this.onAvatarFrame);
    setAvatarFrameTap(this.onCoachFrame, 'coach');
    this.draw();
    this.timer = window.setInterval(() => this.draw(), 1000 / RECORDER_TUNING.fps);
  }

  stop() {
    clearInterval(this.timer);
    setAvatarFrameTap(null);
    setAvatarFrameTap(null, 'coach');
    this.video.pause();
    this.video.srcObject = null;
  }

  setMedia(stream: MediaStream | null, camOn: boolean) {
    this.camOn = camOn;
    const track = stream?.getVideoTracks()[0] ?? null;
    if (track === this.videoTrack) return;
    this.videoTrack = track;
    this.video.srcObject = track ? new MediaStream([track]) : null;
    if (track) void this.video.play().catch(() => {});
  }

  /** Logo depois do render do avatar: copia o quadro (encaixado no quadro da gravação, sem cortar). */
  private onAvatarFrame = (gl: HTMLCanvasElement) => {
    if (!gl.width || !gl.height) return;
    const scale = Math.min(TILE.w / gl.width, TILE.h / gl.height);
    const w = Math.round(gl.width * scale);
    const h = Math.round(gl.height * scale);
    if (this.snap.width !== w || this.snap.height !== h) {
      this.snap.width = w;
      this.snap.height = h;
    } else this.snapG.clearRect(0, 0, w, h);
    this.snapG.drawImage(gl, 0, 0, w, h);
    this.hasAvatar = true;
    this.avatarFrames++;
  };

  /** Quadro do rig do coach: a cópia tem o tamanho da caixa (a caixa é pequena e fixa). */
  private onCoachFrame = (gl: HTMLCanvasElement) => {
    if (!gl.width || !gl.height) return;
    const box = STAGE.coach;
    const scale = Math.min(1, Math.max(box.w / gl.width, box.h / gl.height));
    const w = Math.round(gl.width * scale);
    const h = Math.round(gl.height * scale);
    if (this.coachSnap.width !== w || this.coachSnap.height !== h) {
      this.coachSnap.width = w;
      this.coachSnap.height = h;
    } else this.coachSnapG.clearRect(0, 0, w, h);
    this.coachSnapG.drawImage(gl, 0, 0, w, h);
    this.hasCoachFrame = true;
    this.coachFrames++;
    if (this.coachPresent) this.coachFramesThisPresence++;
  };

  private pill(text: string, x: number, y: number, px: number, anchorBottom = false) {
    const g = this.g;
    g.font = `500 ${px}px ${FONT}`;
    const padX = px * 0.75;
    const h = px * 1.9;
    const w = g.measureText(text).width + padX * 2;
    const top = anchorBottom ? y - h : y;
    g.fillStyle = C.tag;
    g.beginPath();
    g.roundRect(x, top, w, h, h / 2);
    g.fill();
    g.fillStyle = '#fff';
    g.textBaseline = 'middle';
    g.textAlign = 'left';
    g.fillText(text, x + padX, top + h / 2 + 1);
  }

  draw() {
    const t0 = performance.now();
    const g = this.g;
    const iv = getInterview();
    const coachPresent = this.coachPresent && !finishedState(iv.state);
    const L = recordingLayout(coachPresent, W, H);
    const T = L.interviewer;
    // Sem a caixa própria do coach (gravação antiga da tela), o anel de quem entrevista fica âmbar no modo coach.
    const coachRing = !coachPresent && iv.mode === 'coach' && !finishedState(iv.state);
    const name = stage.interviewer;

    g.fillStyle = C.night;
    g.fillRect(0, 0, W, H);

    // Quadro de quem entrevista.
    g.save();
    g.beginPath();
    g.roundRect(T.x, T.y, T.w, T.h, T.r);
    g.clip();
    g.fillStyle = this.glow;
    g.fillRect(T.x, T.y, T.w, T.h);
    if (this.hasAvatar) {
      const d = fitRect(this.snap.width, this.snap.height, T, 'contain');
      g.drawImage(this.snap, d.x, d.y, d.w, d.h);
    } else {
      // Sem avatar 3D (carregando ou indisponível): as iniciais e o nome, como na chamada.
      const k = Math.min(1, T.h / TILE.h + 0.15);
      const cx = T.x + T.w / 2;
      const cy = T.y + T.h / 2 - 24 * k;
      g.fillStyle = C.avatarBg;
      g.beginPath();
      g.arc(cx, cy, 96 * k, 0, Math.PI * 2);
      g.fill();
      g.fillStyle = '#fff';
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.font = `800 ${Math.round(44 * k)}px ${FONT}`;
      g.fillText(initials(name), cx, cy + 2);
      g.font = `700 ${Math.round(26 * k)}px ${FONT}`;
      g.fillStyle = C.text;
      g.fillText(name, cx, cy + (96 + 40) * k);
    }
    g.restore();

    // Anel da cor do modo (verde-azulado na entrevista; âmbar fica com o coach).
    this.ring(T, coachRing ? C.amber : C.teal);
    if (this.hasAvatar) this.pill(name, T.x + 22, T.y + 22, 19);

    // Caixa do coach, na faixa de baixo, só enquanto ele está na chamada.
    if (L.coach) this.drawCoach(L.coach);
    else this.coachDrawn = null;

    // Sua imagem no canto de cima (espelhada, como na chamada).
    const S = L.self;
    const sx = S.x;
    const sy = S.y;
    g.save();
    g.shadowColor = 'rgba(0, 0, 0, 0.45)';
    g.shadowBlur = 24;
    g.shadowOffsetY = 8;
    g.fillStyle = C.night2;
    g.beginPath();
    g.roundRect(sx, sy, S.w, S.h, S.r);
    g.fill();
    g.restore();
    g.save();
    g.beginPath();
    g.roundRect(sx, sy, S.w, S.h, S.r);
    g.clip();
    const v = this.video;
    const hasVideo = this.camOn && !!this.videoTrack && v.readyState >= 2 && v.videoWidth > 0;
    if (hasVideo) {
      const s = Math.max(S.w / v.videoWidth, S.h / v.videoHeight);
      const cw = S.w / s;
      const ch = S.h / s;
      g.translate(sx + S.w, sy);
      g.scale(-1, 1);
      g.drawImage(v, (v.videoWidth - cw) / 2, (v.videoHeight - ch) / 2, cw, ch, 0, 0, S.w, S.h);
    } else {
      const cx = sx + S.w / 2;
      const cy = sy + S.h / 2 - 6;
      g.fillStyle = C.avatarBg;
      g.beginPath();
      g.arc(cx, cy, 34, 0, Math.PI * 2);
      g.fill();
      g.fillStyle = '#fff';
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.font = `700 16px ${FONT}`;
      g.fillText('Você', cx, cy + 1);
    }
    g.restore();
    // Sem câmera o círculo já diz "Você": a etiqueta só aparece sobre a imagem.
    if (hasVideo) this.pill('Você', sx + 10, sy + S.h - 10, 15, true);

    this.frames++;
    this.drawMsAvg = this.drawMsAvg * 0.95 + (performance.now() - t0) * 0.05;
  }

  private ring(r: Rect, color: string) {
    const g = this.g;
    g.strokeStyle = color;
    g.lineWidth = 3;
    g.beginPath();
    g.roundRect(r.x + 1.5, r.y + 1.5, r.w - 3, r.h - 3, r.r - 1.5);
    g.stroke();
  }

  /** O coach: quadro vivo do rig dele ou o retrato, anel âmbar e o nome. */
  private drawCoach(B: Rect) {
    const g = this.g;
    g.save();
    g.shadowColor = 'rgba(0, 0, 0, 0.45)';
    g.shadowBlur = 24;
    g.shadowOffsetY = 8;
    g.fillStyle = C.night2;
    g.beginPath();
    g.roundRect(B.x, B.y, B.w, B.h, B.r);
    g.fill();
    g.restore();
    g.save();
    g.beginPath();
    g.roundRect(B.x, B.y, B.w, B.h, B.r);
    g.clip();
    g.fillStyle = this.glow;
    g.fillRect(B.x, B.y, B.w, B.h);
    const source = coachImageSource({
      framesThisPresence: this.coachFramesThisPresence,
      hasAnyFrame: this.hasCoachFrame,
      msSincePresent: performance.now() - this.coachSince,
    });
    const p = this.portrait;
    if (source === 'live') {
      const d = fitRect(this.coachSnap.width, this.coachSnap.height, B, 'cover');
      g.drawImage(this.coachSnap, d.x, d.y, d.w, d.h);
      this.coachDrawn = 'live';
    } else if (p.complete && p.naturalWidth > 0) {
      const d = fitRect(p.naturalWidth, p.naturalHeight, B, 'cover');
      g.drawImage(p, d.x, d.y, d.w, d.h);
      this.coachDrawn = 'portrait';
    } else {
      const cx = B.x + B.w / 2;
      const cy = B.y + B.h / 2 - 6;
      g.fillStyle = C.avatarBg;
      g.beginPath();
      g.arc(cx, cy, 44, 0, Math.PI * 2);
      g.fill();
      g.fillStyle = '#fff';
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.font = `800 26px ${FONT}`;
      g.fillText(initials(this.coachName), cx, cy + 1);
      this.coachDrawn = 'initials';
    }
    g.restore();
    this.ring(B, C.amber);
    this.pill(`${this.coachName} · Coach`, B.x + 12, B.y + B.h - 12, 15, true);
  }
}

// ---------------------------------------------------------------------------
// Áudio: voz da entrevistadora + o que o VAD recebe, só para a gravação.

class Mixer {
  readonly dest: MediaStreamAudioDestinationNode;
  private readonly sarah: GainNode;
  private readonly context: AudioContext;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private micStream: MediaStream | null = null;

  constructor() {
    const { context, node } = sarahOutput();
    this.context = context;
    this.sarah = node;
    this.dest = context.createMediaStreamDestination();
    node.connect(this.dest);
    this.syncMic();
  }

  get micConnected(): boolean {
    return this.micSource !== null;
  }

  /** Religa se o stream do aluno mudou (outro microfone, injeção ligada em dev). */
  syncMic() {
    const s = studentInputStream();
    if (s === this.micStream) return;
    this.micSource?.disconnect();
    this.micSource = null;
    this.micStream = s;
    if (s && s.getAudioTracks().length) {
      this.micSource = this.context.createMediaStreamSource(s);
      this.micSource.connect(this.dest);
    }
  }

  dispose() {
    try {
      this.sarah.disconnect(this.dest);
    } catch {
      // já desligado
    }
    this.micSource?.disconnect();
    this.micSource = null;
  }
}

// ---------------------------------------------------------------------------
// Uma gravação.

interface PendingSarah extends RecordingCue {
  startCtx: number;
  endCtx: number;
}

interface Session {
  recId: string;
  sessionId: string | null;
  compositor: Compositor | null;
  mixer: Mixer | null;
  recorder: MediaRecorder | null;
  videoTrack: MediaStreamTrack | null;
  /** Limite de duração do vídeo desta chamada (do `begin`); null = o servidor não informou. */
  maxVideoMs: number | null;
  maxVideoMinutes: number | null;
  /** Quanto de vídeo foi gravado até o corte no limite (null = o vídeo não foi cortado). */
  videoMs: number | null;
  /** O corte no limite em andamento: resolve quando o último pedaço já entrou na fila. */
  videoCut: Promise<void> | null;
  limitTimer: number;
  ctxStart: number;
  perfStart: number;
  seq: number;
  bytes: number;
  queue: Promise<void>;
  pendingSarah: PendingSarah[];
  /** Última fala ouvida pelo VAD, à espera do turno do aluno na transcrição. */
  pendingStudent: { text: string; startMs: number; endMs: number } | null;
  turnsSeen: number;
  cuesSent: number;
  timer: number;
  unsubTiming: () => void;
  stopping: boolean;
  failed: boolean;
  endScheduled: boolean;
}

let active: Session | null = null;
const startedFor = new Set<string>();
let op: Promise<void> = Promise.resolve();

function queueOp(fn: () => Promise<void>): Promise<void> {
  op = op.then(fn).catch((e) => log(`erro: ${String(e)}`));
  return op;
}

function enqueue(s: Session, fn: () => Promise<void> | void) {
  s.queue = s.queue.then(fn).catch((e) => log(`fila: ${String(e)}`));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function sendCue(s: Session, cue: RecordingCue) {
  window.api.recording.cue(s.recId, cue);
  s.cuesSent++;
}

function onTiming(s: Session, t: VoiceTiming) {
  if (s.stopping) return;
  const ms = (sec: number) => Math.max(0, Math.round((sec - s.ctxStart) * 1000));
  if (t.kind === 'sarah') {
    const index = getInterview().transcript.indexOf(t.turn);
    s.pendingSarah.push({
      turn: s.sessionId && index >= 0 ? index : null,
      role: 'interviewer',
      mode: t.turn.mode,
      text: t.text,
      startMs: ms(t.start),
      endMs: ms(t.end),
      startCtx: t.start,
      endCtx: t.end,
    });
  } else if (t.kind === 'cut') {
    // Fala interrompida: o que não tocou sai, o que tocava termina ali.
    s.pendingSarah = s.pendingSarah
      .filter((c) => c.startCtx < t.at)
      .map((c) => (c.endCtx > t.at ? { ...c, endCtx: t.at, endMs: ms(t.at) } : c));
  } else {
    const cue = { text: t.text, startMs: ms(t.start), endMs: ms(t.end) };
    if (!s.sessionId) sendCue(s, { turn: null, role: 'student', mode: 'interview', ...cue });
    else s.pendingStudent = cue;
  }
}

/** Manda as frases da entrevistadora que já terminaram de tocar (as interrompidas já foram cortadas). */
function flushSarah(s: Session, all = false) {
  const now = sarahOutput().context.currentTime;
  const keep: PendingSarah[] = [];
  for (const c of s.pendingSarah) {
    if (c.endCtx <= now || (all && c.startCtx < now)) {
      const { startCtx: _a, endCtx, ...cue } = c;
      if (endCtx > now) cue.endMs = Math.max(cue.startMs, Math.round((now - s.ctxStart) * 1000));
      sendCue(s, cue);
    } else if (!all) keep.push(c);
  }
  s.pendingSarah = keep;
}

/** Nova fala do aluno na transcrição: recebe o intervalo do VAD (se ele veio da voz). */
function assignStudentCues(iv: InterviewView) {
  const s = active;
  if (!s || !s.sessionId || iv.sessionId !== s.sessionId) return;
  for (let i = s.turnsSeen; i < iv.transcript.length; i++) {
    const t = iv.transcript[i];
    if (t.role !== 'student' || !s.pendingStudent) continue;
    const c = s.pendingStudent;
    s.pendingStudent = null;
    // Fala ouvida há muito tempo (o envio falhou e ele digitou depois): não serve.
    const nowMs = (sarahOutput().context.currentTime - s.ctxStart) * 1000;
    if (nowMs - c.endMs < 20_000) sendCue(s, { turn: i, role: 'student', mode: t.mode, ...c });
  }
  s.turnsSeen = iv.transcript.length;
}

function markStart(s: Session) {
  s.ctxStart = sarahOutput().context.currentTime;
  s.perfStart = performance.now();
  const epoch = Date.now();
  window.api.recording.started(s.recId, epoch);
  return epoch;
}

/**
 * O vídeo chegou ao limite de duração desta chamada: para só o MediaRecorder (o último pedaço vai
 * para a fila antes do evento `stop`), avisa o servidor e solta o compositor. A sessão continua viva:
 * os tempos das falas seguem e o `stop` da gravação só vai no fim da chamada.
 */
function endVideoAtLimit(s: Session, why: string) {
  const rec = s.recorder;
  if (!rec || s.videoMs !== null || s.stopping || s.failed) return;
  const videoMs = performance.now() - s.perfStart;
  s.videoMs = videoMs;
  clearTimeout(s.limitTimer);
  log(`o vídeo parou no limite (${why}) aos ${(videoMs / 1000).toFixed(1)} s; a chamada segue`);
  s.videoCut = new Promise<void>((resolve) => {
    const release = () => {
      enqueue(s, () => window.api.recording.videoLimitReached(s.recId, videoMs));
      s.compositor?.stop();
      s.compositor = null;
      s.mixer?.dispose();
      s.mixer = null;
      s.videoTrack?.stop();
      s.videoTrack = null;
      resolve();
    };
    if (rec.state === 'inactive') release();
    else {
      rec.addEventListener('stop', release, { once: true });
      rec.stop();
    }
  });
  set({ phase: 'transcript', videoLimitMinutes: s.maxVideoMinutes });
}

/** Confere o limite pelo relógio (os timers de uma aba escondida atrasam: há mais de um gatilho). */
function checkVideoLimit(s: Session) {
  if (s.maxVideoMs === null || s.videoMs !== null || !s.recorder || s.recorder.state === 'inactive') return;
  if (performance.now() - s.perfStart >= s.maxVideoMs) endVideoAtLimit(s, 'relógio');
}

async function begin(sessionId: string | null): Promise<void> {
  // O que este navegador consegue gravar. Se a chamada é gravada, quem diz é o servidor (a opção do aluno).
  const supported = typeof MediaRecorder !== 'undefined';
  const mimeType = supported ? (MIME_CANDIDATES.find((m) => MediaRecorder.isTypeSupported(m)) ?? null) : null;
  set({ phase: 'starting', error: null, bytesSent: 0, mimeType: null, startedAt: null, videoLimitMinutes: null });

  const { context } = sarahOutput();
  await context.resume().catch(() => {});
  let res: RecordingBeginResult;
  try {
    res = await window.api.recording.begin({ sessionId, record: mimeType !== null, mimeType });
  } catch (e) {
    res = { ok: false, error: cleanError(e) };
  }
  if (!res.ok || !res.recId) {
    log(`não começou: ${res.error ?? '?'}`);
    set({ phase: 'error', error: res.error ?? 'Não foi possível começar a gravação.' });
    return;
  }
  const record = res.record === true && mimeType !== null;
  // A resposta do servidor é a leitura mais nova da opção do aluno.
  if (mimeType !== null && userSettings) setUserSettings({ ...userSettings, recordVideo: res.record === true });
  if (record) set({ mimeType });
  const maxVideoMs = typeof res.maxVideoMs === 'number' && res.maxVideoMs > 0 ? res.maxVideoMs : null;

  const s: Session = {
    recId: res.recId,
    sessionId,
    compositor: null,
    mixer: null,
    recorder: null,
    videoTrack: null,
    maxVideoMs,
    maxVideoMinutes: maxVideoMs === null ? null : (res.maxVideoMinutes ?? Math.round(maxVideoMs / 60_000)),
    videoMs: null,
    videoCut: null,
    limitTimer: 0,
    ctxStart: context.currentTime,
    perfStart: performance.now(),
    seq: 0,
    bytes: 0,
    queue: Promise.resolve(),
    pendingSarah: [],
    pendingStudent: null,
    turnsSeen: sessionId ? getInterview().transcript.length : 0,
    cuesSent: 0,
    timer: 0,
    unsubTiming: () => {},
    stopping: false,
    failed: false,
    endScheduled: false,
  };
  active = s;
  s.unsubTiming = onVoiceTiming((t) => onTiming(s, t));

  if (record && mimeType) {
    try {
      const comp = new Compositor();
      comp.setMedia(mediaStream, cameraOn);
      comp.start();
      s.compositor = comp;
      const mixer = new Mixer();
      s.mixer = mixer;
      const video = comp.canvas.captureStream(RECORDER_TUNING.fps).getVideoTracks()[0];
      s.videoTrack = video;
      const rec = new MediaRecorder(new MediaStream([video, ...mixer.dest.stream.getAudioTracks()]), {
        mimeType,
        videoBitsPerSecond: RECORDER_TUNING.videoBitsPerSecond,
        audioBitsPerSecond: RECORDER_TUNING.audioBitsPerSecond,
      });
      s.recorder = rec;
      rec.ondataavailable = (e) => {
        if (!e.data.size) return;
        enqueue(s, async () => {
          const buf = new Uint8Array(await e.data.arrayBuffer());
          window.api.recording.chunk(s.recId, s.seq++, buf);
          s.bytes += buf.byteLength;
          set({ bytesSent: s.bytes });
        });
        checkVideoLimit(s);
      };
      rec.onstart = () => {
        const epoch = markStart(s);
        log(`gravando (${mimeType})`);
        set({ phase: 'recording', startedAt: epoch });
        if (s.maxVideoMs !== null) s.limitTimer = window.setTimeout(() => checkVideoLimit(s), s.maxVideoMs);
      };
      rec.onerror = (ev) => {
        log(`MediaRecorder: ${String((ev as unknown as { error?: unknown }).error ?? 'erro')}`);
        s.failed = true;
        set({ phase: 'error', error: 'A gravação parou por um erro.' });
        void queueOp(() => stopActive('erro do MediaRecorder'));
      };
      rec.start(RECORDER_TUNING.timesliceMs);
    } catch (e) {
      // Sem vídeo, a transcrição ainda sai no fim (o servidor marca a gravação com erro).
      log(`MediaRecorder não começou: ${String(e)}`);
      s.compositor?.stop();
      s.compositor = null;
      s.mixer?.dispose();
      s.mixer = null;
      s.recorder = null;
      s.failed = true;
      markStart(s);
      set({ phase: 'error', error: 'Não foi possível começar a gravação.' });
    }
  } else {
    const epoch = markStart(s);
    set({ phase: 'transcript', startedAt: epoch });
  }

  s.timer = window.setInterval(() => {
    flushSarah(s);
    s.mixer?.syncMic();
    checkVideoLimit(s);
  }, 500);
  checkEnd();
}

async function stopActive(why: string): Promise<void> {
  const s = active;
  if (!s || s.stopping) return;
  s.stopping = true;
  if (!s.failed) set({ phase: 'stopping' });
  clearInterval(s.timer);
  clearTimeout(s.limitTimer);
  flushSarah(s, true);
  s.unsubTiming();
  // Corte no limite ainda terminando: o último pedaço do vídeo entra na fila antes do `stop`.
  if (s.videoCut) await s.videoCut;
  const rec = s.recorder;
  if (rec && rec.state !== 'inactive') {
    // O último dataavailable vem antes do evento stop; a fila manda os pedaços em ordem.
    await new Promise<void>((resolve) => {
      rec.addEventListener('stop', () => resolve(), { once: true });
      rec.stop();
    });
  }
  // A duração é a do vídeo: se ele parou no limite, a do corte (a chamada continuou depois).
  const measured = rec ? (s.videoMs ?? performance.now() - s.perfStart) : null;
  enqueue(s, () => window.api.recording.stop(s.recId, measured));
  await s.queue;
  s.compositor?.stop();
  s.mixer?.dispose();
  s.videoTrack?.stop();
  log(`parou (${why}), ${s.seq} pedaços, ${(s.bytes / 1048576).toFixed(1)} MB, ${s.cuesSent} falas`);
  if (active === s) active = null;
  set(s.failed ? { phase: 'error' } : { phase: 'idle' });
}

async function waitFarewell() {
  const limit = Date.now() + RECORDER_TUNING.farewellMaxMs;
  while (sarahBusy() && Date.now() < limit) await sleep(200);
}

const liveState = (st: InterviewState) => st === 'starting' || st === 'interviewer_turn' || st === 'student_turn';

/** A sessão gravada terminou: para (no fim normal, depois da despedida da entrevistadora). */
function checkEnd() {
  const s = active;
  const iv = getInterview();
  if (!s || s.endScheduled || !s.sessionId || iv.sessionId !== s.sessionId || !iv.endReason) return;
  s.endScheduled = true;
  const reason = iv.endReason;
  void queueOp(async () => {
    if (reason === 'completed') await waitFarewell();
    await sleep(RECORDER_TUNING.tailMs);
    if (active === s) await stopActive(`fim da entrevista (${reason})`);
  });
}

// O servidor recusou um pedaço porque o vídeo passou do limite de duração: para o vídeo aqui também.
window.api.recording.onVideoLimit((recId) => {
  if (active?.recId === recId) endVideoAtLimit(active, 'o servidor fechou o vídeo');
});

subscribeInterview(() => {
  const iv = getInterview();
  assignStudentCues(iv);
  // Sessão nova e viva: começa a gravar (uma vez por sessão, mesmo com o StrictMode).
  if (iv.sessionId && liveState(iv.state) && !startedFor.has(iv.sessionId)) {
    startedFor.add(iv.sessionId);
    const id = iv.sessionId;
    void queueOp(async () => {
      if (active) await stopActive('outra sessão começou');
      await begin(id);
    });
  }
  checkEnd();
});

// ---------------------------------------------------------------------------
// Depuração (só desenvolvimento): estado do gravador e começo/fim manual (IL_NO_INTERVIEW).

if (import.meta.env.DEV) {
  (window as unknown as { __ilRec: unknown }).__ilRec = {
    snapshot: () => ({
      ...view,
      recId: active?.recId ?? null,
      sessionId: active?.sessionId ?? null,
      recorderState: active?.recorder?.state ?? null,
      chunks: active?.seq ?? 0,
      maxVideoMs: active?.maxVideoMs ?? null,
      videoMs: active?.videoMs ?? null,
      frames: active?.compositor?.frames ?? 0,
      avatarFrames: active?.compositor?.avatarFrames ?? 0,
      hasAvatar: active?.compositor?.hasAvatar ?? false,
      coachFrames: active?.compositor?.coachFrames ?? 0,
      coachDrawn: active?.compositor?.coachDrawn ?? null,
      stage,
      drawMsAvg: active?.compositor ? Number(active.compositor.drawMsAvg.toFixed(2)) : null,
      micConnected: active?.mixer?.micConnected ?? false,
      cuesSent: active?.cuesSent ?? 0,
      pendingSarah: active?.pendingSarah.length ?? 0,
      audioState: sarahOutput().context.state,
    }),
    log: () => [...debugLog],
    /** Começa sem entrevista (a pasta de teste é criada pelo servidor, só em dev). */
    start: () => queueOp(async () => {
      if (active) await stopActive('começo manual');
      await begin(getInterview().sessionId);
    }),
    stop: () => queueOp(() => stopActive('fim manual')),
    info: () => window.api.recording.info(),
    /** URL blob: do arquivo gravado (lido pela URL assinada). */
    blobUrl: async () => {
      const bytes = await window.api.recording.devRead();
      return bytes ? URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'video/webm' })) : null;
    },
    /** Bytes do arquivo gravado, para decodeAudioData nos testes. */
    bytes: () => window.api.recording.devRead(),
  };
}
