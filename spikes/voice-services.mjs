// Fase 4: validação da voz (whisper-server + Kokoro + Luciana), sem Electron.
//
// Uso: node spikes/voice-services.mjs
//
// Resultados (08/12/2026, MacBook M5, whisper.cpp 1.9.6 do Homebrew):
//
// whisper-server
// - Flags usadas: --model <ggml> --host 127.0.0.1 --port <livre> --language auto --threads 4
//   --suppress-nst --no-language-probabilities. Saúde: GET /health (conexão recusada enquanto
//   sobe, depois 200 {"status":"ok"}).
// - Pedido: POST /inference, multipart com `file` (WAV PCM 16 bits, 16 kHz mono),
//   `response_format`, `language` (auto | en | pt...) e `prompt`. Testados: json e verbose_json
//   (outros formatos e `temperature` só aparecem nas strings do binário). O prompt por pedido
//   funciona (muda pontuação e grafia, ex.: "back-end").
// - verbose_json traz `detected_language` ("english", "portuguese"). Com as probabilidades por
//   língua ligadas ele custa ~0,4 s a mais por pedido (1,34 s contra 0,90 s); com
//   --no-language-probabilities o idioma detectado continua vindo e o pedido fica em ~0,9 s.
// - /health responde 200 em ~0,5 s; o warmup completo (subir + 1ª inferência) leva 0,8–1,6 s com
//   o cache de shaders do Metal já criado (~7 s na primeiríssima vez, medido na Fase 0).
// - Transcrição (áudio de teste do `say`): en 1,0 s, pt 0,94 s, mistura 0,95 s, perfeitas.
//   A frase mista "Como eu falo notice period em inglês? Eu posso começar em duas semanas" saiu
//   certa COM e SEM prompt (no whisper-cli da Fase 0 o termo sumia sem prompt). O prompt com o
//   vocabulário do bloco fica, mas o efeito com áudio sintético é pequeno. Voz real: Fase 4 na UI.
// - O prompt não muda a detecção de idioma (en.wav com prompt em português continua "english").
// - Silêncio puro vira "Thank you." (no_speech_prob = 0, inútil aqui) e ruído vira "." ou frases
//   inventadas. Por isso o app barra silêncio pelo RMS antes de chamar o Whisper e tira artefatos;
//   ruído alto que passe do RMS precisa ser barrado pelo VAD (Silero) na interface.
//
// Voz
// - Kokoro (q8, af_heart) num processo filho: carga 0,4–0,6 s; 0,8–2,0 s por frase (2,4 a 5 s de
//   fala), 24 kHz. Ida e volta Kokoro → Whisper: textos iguais; "Lumora Pay" às vezes vira "Lumora Pei".
// - Luciana (`say -v Luciana --data-format=LEF32@24000 -o x.wav -f -`): 0,5–0,7 s por frase, já em
//   24 kHz float. Ida e volta → Whisper: igual (inclusive o "I can start in two weeks" no meio).
// - Atenção: `say -v <voz inexistente>` usa a voz padrão e sai com código 0; o app confere a lista
//   de `say -v '?'` antes.

import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { env } from '@huggingface/transformers';
import { KokoroTTS } from 'kokoro-js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const model = path.join(root, 'models', 'whisper', 'ggml-large-v3-turbo-q5_0.bin');
const out = path.join(root, 'spikes', 'out');

