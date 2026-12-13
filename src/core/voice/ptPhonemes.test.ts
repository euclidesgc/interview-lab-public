// Os ids que o navegador gera a partir dos fonemas da rota são os do servidor: mesmo texto, tokenizador
// do modelo do servidor (models/kokoro) x o que o navegador baixa (/voice-assets/kokoro/<revisão>/).
// Sem o espeak-ng ou sem os modelos o teste é pulado, com o motivo na saída.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { AutoTokenizer, env } from '@huggingface/transformers';
import { KOKORO_REV } from '../../shared/voiceAssetPaths.ts';
import { cleanForSpeech } from '../../shared/speechText.ts';
import { espeakBin } from './ptG2p.ts';
import { ptPhonemeChunks } from './ptPhonemes.ts';

const SERVER_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX';

/** models/ deste checkout ou do checkout principal (num worktree os modelos ficam lá). */
function modelDirs(): string[] {
  const dirs = [path.resolve('models')];
  try {
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim();
    dirs.push(path.join(path.dirname(common), 'models'));
  } catch {
    // sem git
  }
  return dirs;
}
const find = (candidates: (string | undefined)[], file: string) => candidates.find((d) => d && existsSync(path.join(d, file)));

const serverDir = find([process.env.IL_KOKORO_DIR, ...modelDirs().map((d) => path.join(d, 'kokoro'))], `${SERVER_ID}/tokenizer.json`);
const assets = find([process.env.IL_VOICE_ASSETS_DIR, ...modelDirs().map((d) => path.join(d, 'voice-assets'))], `kokoro/${KOKORO_REV}/tokenizer.json`);

let skip: string | false = false;
try {
  execFileSync(espeakBin(), ['--version'], { stdio: 'ignore' });
} catch {
  skip = 'sem espeak-ng';
}
if (!skip && !(serverDir && assets)) skip = `sem o tokenizador ${serverDir ? 'do navegador (npm run voice-assets)' : 'do servidor (models/kokoro)'}`;

const TEXTS = [
  'Sem problema! Vamos com calma.',
  'Você pode começar com "I am interested because...".',
  'Fale do seu projeto em **React** e Node.js, e do deploy no Kubernetes (com CI/CD).',
  'Vamos tentar de novo: why are you interested in this role?',
  Array.from({ length: 30 }, (_, i) => `item ${i} da lista`).join(', ') + '.',
];

async function tokenizer(root: string, id: string) {
  env.allowRemoteModels = false;
  env.allowLocalModels = true;
  env.localModelPath = root;
  return AutoTokenizer.from_pretrained(id);
}
const ids = (t: Awaited<ReturnType<typeof tokenizer>>, phonemes: string) =>
  Array.from(t(phonemes, { truncation: true }).input_ids.data as BigInt64Array, Number);

test('browser and server tokenizers give the same ids for the pt-BR phonemes', { skip }, async () => {
  const server = await tokenizer(serverDir!, SERVER_ID);
  const browser = await tokenizer(path.join(assets!, 'kokoro'), KOKORO_REV);
  for (const text of TEXTS) {
    const chunks = await ptPhonemeChunks(cleanForSpeech(text));
    assert.ok(chunks.length > 0, text);
    for (const phonemes of chunks) {
      // O JSON da rota não muda os fonemas.
      const sent = (JSON.parse(JSON.stringify({ chunks: [phonemes] })) as { chunks: string[] }).chunks[0];
      const got = ids(browser, sent);
      assert.deepEqual(got, ids(server, phonemes), text);
      assert.ok(got.length > 2 && got.length <= 512, `${text}: ${got.length} ids`);
    }
  }
});
