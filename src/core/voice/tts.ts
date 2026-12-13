// Voz da entrevistadora: o texto vira PCM float, que vai para a interface tocar (e mexer a boca do
// avatar e entrar na gravação). Quem chama nunca toca áudio.
//
// - Modo entrevista (inglês): Kokoro num processo filho (kokoroChild.ts), voz da entrevistadora
//   (af_heart por padrão; a web escolhe pelo avatar).
// - Modo coach (pt-BR): o próprio Kokoro com os fonemas do espeak-ng (ptG2p.ts) e uma voz pt.
// As vozes saem em 24 kHz mono. Nada de texto ou áudio no log.
// O processo filho chega por `deps.spawnKokoro` (child_process.fork no servidor), para testar no Node.

import { existsSync } from 'node:fs';
import path from 'node:path';
import type { InterviewMode, VoiceServiceState } from '../../shared/types';
import { RunningStat } from '../stats';
import { cleanForSpeech } from '../../shared/speechText';

export { cleanForSpeech };

/** Taxa das vozes (o Kokoro gera 24 kHz). */
export const TTS_SAMPLE_RATE = 24_000;
export const KOKORO_VOICE = 'af_heart';
/** Voz pt do Kokoro para a coach quando ninguém escolhe outra. */
export const KOKORO_COACH_VOICE = 'pm_alex';
const LOAD_TIMEOUT_MS = 60_000;
const SPEAK_TIMEOUT_MS = 60_000;

/** Caminho do modelo q8 dentro de models/kokoro (mesmo layout do cache do Hugging Face). */
export const KOKORO_MODEL_FILE = path.join('onnx-community', 'Kokoro-82M-v1.0-ONNX', 'onnx', 'model_quantized.onnx');

/** Canal com o processo filho do Kokoro (child_process.fork no servidor). */
export interface KokoroHost {
  postMessage(msg: unknown): void;
  onMessage(cb: (msg: unknown) => void): void;
  onExit(cb: (code: number | null) => void): void;
  kill(): void;
}

export interface TtsDeps {
  /** Pasta models/kokoro. */
  modelDir: string;
  spawnKokoro(): KokoroHost;
  log?(message: string): void;
  /** Mensagem pt-BR quando falta o modelo. */
  modelMissingMessage?: string;
}

/** Vozes do Kokoro para um pedido (sem elas, af_heart e pm_alex). */
export interface TtsVoices {
  interview?: string;
  coach?: string;
}

export interface SpeakResult {
  /** PCM float (-1..1), mono. */
  pcm: Float32Array;
  sampleRate: number;
  /** Tempo de síntese, em ms. */
  ms: number;
}

/** Agregados da síntese desde a subida do servidor (só números). */
export interface TtsStats {
  /** Sínteses com áudio. */
  syntheses: number;
  /** Segundos de fala gerados. */
  audioS: number;
  /** Tempo de síntese (dentro do Kokoro) somado, em ms. */
  synthMs: number;
  /** ms de síntese por segundo de fala gerada (menos de 1000 = mais rápido que o tempo real); null sem amostras. */
  msPerAudioS: number | null;
  /** Tempo do pedido fora da síntese: fila do Kokoro (um por vez), eventual subida e a entrega da resposta pelo filho. */
  queueWait: { count: number; avgMs: number | null; maxMs: number | null };
}

type ChildMsg =
  | { type: 'loaded'; ms: number }
  | { type: 'load-error'; message: string }
  | { type: 'audio'; id: number; pcm: Float32Array; sampleRate: number; ms: number }
  | { type: 'error'; id: number; message: string; userMessage?: string };

/** Speed accepted by the Kokoro child (a finite number in 0.5..2; anything else is 1). */
export function safeSpeed(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0.5 && v <= 2 ? v : 1;
}

export class TtsService {
  private _state: VoiceServiceState = 'off';
  private _error: string | null = null;
  private host: KokoroHost | null = null;
  private loading: Promise<void> | null = null;
  private deaths = 0;
  private stopped = false;
  private nextId = 1;
  private syntheses = 0;
  private audioSeconds = 0;
  private synthMs = 0;
  private readonly queueWait = new RunningStat();
  private pending = new Map<number, { resolve(r: SpeakResult): void; reject(e: Error): void; timer: NodeJS.Timeout }>();
  private readonly log: (m: string) => void;

  constructor(private readonly deps: TtsDeps) {
    this.log = deps.log ?? (() => {});
  }

  /** Estado do Kokoro (a voz principal). A voz da coach só é testada quando ela fala. */
  get state(): VoiceServiceState {
    return this._state;
  }

  get error(): string | null {
    return this._error;
  }

  /** Carrega o Kokoro no processo filho. Idempotente; rejeita com mensagem pt-BR. */
  warmup(): Promise<void> {
    if (this._state === 'ready' && this.host) return Promise.resolve();
    if (this._state === 'error') return Promise.reject(new Error(this._error ?? 'Voz indisponível.'));
    this.loading ??= this.load().finally(() => {
      this.loading = null;
    });
    return this.loading;
  }

  stats(): TtsStats {
    return {
      syntheses: this.syntheses,
      audioS: Math.round(this.audioSeconds * 10) / 10,
      synthMs: Math.round(this.synthMs),
      msPerAudioS: this.audioSeconds > 0 ? Math.round(this.synthMs / this.audioSeconds) : null,
      queueWait: this.queueWait.summary(),
    };
  }

