// Ouvir o aluno: whisper-server (whisper.cpp) rodando no servidor, com o modelo carregado o tempo todo.
//
// - Sobe sob demanda (warmup), preso a 127.0.0.1 numa porta livre, e fica vivo enquanto o servidor roda.
// - O warmup também manda um áudio curto: a 1ª inferência é mais lenta (carrega o modelo na
//   memória; no Mac com Metal, compila os shaders).
// - Se o servidor cair, sobe de novo uma vez; na segunda queda o STT fica em erro.
// - Nada de áudio, transcrição ou saída do servidor vai para o log.
// Caminhos e ambiente chegam por `deps` (src/server/voice.ts), para testar no Node.
// Flags e medições: spikes/voice-services.mjs.

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import type { VoiceServiceState } from '../../shared/types';
import { which } from '../which';
import { RunningStat } from '../stats';
import { encodeWav16 } from './wav';
import { decideTranscript, isSilentClip, MAX_STT_SECONDS, STT_SAMPLE_RATE, type SttDecodeResult } from '../../shared/sttTranscript';

// As regras de silêncio, idioma e limpeza do texto ficam em src/shared/sttTranscript.ts: o navegador
// (Whisper em WASM) segue as mesmas. Reexportadas para quem já importava daqui.
export { MAX_STT_SECONDS, normalizeTranscript, STT_SAMPLE_RATE } from '../../shared/sttTranscript';

const READY_TIMEOUT_MS = 60_000;
const REQUEST_TIMEOUT_MS = 30_000;

export const WHISPER_MISSING =
  'O reconhecimento de voz (whisper-server) não está instalado no servidor (veja IL_WHISPER_BIN).';

export interface WhisperDeps {
  /** Caminho absoluto do modelo ggml. */
  modelPath: string;
  /** Pasta de trabalho do servidor (ele cria arquivos temporários relativos a ela). */
  cwd: string;
  threads?: number;
  /**
   * Janela do encoder em quadros (50 por segundo; 0 = a janela inteira de 30 s). O encoder custa o
   * mesmo para qualquer fala até 30 s; com 768 (~15 s) ele leva cerca de metade do tempo e falas mais
   * longas são processadas em mais de uma janela (medido: mesmo texto em 4, 6 e 20 s de fala).
   */
  audioCtx?: number;
  /** Acha o binário. Padrão: `whisper-server` no PATH. */
  resolveBinary?(): Promise<{ bin: string | null; env: NodeJS.ProcessEnv }>;
  /** Log só do ciclo de vida (porta, tempos), nunca de conteúdo. */
  log?(message: string): void;
  /** Mensagens pt-BR quando falta o binário ou o modelo. */
  messages?: { binaryMissing?: string; modelMissing?: string };
}

export interface TranscribeResult {
  /** Texto normalizado. Vazio = o aluno não disse nada (silêncio, ruído ou só artefatos). */
  text: string;
  /** "en", "pt" (ou outro código ISO 639-1, raro); null quando nem chamou o Whisper (silêncio). */
  language: string | null;
  /** Tempo total no servidor, em ms. */
  ms: number;
}

/** Agregados desde a subida do servidor (só números). `audioS`/`processingMs` somam as transcrições que chamaram o Whisper. */
export interface WhisperStats {
  /** Transcrições que chamaram o Whisper (silêncio barrado antes não conta). */
  transcriptions: number;
  /** Quantas precisaram de mais de uma passada (idioma detectado não era o inglês; ver sttLanguage.ts). */
  secondPass: number;
  audioS: number;
  processingMs: number;
  /** Tempo esperando a vez na fila do whisper-server, por transcrição. */
  queueWait: { count: number; avgMs: number | null; maxMs: number | null };
}

interface VerboseJson extends SttDecodeResult {
  error?: string;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => (port ? resolve(port) : reject(new Error('Sem porta livre para o whisper-server.'))));
    });
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function defaultResolveBinary() {
  const env = { ...process.env };
  return { bin: which('whisper-server', env), env };
}