// --- WAV ---------------------------------------------------------------------
function decodeWav(buf) {
  let off = 12, fmt = 0, sr = 0, bits = 0, data = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = Math.min(buf.readUInt32LE(off + 4), buf.length - off - 8);
    if (id === 'fmt ') { fmt = buf.readUInt16LE(off + 8); sr = buf.readUInt32LE(off + 12); bits = buf.readUInt16LE(off + 22); }
    if (id === 'data') data = buf.subarray(off + 8, off + 8 + size);
    off += 8 + size + (size & 1);
  }
  const n = data.length / (bits / 8);
  const pcm = new Float32Array(n);
  for (let i = 0; i < n; i++) pcm[i] = fmt === 3 ? data.readFloatLE(i * 4) : data.readInt16LE(i * 2) / 0x8000;
  return { pcm, sr };
}
function encodeWav16(pcm, sr) {
  const b = Buffer.alloc(44 + pcm.length * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + pcm.length * 2, 4); b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(sr, 24);
  b.writeUInt32LE(sr * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(pcm.length * 2, 40);
  pcm.forEach((s, i) => b.writeInt16LE(Math.round(Math.max(-1, Math.min(1, s)) * 0x7fff), 44 + i * 2));
  return b;
}
function resample(pcm, from, to) {
  const n = Math.floor((pcm.length * to) / from), o = new Float32Array(n);
  for (let i = 0; i < n; i++) { const x = (i * from) / to, j = Math.floor(x), k = x - j; o[i] = (pcm[j] ?? 0) * (1 - k) + (pcm[j + 1] ?? 0) * k; }
  return o;
}

// --- whisper-server ----------------------------------------------------------
const port = await new Promise((r) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const t0 = performance.now();
const server = spawn('whisper-server', ['--model', model, '--host', '127.0.0.1', '--port', String(port), '--language', 'auto',
  '--threads', '4', '--suppress-nst', '--no-language-probabilities'], { cwd: os.tmpdir(), stdio: 'ignore' });
process.on('exit', () => server.kill('SIGKILL'));
for (;;) {
  try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break; } catch {}
  await new Promise((r) => setTimeout(r, 100));
}
const healthMs = performance.now() - t0;

async function transcribe(pcm, prompt = '', language = 'auto') {
  const form = new FormData();
  form.append('file', new Blob([encodeWav16(pcm, 16000)], { type: 'audio/wav' }), 'a.wav');
  form.append('response_format', 'verbose_json');
  form.append('language', language);
  if (prompt) form.append('prompt', prompt);
  const t = performance.now();
  const r = await (await fetch(`http://127.0.0.1:${port}/inference`, { method: 'POST', body: form })).json();
  return { ms: Math.round(performance.now() - t), lang: r.detected_language ?? r.language, text: r.text.replace(/\s+/g, ' ').trim() };
}
const wav16 = (f) => { const { pcm, sr } = decodeWav(readFileSync(path.join(out, f))); return sr === 16000 ? pcm : resample(pcm, sr, 16000); };

const warm = await transcribe(new Float32Array(8000).map(() => (Math.random() - 0.5) * 0.01), '', 'en');
console.log(`whisper-server: /health em ${Math.round(healthMs)} ms, 1ª inferência ${warm.ms} ms`);

const prompt = 'Entrevista de emprego em inglês. O candidato responde em inglês ou em português, às vezes misturando os dois. ' +
  'When could you start? Termos: immediately, next week, in two weeks, notice period, the team, the tech stack.';
const rows = [];
for (const [f, p] of [['en.wav', ''], ['pt.wav', ''], ['mix.wav', ''], ['mix.wav', prompt], ['en.wav', prompt]]) {
  rows.push({ arquivo: f, prompt: p ? 'sim' : 'não', ...(await transcribe(wav16(f), p)) });
}
rows.push({ arquivo: '(silêncio 2 s)', prompt: 'não', ...(await transcribe(new Float32Array(32000))) });

// --- Kokoro → Whisper -------------------------------------------------------
env.allowRemoteModels = false;
env.localModelPath = path.join(root, 'models', 'kokoro');
let t = performance.now();
const tts = await KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-v1.0-ONNX', { dtype: 'q8', device: 'cpu' });
console.log(`Kokoro carregado em ${Math.round(performance.now() - t)} ms`);
for (const s of ['Hi! My name is Sarah Mitchell, from Lumora Pay.', 'Why are you interested in this role?']) {
  t = performance.now();
  const a = await tts.generate(s, { voice: 'af_heart' });
  const gen = Math.round(performance.now() - t);
  rows.push({ arquivo: `kokoro ${gen} ms`, prompt: 'não', ...(await transcribe(resample(a.audio, a.sampling_rate, 16000))) });
}

// --- Luciana → Whisper ------------------------------------------------------
const tmp = path.join(os.tmpdir(), `il-spike-${process.pid}.wav`);
t = performance.now();
execFileSync('say', ['-v', 'Luciana', '--data-format=LEF32@24000', '-o', tmp, '-f', '-'], { input: 'Claro! Você pode dizer: I can start in two weeks.' });
const gen = Math.round(performance.now() - t);
const lu = decodeWav(readFileSync(tmp));
unlinkSync(tmp);
rows.push({ arquivo: `luciana ${gen} ms`, prompt: 'sim', ...(await transcribe(resample(lu.pcm, lu.sr, 16000), prompt)) });

console.table(rows);
server.kill('SIGKILL');
