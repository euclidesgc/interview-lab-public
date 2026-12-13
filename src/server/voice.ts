// Voz no servidor web: o Whisper (whisper-server) ouve o aluno e o Kokoro (processo filho) fala com
// a voz da entrevistadora e, em pt-BR, com a da coach (fonemas do espeak-ng). Os modelos sobem uma
// vez (no primeiro warmup, que a interface pede ao abrir o lobby) e ficam carregados enquanto o
// servidor roda; vários alunos usam os mesmos processos, com fila.
//
// Usa os serviços de src/core/voice (whisper.ts e tts.ts): o filho do
// Kokoro é out/server/kokoroChild.mjs, por child_process.fork com serialization 'advanced' (o PCM
// volta como Float32Array). Nada de áudio ou texto no log.

import { fork } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { InterviewMode, VoiceStatus, VoiceTranscript } from '../shared/types';
import { which } from '../core/which';
import { G2pError } from '../core/voice/ptG2p';
import { ptPhonemeChunks } from '../core/voice/ptPhonemes';
import { cleanForSpeech } from '../shared/speechText';
import { TtsService, type KokoroHost, type SpeakResult, type TtsStats, type TtsVoices } from '../core/voice/tts';
import { MAX_STT_SECONDS, STT_SAMPLE_RATE, WhisperService, type WhisperStats } from '../core/voice/whisper';
import type { ServerConfig } from './config';
import { HttpError } from './http';

export { MAX_STT_SECONDS, STT_SAMPLE_RATE };
/** Maior corpo aceito no /api/voice/transcribe: PCM float32 mono de 16 kHz, até MAX_STT_SECONDS. */
export const MAX_STT_BYTES = MAX_STT_SECONDS * STT_SAMPLE_RATE * 4;

const log = (m: string) => console.log(`[voz] ${m}`);

const BUSY = 'O servidor de voz está ocupado agora. Tente de novo em instantes.';
/** Pedidos de fonemas ao mesmo tempo (cada um roda o espeak-ng). */
const MAX_PHONEME_JOBS = 8;

function kokoroChildPath(): string {
  // O build do servidor põe o filho ao lado do index.mjs.
  return path.join(path.dirname(fileURLToPath(import.meta.url)), 'kokoroChild.mjs');
}

function spawnKokoro(): KokoroHost {
  const child = fork(kokoroChildPath(), [], {
    serialization: 'advanced',
    // O filho nunca escreve texto da conversa; o stderr fica para diagnosticar uma queda.
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    env: process.env,
  });
  log(`processo do Kokoro iniciado (pid ${child.pid ?? '?'})`);
  return {
    postMessage: (msg) => {
      if (child.connected) child.send(msg as never);
    },
    onMessage: (cb) => child.on('message', cb),
    onExit: (cb) => child.once('exit', cb),
    kill: () => void child.kill('SIGKILL'),
  };
}

/** Tempos das últimas transcrições (sem conteúdo), para o /api/health e para escolher o modelo. */
export interface SttMetrics {
  count: number;
  /** Última transcrição: tempo no servidor e duração do áudio. */
  lastMs: number | null;
  lastAudioS: number | null;
  /** Média das últimas 20 transcrições com fala: ms de processamento por segundo de áudio. */
  avgMsPerAudioS: number | null;
  /** Agregados desde a subida do servidor (whisper.ts). */
  total: WhisperStats;
}

export class VoiceService {
  private readonly whisper: WhisperService;
  private readonly tts: TtsService;
  private sttWaiting = 0;
  private ttsWaiting = 0;
  private phonemeJobs = 0;
  private sttCount = 0;
  private sttRecent: { ms: number; audioS: number }[] = [];

  constructor(private readonly config: ServerConfig) {
    const v = config.voice;
    this.whisper = new WhisperService({
      modelPath: v.whisperModel,
      cwd: os.tmpdir(),
      threads: v.whisperThreads,
      audioCtx: v.whisperAudioCtx,
      log,
      resolveBinary: async () => {
        const env = { ...process.env };
        const bin = v.whisperBin.includes('/') ? (existsSync(v.whisperBin) ? v.whisperBin : null) : which(v.whisperBin, env);
        return { bin, env };
      },
      messages: {
        binaryMissing: 'O reconhecimento de voz (whisper-server) não está instalado no servidor.',
        modelMissing: 'O modelo do reconhecimento de voz não foi encontrado no servidor.',
      },
    });
    this.tts = new TtsService({
      modelDir: v.kokoroDir,
      spawnKokoro,
      log,
      modelMissingMessage: 'O modelo da voz (Kokoro) não foi encontrado no servidor.',
    });
  }

