// Fase 0 — validação do Kokoro TTS (kokoro-js) rodando local no Node.
// Mede: tempo de carga do modelo, tempo de geração por frase e o fator de
// tempo real (RTF = tempo gerando / duração do áudio; < 1 é mais rápido que a fala).
//
// Uso: node spikes/kokoro-tts.mjs

import { KokoroTTS } from 'kokoro-js';
import { env } from '@huggingface/transformers';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
env.cacheDir = path.join(root, 'models', 'kokoro'); // modelo baixado fica dentro do projeto
const outDir = path.join(root, 'spikes', 'out');
mkdirSync(outDir, { recursive: true });

const t0 = performance.now();
const tts = await KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-v1.0-ONNX', {
  dtype: 'q8',
  device: 'cpu',
});
console.log(`modelo carregado em ${((performance.now() - t0) / 1000).toFixed(2)}s`);

const frases = [
  ['af_heart', "Hi! My name is Sarah. Thank you for joining me today."],
  ['af_heart', "Can you tell me a little about yourself and your stack?"],
  ['af_sarah', "That's a great answer. What was your part in the project?"],
  ['am_michael', "Sorry, could you repeat that, please?"],
];

const rows = [];
for (const [i, [voice, text]] of frases.entries()) {
  const t = performance.now();
  const audio = await tts.generate(text, { voice });
  const gen = (performance.now() - t) / 1000;
  const dur = audio.audio.length / audio.sampling_rate;
  const file = path.join(outDir, `kokoro-${i + 1}-${voice}.wav`);
  await audio.save(file);
  rows.push({ voz: voice, geracao_s: +gen.toFixed(2), audio_s: +dur.toFixed(2), rtf: +(gen / dur).toFixed(2), texto: text.slice(0, 40) });
}
console.table(rows);

// Português: o kokoro-js só traz fonemizador de inglês; testamos se aceita a voz pt-BR.
try {
  const audio = await tts.generate('Claro, eu posso ajudar! Pense em dois motivos reais.', { voice: 'pf_dora' });
  await audio.save(path.join(outDir, 'kokoro-pt-pf_dora.wav'));
  console.log('pt-BR (pf_dora): gerado — ouvir para conferir a pronúncia');
} catch (e) {
  console.log(`pt-BR (pf_dora): não suportado no kokoro-js -> ${e.message}`);
}
