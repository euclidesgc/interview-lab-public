// Processo filho do Kokoro (voz em inglês da entrevistadora e, na web, a coach em pt-BR).
//
// Roda fora do processo do servidor (child_process.fork com serialization 'advanced'): gerar uma
// frase leva ~1 s de CPU e travaria o resto; e se o onnxruntime (nativo) cair, cai só este processo.
//
// Mensagens recebidas: { type: 'load', modelDir } e { type: 'speak', id, text, voice, lang?, speed? }.
//   speed: entrada do modelo (muda as durações, não é reamostragem); 1 = normal, só 0,5..2.
//   lang 'en' (padrão): o phonemizer do kokoro-js (inglês). lang 'pt': fonemas do espeak-ng
//   (ptG2p.ts) e generate_from_ids com uma voz pt (pf_dora, pm_alex).
// Mensagens enviadas: { type: 'loaded', ms } | { type: 'load-error', message }
//                   | { type: 'audio', id, pcm, sampleRate, ms }
//                   | { type: 'error', id, message, userMessage? } (userMessage: pt-BR, pronta para o aluno).
// Nunca escreve o texto no log.

import { env } from '@huggingface/transformers';
import { KokoroTTS } from 'kokoro-js';
import { G2pError } from './ptG2p';
import { ptPhonemeChunks } from './ptPhonemes';
import { chunkText, joinChunks } from '../../shared/speechText';

type Incoming =
  | { type: 'load'; modelDir: string }
  | { type: 'speak'; id: number; text: string; voice: string; lang?: 'en' | 'pt'; speed?: number };

const MODEL_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX';

// Fork do Node: process.send / 'message'.
// The promise resolves once the message has been written to the IPC pipe. An audio reply (~200 KB)
// fills the pipe and is only flushed while the event loop is free, so `speak` waits for it before
// the chain starts the next synthesis; otherwise every reply in a queue arrives together at the end.
function send(msg: unknown): Promise<void> {
  return new Promise((resolve) => {
    if (!process.send) return resolve();
    process.send(msg, undefined, undefined, () => resolve());
  });
}
function onMessage(cb: (msg: Incoming) => void) {
  process.on('message', (m) => cb(m as Incoming));
}

/** Speed of a request: a finite number in 0.5..2, anything else is 1. */
function validSpeed(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0.5 && v <= 2 ? v : 1;
}

let tts: KokoroTTS | null = null;
let loading: Promise<void> | null = null;
// Uma geração por vez (o ONNX já usa vários núcleos).
let chain: Promise<unknown> = Promise.resolve();

async function load(modelDir: string) {
  const t0 = performance.now();
  // Só arquivos locais: nada de baixar do Hugging Face.
  env.allowRemoteModels = false;
  env.allowLocalModels = true;
  env.localModelPath = modelDir;
  tts = await KokoroTTS.from_pretrained(MODEL_ID, { dtype: 'q8', device: 'cpu' });
  send({ type: 'loaded', ms: Math.round(performance.now() - t0) });
}

async function generatePt(model: KokoroTTS, phonemes: string, voice: string, speed: number) {
  const { input_ids } = model.tokenizer(phonemes, { truncation: true });
  // generate_from_ids não confere a voz na tabela do kokoro-js (que só lista as inglesas); o arquivo
  // voices/<voz>.bin vem no pacote.
  return model.generate_from_ids(input_ids, { voice: voice as 'af_heart', speed });
}

async function speak(id: number, text: string, voice: string, lang: 'en' | 'pt', speed: number) {
  const t0 = performance.now();
  if (!tts) throw new Error('O Kokoro ainda não foi carregado.');
  const parts: Float32Array[] = [];
  let sampleRate = 24_000;
  // pt: os pedaços já vêm em fonemas (o mesmo passo da rota /api/voice/phonemes).
  for (const chunk of lang === 'pt' ? await ptPhonemeChunks(text) : chunkText(text)) {
    const audio = lang === 'pt' ? await generatePt(tts, chunk, voice, speed) : await tts.generate(chunk, { voice: voice as 'af_heart', speed });
    sampleRate = audio.sampling_rate;
    parts.push(audio.audio);
  }
  const pcm = parts.length ? joinChunks(parts, sampleRate) : new Float32Array(0);
  await send({ type: 'audio', id, pcm, sampleRate, ms: Math.round(performance.now() - t0) });
}

onMessage((msg) => {
  if (msg?.type === 'load') {
    loading ??= load(msg.modelDir).catch((e) => {
      loading = null;
      send({ type: 'load-error', message: e instanceof Error ? e.message : String(e) });
    });
  } else if (msg?.type === 'speak') {
    chain = chain
      .then(() => loading)
      .then(() => speak(msg.id, String(msg.text), String(msg.voice), msg.lang === 'pt' ? 'pt' : 'en', validSpeed(msg.speed)))
      .catch((e) =>
        send({
          type: 'error',
          id: msg.id,
          message: e instanceof Error ? e.message : String(e),
          ...(e instanceof G2pError ? { userMessage: e.message } : {}),
        }),
      );
  }
});

// O pai sumiu (caiu ou foi morto sem matar o filho) → sai junto, para não ficar órfão.
process.on('disconnect', () => process.exit(0));
