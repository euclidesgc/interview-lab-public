// Whisper do navegador em models/voice-assets/whisper (ou IL_VOICE_ASSETS_DIR/whisper), com os mesmos
// bytes da imagem: o .wasm sai do estágio `whisper-wasm` do Dockerfile (precisa de Docker) e os modelos
// vêm do Hugging Face, conferidos pelo sha256 do wasm/whisper/version.json.
//
//   npm run voice-assets:whisper                       compila (se faltar) e baixa small-q5_1 e base-q5_1
//   node scripts/voice-assets-whisper.mjs --rebuild    recompila mesmo que a versão já esteja lá
//   node scripts/voice-assets-whisper.mjs --models base-q5_1      só esses modelos ("" = nenhum)
//
// Idempotente: o que já está certo fica. A 1ª compilação baixa a imagem do emsdk (~3 GB) e leva minutos.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const info = JSON.parse(readFileSync(path.join(root, 'wasm/whisper/version.json'), 'utf8'));
const out = path.join(path.resolve(root, process.env.IL_VOICE_ASSETS_DIR ?? 'models/voice-assets'), 'whisper');
const args = process.argv.slice(2);
const rebuild = args.includes('--rebuild');
const mi = args.indexOf('--models');
const models = mi >= 0 ? (args[mi + 1] ?? '').split(',').filter(Boolean) : Object.keys(info.models.files);

const FILES = ['mt/whisper-wasm.mjs', 'mt/whisper-wasm.wasm', 'st/whisper-wasm.mjs', 'st/whisper-wasm.wasm'];

function run(cmd, argv, opts = {}) {
  const r = spawnSync(cmd, argv, { stdio: opts.capture ? ['ignore', 'pipe', 'inherit'] : 'inherit', cwd: root, encoding: 'utf8' });
  if (r.error) throw new Error(`${cmd}: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`${cmd} ${argv.join(' ')}: saiu com ${r.status}`);
  return r.stdout?.trim() ?? '';
}

const sha256 = (file) =>
  new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(file).on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });

function ensureWasm() {
  const dir = path.join(out, 'wasm', info.version);
  if (!rebuild && FILES.every((f) => existsSync(path.join(dir, f)))) {
    console.log(`whisper/wasm/${info.version}: ok (já existe; --rebuild para compilar de novo)`);
    return;
  }
  const tag = `interview-lab-whisper-wasm:${info.version}`;
  console.log(`compilando o estágio whisper-wasm do Dockerfile (${tag}) …`);
  run('docker', ['build', '--target', 'whisper-wasm', '-t', tag, '.']);
  const id = run('docker', ['create', tag], { capture: true });
  const tmp = `${dir}.part`;
  try {
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(path.dirname(dir), { recursive: true });
    run('docker', ['cp', `${id}:/out/whisper/wasm/${info.version}`, tmp]);
  } finally {
    run('docker', ['rm', id], { capture: true });
  }
  for (const f of FILES) if (!existsSync(path.join(tmp, f))) throw new Error(`a imagem não gerou ${f}`);
  rmSync(dir, { recursive: true, force: true });
  renameSync(tmp, dir);
  console.log(`whisper/wasm/${info.version}: ${FILES.join(', ')}`);
}

async function ensureModel(name) {
  const m = info.models.files[name];
  if (!m) throw new Error(`modelo desconhecido: ${name} (há ${Object.keys(info.models.files).join(', ')})`);
  const dest = path.join(out, 'models', info.models.revision, m.file);
  if (existsSync(dest) && (await sha256(dest)) === m.sha256) {
    console.log(`whisper/models/${info.models.revision}/${m.file}: ok`);
    return;
  }
  mkdirSync(path.dirname(dest), { recursive: true });
  const url = `https://huggingface.co/${info.models.repo}/resolve/${info.models.revision}/${m.file}`;
  console.log(`baixando ${m.file} (${(m.bytes / 1e6).toFixed(0)} MB) …`);
  const r = await fetch(url);
  if (!r.ok || !r.body) throw new Error(`${url}: HTTP ${r.status}`);
  const tmp = `${dest}.part`;
  await pipeline(Readable.fromWeb(r.body), createWriteStream(tmp));
  if ((await sha256(tmp)) !== m.sha256) {
    rmSync(tmp);
    throw new Error(`${m.file}: sha256 diferente do esperado`);
  }
  renameSync(tmp, dest);
  console.log(`whisper/models/${info.models.revision}/${m.file}: ok`);
}

ensureWasm();
for (const name of models) await ensureModel(name);
console.log(`pronto: ${out}`);