export class WhisperService {
  private _state: VoiceServiceState = 'off';
  private _error: string | null = null;
  private child: ChildProcess | null = null;
  private port = 0;
  private starting: Promise<void> | null = null;
  private deaths = 0;
  private stopped = false;
  /** Fila: o servidor processa um pedido por vez, então mandamos um por vez. */
  private queue: Promise<unknown> = Promise.resolve();
  private transcriptions = 0;
  private secondPasses = 0;
  private audioSeconds = 0;
  private processingMs = 0;
  private readonly queueWait = new RunningStat();
  private readonly log: (m: string) => void;
  private readonly exitHandler = () => this.kill();

  constructor(private readonly deps: WhisperDeps) {
    this.log = deps.log ?? (() => {});
    process.once('exit', this.exitHandler);
  }

  get state(): VoiceServiceState {
    return this._state;
  }

  get error(): string | null {
    return this._error;
  }

  stats(): WhisperStats {
    return {
      transcriptions: this.transcriptions,
      secondPass: this.secondPasses,
      audioS: Math.round(this.audioSeconds * 10) / 10,
      processingMs: Math.round(this.processingMs),
      queueWait: this.queueWait.summary(),
    };
  }

  /** Sobe o servidor e faz a 1ª inferência. Idempotente; rejeita com mensagem pt-BR. */
  warmup(): Promise<void> {
    if (this._state === 'ready') return Promise.resolve();
    if (this._state === 'error') return Promise.reject(new Error(this._error ?? this.deps.messages?.binaryMissing ?? WHISPER_MISSING));
    this.starting ??= this.start().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  /**
   * Transcreve PCM float mono. `prompt` orienta o Whisper (ver sttPrompt.ts).
   * 1ª passada com idioma automático. Se ela não detectar inglês, decodifica também em en (e em pt,
   * quando detectou outra língua) e fica a versão mais confiante: nunca traduz (ver sttLanguage.ts).
   */
  async transcribe(pcm: Float32Array, prompt = '', sampleRate = STT_SAMPLE_RATE): Promise<TranscribeResult> {
    const t0 = performance.now();
    const ms = () => Math.round(performance.now() - t0);
    if (sampleRate !== STT_SAMPLE_RATE) throw new Error(`O áudio para o Whisper precisa ser ${STT_SAMPLE_RATE} Hz.`);
    if (pcm.length > MAX_STT_SECONDS * sampleRate) throw new Error('Fala longa demais para transcrever de uma vez.');
    if (isSilentClip(pcm, sampleRate)) {
      return { text: '', language: null, ms: ms() };
    }

    await this.warmup();
    const wav = encodeWav16(pcm, sampleRate);
    const queuedAt = performance.now();
    const run = this.queue.then(async () => {
      this.queueWait.add(performance.now() - queuedAt);
      const best = await decideTranscript((language) => this.post(wav, prompt, language));
      if (best.passes > 1) this.secondPasses++;
      this.transcriptions++;
      this.audioSeconds += pcm.length / sampleRate;
      this.processingMs += performance.now() - queuedAt;
      return { text: best.text, language: best.language, ms: ms() };
    });
    this.queue = run.catch(() => {});
    return run;
  }

  /** Mata o servidor (before-quit). Depois disso o serviço não sobe de novo. */
  kill() {
    this.stopped = true;
    const c = this.child;
    this.child = null;
    if (c && c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
    process.removeListener('exit', this.exitHandler);
    if (this._state !== 'error') this._state = 'off';
  }

  // --- internos ---------------------------------------------------------------

  private async start(): Promise<void> {
    if (this.stopped) throw new Error('O app está fechando.');
    this._state = 'starting';
    const t0 = performance.now();
    try {
      const { bin, env } = await (this.deps.resolveBinary ?? defaultResolveBinary)();
      if (!bin) throw this.permanent(this.deps.messages?.binaryMissing ?? WHISPER_MISSING);
      if (!existsSync(this.deps.modelPath)) {
        throw this.permanent(
          this.deps.messages?.modelMissing ??
            'Não encontrei o modelo do Whisper (models/whisper/ggml-large-v3-turbo-q5_0.bin). Baixe em huggingface.co/ggerganov/whisper.cpp.',
        );
      }
      await this.spawnServer(bin, env);
      // Áudio curto e baixinho só para compilar os shaders do Metal e carregar tudo na GPU.
      const warm = new Float32Array(STT_SAMPLE_RATE / 2);
      for (let i = 0; i < warm.length; i++) warm[i] = (Math.random() - 0.5) * 0.01;
      await this.post(encodeWav16(warm, STT_SAMPLE_RATE), '', 'en');
      this._state = 'ready';
      this.log(`whisper-server pronto na porta ${this.port} em ${Math.round(performance.now() - t0)} ms`);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      // (permanent() pode ter mudado o estado enquanto esperávamos)
      if ((this._state as VoiceServiceState) !== 'error') {
        // Falha ao subir conta como queda: tenta mais uma vez no próximo pedido.
        this.killChild();
        this.deaths++;
        if (this.deaths > 1) this.permanent(`O whisper-server não conseguiu iniciar: ${message}`);
        else this._state = 'off';
      }
      throw new Error(this._error ?? message);
    }
  }

  private permanent(message: string): Error {
    this._state = 'error';
    this._error = message;
    this.killChild();
    return new Error(message);
  }

  private killChild() {
    const c = this.child;
    this.child = null;
    if (c && c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
  }

  private async spawnServer(bin: string, env: NodeJS.ProcessEnv): Promise<void> {
    this.port = await freePort();
    const args = [
      '--model', this.deps.modelPath,
      '--host', '127.0.0.1',
      '--port', String(this.port),
      '--language', 'auto',
      '--threads', String(this.deps.threads ?? 4),
      '--suppress-nst', // sem tokens de "não fala" ([Music], (applause)...)
      '--no-language-probabilities', // o verbose_json fica ~0,4 s mais rápido; o idioma detectado continua vindo
      ...(this.deps.audioCtx ? ['--audio-ctx', String(this.deps.audioCtx)] : []),
    ];
    const child = spawn(bin, args, { cwd: this.deps.cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    this.child = child;

    // A saída é muito falante e inclui o texto transcrito: lemos tudo para o pipe não encher e
    // guardamos só o fim do stderr enquanto sobe, para explicar uma falha de inicialização.
    let tail = '';
    let booting = true;
    child.stdout?.resume();
    child.stderr?.on('data', (d: Buffer) => {
      if (booting) tail = (tail + d.toString('utf8')).slice(-1500);
    });

    let exited = false;
    child.once('error', () => {
      exited = true;
    });
    child.once('exit', (code, signal) => {
      exited = true;
      if (this.child !== child) return; // morte esperada (kill)
      this.child = null;
      this.log(`whisper-server saiu (código ${code ?? '-'}, sinal ${signal ?? '-'})`);
      // Durante o start() (subindo ou na inferência de aquecimento) quem conta a queda é o catch dele.
      if (this.stopped || this._state === 'error' || booting || this.starting) return;
      this.deaths++;
      if (this.deaths > 1) {
        this.permanent('O whisper-server parou de funcionar. Reinicie o app para voltar a usar a voz.');
      } else {
        this._state = 'off';
        void this.warmup().catch(() => {}); // sobe de novo uma vez, já aquecido
      }
    });

    const deadline = Date.now() + READY_TIMEOUT_MS;
    try {
      while (Date.now() < deadline) {
        if (exited || this.child !== child) {
          const reason = /failed to (load|open)[^\n]*/i.exec(tail)?.[0] ?? 'o processo terminou ao iniciar';
          throw new Error(reason);
        }
        try {
          const res = await fetch(`http://127.0.0.1:${this.port}/health`, { signal: AbortSignal.timeout(1000) });
          if (res.ok) return;
        } catch {
          // ainda subindo
        }
        await sleep(150);
      }
      throw new Error('o servidor não respondeu em 60 segundos');
    } finally {
      booting = false;
      tail = '';
    }
  }

  private async post(wav: Buffer, prompt: string, language: string): Promise<VerboseJson> {
    if (!this.child) throw new Error('O whisper-server não está rodando.');
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'audio.wav');
    form.append('response_format', 'verbose_json');
    form.append('language', language);
    if (prompt) form.append('prompt', prompt);
    let res: Response;
    try {
      res = await fetch(`http://127.0.0.1:${this.port}/inference`, {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (e) {
      const timeout = (e as Error)?.name === 'TimeoutError';
      throw new Error(timeout ? 'O Whisper demorou demais para transcrever.' : 'Não consegui falar com o whisper-server.');
    }
    const body = (await res.json().catch(() => null)) as VerboseJson | null;
    if (!res.ok || !body || body.error) throw new Error('O whisper-server não conseguiu transcrever o áudio.');
    return body;
  }
}
