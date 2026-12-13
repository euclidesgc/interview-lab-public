// `npm run web:dev`: servidor Node (rebuild + restart a cada mudança) e Vite da interface web juntos.
//
//   servidor: vite build --ssr --watch (out/server/index.mjs) + node --watch, na porta PORT (8787)
//   interface: Vite em http://localhost:5180, com proxy de /api e /mcp para o servidor
//
// `.env.local` (fora do git) é carregado aqui, se existir; o servidor em si nunca lê esse arquivo.
// - Sem LOGIN_URL no ambiente: login de desenvolvimento (IL_DEV_AUTH=1, usuário `dev`) e dados em disco.
// - Com LOGIN_URL: o login é o central da BMJ Tech. `IL_DEV_AUTH=1 npm run dev` liga também o de
//   desenvolvimento.
// - Com DATABASE_URL e as variáveis S3_* (as dos serviços locais saem de `npm run services:env`, com os
//   serviços no ar por `npm run services:start`): os dados vão para o Postgres e os arquivos das sessões
//   para o S3, também com o login de desenvolvimento. Sem elas, tudo continua em disco.
// A chave de API, a URL do banco e a chave do S3 só vão para o processo do servidor (o Vite não as recebe).
// Ctrl+C encerra os três processos. PORT é a porta do servidor Node (8787); a interface fica sempre na 5180.

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const vite = path.join(root, 'node_modules', 'vite', 'bin', 'vite.js');
const serverOut = path.join(root, 'out', 'server', 'index.mjs');
// Modelos da voz: do ambiente ou, se faltarem, a pasta models/ deste checkout ou do checkout principal
// do git (num worktree os modelos ficam só no principal; são lidos de lá, nunca copiados).
function findModelsDir() {
  const dirs = [path.join(root, 'models')];
  try {
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: root, encoding: 'utf8' }).trim();
    dirs.push(path.join(path.dirname(common), 'models'));
  } catch {
    // sem git
  }
  return dirs.find((d) => existsSync(path.join(d, 'kokoro')) && existsSync(path.join(d, 'whisper'))) ?? null;
}
const models = findModelsDir();

const envFile = path.join(root, '.env.local');
if (existsSync(envFile)) {
  try {
    process.loadEnvFile(envFile); // não sobrescreve o que já veio do ambiente
  } catch (e) {
    console.error(`[web:dev] não foi possível ler .env.local: ${e.message}`);
  }
}
const hasPostgres = Boolean(process.env.DATABASE_URL && process.env.S3_ENDPOINT);
if (hasPostgres) console.log('[web:dev] dados no Postgres + S3 do ambiente (se forem os serviços locais: `npm run services:start`).');

const env = {
  ...process.env,
  ...(models && !process.env.IL_WHISPER_MODEL ? { IL_WHISPER_MODEL: path.join(models, 'whisper', 'ggml-large-v3-turbo-q5_0.bin') } : {}),
  ...(models && !process.env.IL_KOKORO_DIR ? { IL_KOKORO_DIR: path.join(models, 'kokoro') } : {}),
  NODE_ENV: process.env.NODE_ENV === 'production' ? 'development' : (process.env.NODE_ENV ?? 'development'),
  IL_DEV_AUTH: process.env.IL_DEV_AUTH ?? (process.env.LOGIN_URL ? '0' : '1'),
  PORT: process.env.PORT ?? '8787',
  IL_PUBLIC_URL: process.env.IL_PUBLIC_URL ?? 'http://localhost:5180',
  VITE_CONFIG_NATIVE_IGNORE_WARNING: 'true',
};

const children = [];
let stopping = false;

function run(name, args, opts = {}) {
  const child = spawn(process.execPath, args, { cwd: root, env: opts.env ?? env, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  const prefix = (chunk) =>
    chunk
      .toString()
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => `[${name}] ${l}`)
      .join('\n');
  child.stdout.on('data', (d) => {
    const out = prefix(d);
    if (out) console.log(out);
    opts.onStdout?.(d.toString());
  });
  child.stderr.on('data', (d) => {
    const out = prefix(d);
    if (out) console.error(out);
  });
  child.on('exit', (code, signal) => {
    if (!stopping) {
      console.error(`[web:dev] ${name} saiu (${signal ?? code}); encerrando o resto.`);
      stop(1);
    }
  });
  return child;
}

function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill('SIGTERM');
  setTimeout(() => {
    for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
    process.exit(code);
  }, 2000).unref();
  Promise.all(children.map((c) => (c.exitCode !== null || c.signalCode !== null ? null : new Promise((r) => c.once('exit', r))))).then(() =>
    process.exit(code),
  );
}
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));

const before = existsSync(serverOut) ? statSync(serverOut).mtimeMs : 0;
let serverStarted = false;
run('build', [vite, 'build', '--config', 'vite.server.config.mts', '--watch', '--mode', 'development'], {
  onStdout: () => {
    if (serverStarted || !existsSync(serverOut) || statSync(serverOut).mtimeMs <= before) return;
    serverStarted = true;
    run('server', ['--watch-path', path.join(root, 'out', 'server'), '--watch-preserve-output', serverOut]);
    // O Vite nunca recebe o segredo do servidor, a URL do banco nem a chave do S3.
    const { IL_SECRET: _secret, DATABASE_URL: _db, S3_ACCESS_KEY_ID: _s3Id, S3_SECRET_ACCESS_KEY: _s3Secret, ...webEnv } = env;
    run('web', [vite, '--config', 'vite.web.config.mts'], { env: webEnv });
  },
});