  status(): VoiceStatus {
    return {
      stt: this.whisper.state,
      tts: this.tts.state,
      sttError: this.whisper.error,
      ttsError: this.tts.error,
    };
  }

  /** Sobe os dois serviços (idempotente) e devolve o status; nunca rejeita. */
  async warmup(): Promise<VoiceStatus> {
    await Promise.allSettled([this.whisper.warmup(), this.tts.warmup()]);
    return this.status();
  }

  /** PCM float mono 16 kHz → texto. `prompt` sai do bloco atual da entrevista do aluno (sttPrompt.ts). */
  async transcribe(pcm: Float32Array, prompt: string): Promise<VoiceTranscript> {
    if (pcm.length > MAX_STT_SECONDS * STT_SAMPLE_RATE) throw new HttpError(413, 'Fala longa demais para transcrever de uma vez.');
    if (this.sttWaiting >= this.config.voice.maxSttQueue) throw new HttpError(503, BUSY);
    this.sttWaiting++;
    try {
      const r = await this.whisper.transcribe(pcm, prompt);
      const audioS = pcm.length / STT_SAMPLE_RATE;
      if (r.language !== null) {
        // Só tempos e a língua detectada: nunca o texto.
        this.sttCount++;
        this.sttRecent = [...this.sttRecent.slice(-19), { ms: r.ms, audioS }];
        log(`STT ${r.ms} ms para ${audioS.toFixed(1)} s de áudio (${r.language})`);
      }
      return r;
    } finally {
      this.sttWaiting--;
    }
  }

  sttMetrics(): SttMetrics {
    const last = this.sttRecent.at(-1);
    const totalS = this.sttRecent.reduce((n, x) => n + x.audioS, 0);
    const totalMs = this.sttRecent.reduce((n, x) => n + x.ms, 0);
    return {
      count: this.sttCount,
      lastMs: last?.ms ?? null,
      lastAudioS: last ? Math.round(last.audioS * 10) / 10 : null,
      avgMsPerAudioS: totalS > 0 ? Math.round(totalMs / totalS) : null,
      total: this.whisper.stats(),
    };
  }

  ttsMetrics(): TtsStats {
    return this.tts.stats();
  }

  /**
   * Fala de um turno. `voices` vem do avatar da entrevista do aluno (shared/avatars.ts); `speed`, do
   * nível da sessão (só a voz de quem entrevista muda).
   */
  async speak(text: string, mode: InterviewMode, voices: TtsVoices, speed = 1): Promise<SpeakResult> {
    if (this.ttsWaiting >= this.config.voice.maxTtsQueue) throw new HttpError(503, BUSY);
    this.ttsWaiting++;
    try {
      return await this.tts.speak(text, mode, voices, speed);
    } finally {
      this.ttsWaiting--;
    }
  }

  /** Fonemas pt-BR da fala da coach, para o navegador sintetizar (sem passar pela fila do Kokoro). */
  async phonemes(text: string): Promise<string[]> {
    if (this.phonemeJobs >= MAX_PHONEME_JOBS) throw new HttpError(503, BUSY);
    this.phonemeJobs++;
    try {
      return await ptPhonemeChunks(cleanForSpeech(text));
    } catch (e) {
      if (e instanceof G2pError) throw new HttpError(503, e.message);
      throw e;
    } finally {
      this.phonemeJobs--;
    }
  }

  /** Mata o whisper-server e o processo do Kokoro (desligamento do servidor). */
  kill() {
    this.whisper.kill();
    this.tts.kill();
  }
}

/** PCM float (-1..1) → Int16 little-endian (o formato da resposta de /api/voice/speak). */
export function floatToS16le(pcm: Float32Array): Buffer {
  const out = Buffer.allocUnsafe(pcm.length * 2);
  for (let i = 0; i < pcm.length; i++) {
    const s = Math.max(-1, Math.min(1, pcm[i] || 0));
    out.writeInt16LE(Math.round(s < 0 ? s * 0x8000 : s * 0x7fff), i * 2);
  }
  return out;
}

/** Corpo float32 little-endian → Float32Array alinhado (cópia; o Buffer do Node pode estar desalinhado). */
export function bodyToFloat32(buf: Buffer): Float32Array {
  const n = buf.length - (buf.length % 4);
  const out = new Float32Array(n / 4);
  for (let i = 0; i < out.length; i++) out[i] = buf.readFloatLE(i * 4);
  return out;
}