  /**
   * Sintetiza uma frase ou um texto inteiro (quebrado em frases por dentro). `speed` (entrada do
   * modelo, muda as durações; 1 = normal) vale só para quem entrevista: o coach fica sempre em 1.
   */
  async speak(text: string, mode: InterviewMode, voices: TtsVoices = {}, speed = 1): Promise<SpeakResult> {
    const clean = cleanForSpeech(String(text ?? ''));
    if (!clean) return { pcm: new Float32Array(0), sampleRate: TTS_SAMPLE_RATE, ms: 0 };
    if (mode === 'coach') return this.kokoro(clean, voices.coach ?? KOKORO_COACH_VOICE, 'pt', 1);
    return this.kokoro(clean, voices.interview ?? KOKORO_VOICE, 'en', safeSpeed(speed));
  }

  /** Mata o processo filho (desligamento). Depois disso o serviço não sobe de novo. */
  kill() {
    this.stopped = true;
    this.host?.kill();
    this.host = null;
    this.rejectAll('O app está fechando.');
    if (this._state !== 'error') this._state = 'off';
  }

  // --- Kokoro -----------------------------------------------------------------

  private async load(): Promise<void> {
    if (this.stopped) throw new Error('O app está fechando.');
    if (!existsSync(path.join(this.deps.modelDir, KOKORO_MODEL_FILE))) {
      this._state = 'error';
      this._error = this.deps.modelMissingMessage ?? 'O modelo da voz (Kokoro) não foi encontrado (veja IL_KOKORO_DIR).';
      throw new Error(this._error);
    }
    this._state = 'starting';
    const t0 = performance.now();
    const host = this.deps.spawnKokoro();
    this.host = host;

    const loaded = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('O Kokoro não carregou em 60 segundos.')), LOAD_TIMEOUT_MS);
      host.onMessage((raw) => {
        const msg = raw as ChildMsg;
        if (msg?.type === 'loaded') {
          clearTimeout(timer);
          resolve();
        } else if (msg?.type === 'load-error') {
          clearTimeout(timer);
          reject(new Error(`Não foi possível carregar o Kokoro: ${msg.message}`));
        } else if (msg?.type === 'audio' || msg?.type === 'error') {
          const p = this.pending.get(msg.id);
          if (!p) return;
          this.pending.delete(msg.id);
          clearTimeout(p.timer);
          if (msg.type === 'audio') p.resolve({ pcm: msg.pcm, sampleRate: msg.sampleRate, ms: msg.ms });
          else p.reject(new Error(msg.userMessage ?? 'O Kokoro não conseguiu gerar a fala.'));
        }
      });
      host.onExit((code) => {
        clearTimeout(timer);
        reject(new Error('O processo do Kokoro terminou ao carregar.'));
        if (this.host !== host) return; // morte esperada (kill)
        this.host = null;
        this.log(`processo do Kokoro saiu (código ${code ?? '-'})`);
        this.rejectAll('O processo da voz caiu. Tente de novo.');
        if (this.stopped || this._state === 'error') return;
        this.deaths++;
        if (this.deaths > 1) {
          this._state = 'error';
          this._error = 'A voz da entrevista (Kokoro) parou de funcionar. Reinicie o app.';
        } else {
          this._state = 'off'; // o próximo pedido sobe de novo
        }
      });
    });

    host.postMessage({ type: 'load', modelDir: this.deps.modelDir });
    try {
      await loaded;
    } catch (e) {
      if (this.host === host) {
        this.host = null;
        host.kill();
      }
      // (o estado pode ter mudado no onExit, enquanto esperávamos)
      if ((this._state as VoiceServiceState) !== 'error') {
        this._state = 'error';
        this._error = e instanceof Error ? e.message : String(e);
      }
      throw new Error(this._error ?? 'Voz indisponível.');
    }
    this._state = 'ready';
    this.log(`Kokoro pronto em ${Math.round(performance.now() - t0)} ms`);
  }

  private async kokoro(text: string, voice: string, lang: 'en' | 'pt', speed: number): Promise<SpeakResult> {
    const t0 = performance.now();
    await this.warmup();
    const host = this.host;
    if (!host) throw new Error('A voz da entrevista não está disponível.');
    const id = this.nextId++;
    const r = await this.request(host, id, text, voice, lang, speed);
    // Espera = tempo total menos o tempo de síntese medido pelo próprio filho (fila + subida + IPC).
    this.queueWait.add(Math.max(0, performance.now() - t0 - r.ms));
    if (r.pcm.length > 0) {
      this.syntheses++;
      this.audioSeconds += r.pcm.length / r.sampleRate;
      this.synthMs += r.ms;
    }
    return r;
  }

  private request(host: KokoroHost, id: number, text: string, voice: string, lang: 'en' | 'pt', speed: number): Promise<SpeakResult> {
    return new Promise<SpeakResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('O Kokoro demorou demais para gerar a fala.'));
      }, SPEAK_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      host.postMessage({ type: 'speak', id, text, voice, lang, speed });
    });
  }

  private rejectAll(message: string) {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error(message));
    }
    this.pending.clear();
  }
}
