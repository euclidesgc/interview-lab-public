// Teste do binding do Whisper em WebAssembly, rodando os MESMOS bytes servidos ao navegador (variante
// st, que também tem o ambiente node) com o modelo base-q5_1. Fora do `npm test`: precisa dos artefatos
// do Docker e do modelo (60 MB). Rode:
//
//   npm run voice-assets:whisper -- --models base-q5_1     (uma vez: compila e baixa)
//   npm run test:whisper-wasm
//
// Áudio: trecho do discurso de posse de J. F. Kennedy (domínio público; amostra do whisper.cpp,
// samples/jfk.wav no commit fixado, sem alterações), 11 s, 16 kHz mono 16 bits.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { passesAfterDetection, pickTranscript, transcriptScore } from '../../src/core/voice/sttLanguage.ts';
import {
  createWhisperBinding,
  type WhisperBinding,
  type WhisperContextPtr,
  type WhisperWasmModule,
  type WhisperWasmResult,
  WHISPER_MODELS_REVISION,
  WHISPER_WASM_MODELS,
  WHISPER_WASM_VERSION,
} from '../../src/shared/whisperWasm.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const assets = path.resolve(root, process.env.IL_VOICE_ASSETS_DIR ?? 'models/voice-assets', 'whisper');
const moduleFile = path.join(assets, 'wasm', WHISPER_WASM_VERSION, 'st', 'whisper-wasm.mjs');
const modelFile = path.join(assets, 'models', WHISPER_MODELS_REVISION, WHISPER_WASM_MODELS['base-q5_1'].file);

/** WAV PCM 16 bits mono 16 kHz → Float32Array. */
function readWav(file: string): Float32Array {
  const b = readFileSync(file);
  assert.equal(b.toString('ascii', 0, 4), 'RIFF');
  let off = 12;
  let fmt: { channels: number; rate: number; bits: number } | null = null;
  while (off + 8 <= b.length) {
    const id = b.toString('ascii', off, off + 4);
    const size = b.readUInt32LE(off + 4);
    if (id === 'fmt ') fmt = { channels: b.readUInt16LE(off + 10), rate: b.readUInt32LE(off + 12), bits: b.readUInt16LE(off + 22) };
    if (id === 'data') {
      assert.deepEqual(fmt, { channels: 1, rate: 16000, bits: 16 });
      const n = size / 2;
      const pcm = new Float32Array(n);
      for (let i = 0; i < n; i++) pcm[i] = b.readInt16LE(off + 8 + i * 2) / 32768;
      return pcm;
    }
    off += 8 + size + (size & 1);
  }
  throw new Error('WAV sem bloco data');
}

const words = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

let ww: WhisperBinding;
let ctx: WhisperContextPtr;
const pcm = readWav(path.join(here, 'fixtures/jfk.wav'));

before(async () => {
  for (const f of [moduleFile, modelFile]) {
    if (!existsSync(f)) throw new Error(`falta ${f}: rode "npm run voice-assets:whisper -- --models base-q5_1"`);
  }
  const { default: createWhisperModule } = (await import(pathToFileURL(moduleFile).href)) as {
    default: (o?: object) => Promise<WhisperWasmModule>;
  };
  ww = createWhisperBinding(await createWhisperModule({ print: () => {}, printErr: () => {} }));
  ctx = ww.load(readFileSync(modelFile));
  assert.ok(ctx > 0);
});

function checkShape(r: WhisperWasmResult, language: string, detected: boolean) {
  assert.equal(r.version, WHISPER_WASM_VERSION);
  assert.equal(r.language, language);
  assert.equal(r.detected, detected);
  assert.ok(Math.abs(r.duration - pcm.length / 16000) < 0.01);
  assert.equal(r.threads, 1);
  assert.equal(r.audio_ctx, 768);
  assert.ok(r.segments.length >= 1);
  assert.equal(r.text, r.segments.map((s) => s.text + '\n').join(''));
  let last = 0;
  for (const s of r.segments) {
    assert.equal(typeof s.text, 'string');
    assert.ok(s.start >= last - 0.01 && s.end >= s.start && s.end <= r.duration + 0.5, `tempos ${s.start}–${s.end}`);
    last = s.end;
    assert.ok(typeof s.avg_logprob === 'number' && Number.isFinite(s.avg_logprob) && s.avg_logprob < 0, `avg_logprob ${s.avg_logprob}`);
    assert.ok(s.no_speech_prob === null || (s.no_speech_prob >= 0 && s.no_speech_prob <= 1));
  }
  assert.ok(Number.isFinite(transcriptScore(r.segments)));
}

test('versão, threads e informações do sistema', () => {
  assert.equal(ww.version(), WHISPER_WASM_VERSION);
  assert.equal(ww.maxThreads(), 1); // st
  assert.match(ww.systemInfo(), /WASM_SIMD = 1/);
});

test('idioma automático: detecta inglês e transcreve', () => {
  const r = ww.transcribe(ctx, pcm, { language: 'auto', threads: 4, audioCtx: 768 });
  checkShape(r, 'en', true);
  assert.equal(r.language_full, 'english');
  assert.match(words(r.text), /and so my fellow americans ask not what your country can do for you ask what you can do for your country/);
  assert.deepEqual(passesAfterDetection(r.language), []);
});

test('idioma forçado por chamada + escolha do sttLanguage.ts', () => {
  const en = ww.transcribe(ctx, pcm, { language: 'en', audioCtx: 768 });
  const pt = ww.transcribe(ctx, pcm, { language: 'pt', audioCtx: 768 });
  checkShape(en, 'en', false);
  checkShape(pt, 'pt', false);
  assert.equal(pt.language_full, 'portuguese');
  // Decodificar inglês como "pt" traduz e o modelo confia menos: a lógica do servidor fica com o inglês.
  const candidates = [
    { language: 'en', text: en.text, score: transcriptScore(en.segments) },
    { language: 'pt', text: pt.text, score: transcriptScore(pt.segments) },
  ];
  assert.ok(candidates[0].score > candidates[1].score, `en ${candidates[0].score} × pt ${candidates[1].score}`);
  assert.equal(pickTranscript(candidates, 'pt').language, 'en');
});

test('prompt inicial por chamada muda a grafia', () => {
  const plain = ww.transcribe(ctx, pcm, { language: 'en', audioCtx: 768 });
  const prompted = ww.transcribe(ctx, pcm, { language: 'en', audioCtx: 768, prompt: 'AND SO MY FELLOW AMERICANS, ALL CAPS TRANSCRIPT.' });
  checkShape(prompted, 'en', false);
  assert.equal(words(prompted.text), words(plain.text)); // mesmas palavras
  assert.notEqual(prompted.text, plain.text, 'o prompt não teve efeito');
});

test('erros viram exceção, não JSON inválido', () => {
  assert.throws(() => ww.transcribe(ctx, pcm, { language: 'xx' }), /unknown language/);
  assert.throws(() => ww.transcribe(0, pcm), /no context/);
  assert.throws(() => ww.transcribe(ctx, new Float32Array(0)), /no audio/);
});
