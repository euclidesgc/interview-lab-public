// Monta a pasta de /voice-assets (ver src/server/voiceAssets.ts): o que o navegador baixa do nosso
// próprio domínio para sintetizar voz.
//
//   npm run voice-assets            baixa o Kokoro fp32 (~310 MiB) e copia vozes e runtime do node_modules
//   node scripts/voice-assets.mjs --skip-kokoro   só copia (a imagem Docker baixa o modelo à parte)
//
// Pasta de destino: IL_VOICE_ASSETS_DIR ou models/voice-assets (ignorada pelo git). Tudo é conferido
// por sha256 (o modelo) e idempotente: o que já está certo não é baixado de novo.
// Mantenha KOKORO_REV e KOKORO_FP32_SHA256 iguais aos do Dockerfile.

import { createHash } from 'node:crypto';
import { copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.resolve(root, process.env.IL_VOICE_ASSETS_DIR ?? 'models/voice-assets');
const skipKokoro = process.argv.includes('--skip-kokoro');

const KOKORO_REPO = 'onnx-community/Kokoro-82M-v1.0-ONNX';
const KOKORO_REV = '1939ad2a8e416c0acfeecc08a694d14ef25f2231';
const KOKORO_FILES = {
  'config.json': 'df34b4f930b23447cd4dc410fabfb42eb3f24e803e6c3f97d618fb359380a36f',
  'tokenizer.json': '77a02c8e164413299b4b4c403b14f8e0e1c1b727db4d46a09d6327b861060a34',
  'tokenizer_config.json': 'be1cb066d6ef6b074b3f15e6a6dd21ac88ff3cdaedf325f0aaed686c70f75d20',
  'onnx/model.onnx': '8fbea51ea711f2af382e88c833d9e288c6dc82ce5e98421ea61c058ce21a34cb', // fp32
};
// Vozes que o app usa (src/shared/avatars.ts: Ember/Nova; coach pt-BR: pm_alex e pf_dora).
const VOICES = ['af_heart', 'am_michael', 'pm_alex', 'pf_dora'];
const ORT_FILES = ['ort-wasm-simd-threaded.jsep.mjs', 'ort-wasm-simd-threaded.jsep.wasm'];

const sha256 = (file) =>
  new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(file).on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
const version = (pkg) => JSON.parse(readFileSync(path.join(root, 'node_modules', pkg, 'package.json'), 'utf8')).version;

async function ensureKokoro() {
  const dir = path.join(out, 'kokoro', KOKORO_REV);
  for (const [name, sha] of Object.entries(KOKORO_FILES)) {
    const dest = path.join(dir, name);
    if (existsSync(dest) && (await sha256(dest)) === sha) continue;
    if (skipKokoro) throw new Error(`falta ${dest} (ou o sha256 não confere)`);
    mkdirSync(path.dirname(dest), { recursive: true });
    const url = `https://huggingface.co/${KOKORO_REPO}/resolve/${KOKORO_REV}/${name}`;
    console.log(`baixando ${name} …`);
    const r = await fetch(url);
    if (!r.ok || !r.body) throw new Error(`${url}: HTTP ${r.status}`);
    const tmp = `${dest}.part`;
    await pipeline(Readable.fromWeb(r.body), createWriteStream(tmp));
    if ((await sha256(tmp)) !== sha) {
      rmSync(tmp);
      throw new Error(`${name}: sha256 diferente do esperado`);
    }
    renameSync(tmp, dest);
  }
  console.log(`kokoro/${KOKORO_REV}: ok`);
}

function copyAll(srcDir, destDir, names) {
  mkdirSync(destDir, { recursive: true });
  for (const n of names) {
    const src = path.join(srcDir, n);
    if (!existsSync(src)) throw new Error(`não existe ${src} (rode npm ci)`);
    copyFileSync(src, path.join(destDir, n));
  }
}

await ensureKokoro();
const kv = version('kokoro-js');
copyAll(path.join(root, 'node_modules/kokoro-js/voices'), path.join(out, 'kokoro-voices', kv), VOICES.map((v) => `${v}.bin`));
console.log(`kokoro-voices/${kv}: ${VOICES.join(', ')}`);
const ov = version('onnxruntime-web');
copyAll(path.join(root, 'node_modules/onnxruntime-web/dist'), path.join(out, 'ort', ov), ORT_FILES);
console.log(`ort/${ov}: ${ORT_FILES.join(', ')}`);
console.log(`pronto: ${out} (${statSync(path.join(out, 'kokoro', KOKORO_REV, 'onnx/model.onnx')).size} bytes de modelo)`);
