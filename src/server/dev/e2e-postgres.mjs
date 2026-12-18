// Testes do armazenamento Postgres + S3 contra os serviços de verdade do docker-compose.dev.yml
// (Postgres 17 e Garage). Sem Claude de verdade e sem nada sair da máquina.
//
//   npm run services:start    (uma vez; `npm run services:stop` derruba)
//   npm run test:postgres
//
// - Cada execução cria o próprio banco (`il_test_<aleatório>`) e o próprio bucket
//   (`il-test-<aleatório>`, criado pelo servidor, como em desenvolvimento) e apaga os dois no fim.
// - O servidor construído (out/server/index.mjs) sobe com o login de desenvolvimento e fala com o
//   banco e com o S3 por dois proxies TCP locais: derrubar um proxy é o serviço "fora do ar", e cortar
//   a conexão no meio de um envio grande é o envio interrompido. O teste olha direto no banco e no
//   bucket, sem passar pelos proxies.
// - O isolamento entre usuários é conferido em três níveis: nas classes (dois ids chamando o
//   armazenamento direto; elas vêm de um build à parte de src/server/postgres, feito aqui com a API do
//   Vite), pela API com o login de desenvolvimento (linhas e arquivos de outro usuário plantados) e
//   pela API com o login central falso (fake-login.mjs) e dois alunos da tabela `users`.
// - A gravação em vídeo é uma opção de cada aluno (tabela `user_settings`, desligada por padrão): todo
//   servidor daqui sobe com ela desligada para todo mundo, e quem precisa de vídeo liga antes, pela
//   API, com `setRecordVideo` (sempre chamado pelo nome no próprio teste).
// - O último teste é o ensaio da publicação: o servidor em modo de produção de verdade
//   (NODE_ENV=production, login central falso, banco vazio, bucket já criado), do login à saída.
// - As credenciais dos serviços locais vêm de scripts/dev-services.mjs (arquivo do usuário, fora do
//   repositório), nunca deste arquivo.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  DeleteBucketCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import pg from 'pg';
import { build } from 'vite';
import { devServices } from '../../../scripts/dev-services.mjs';
import { bigWebm, client, recordedCall, sha, sleep, until } from './e2e-helpers.mjs';
import { FakeAgent } from './fake-agent.mjs';
import { createFakeLogin } from './fake-login.mjs';
import { themeApiTests } from './e2e-themes.mjs';
import { contentDraftingTests } from './e2e-content-drafting.mjs';
import { jobsApiTests } from './e2e-jobs.mjs';
import { cvStoriesApiTests } from './e2e-cv-stories.mjs';
import { parse as parseYaml } from 'yaml';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const svc = devServices();
const run = randomBytes(4).toString('hex');
/** Built-in theme ids, in seed order (content/roteiros/*.yaml by file name; the old mock is screening-call). */
const BUILTIN_THEMES = readdirSync(path.join(root, 'content', 'roteiros'))
  .filter((f) => f.endsWith('.yaml'))
  .sort()
  .map((f) => parseYaml(readFileSync(path.join(root, 'content', 'roteiros', f), 'utf8')).id)
  .map((id) => (id === 'mock-rapido-a1' ? 'screening-call' : id));
const dbName = `il_test_${run}`;
const bucket = `il-test-${run}`;
const tmp = mkdtempSync(path.join(os.tmpdir(), 'il-pg-'));
const dataDir = path.join(tmp, 'main');
const T = { poll: 1500 };
const ilSecret = randomBytes(24).toString('hex');
const fixture = readFileSync(path.join(root, 'src', 'server', 'dev', 'fixtures', 'chamada-curta.webm'));

// ---------------------------------------------------------------------------
// Corredor de testes

const results = [];
async function test(name, fn) {
  const t0 = Date.now();
  try {
    const r = await fn();
    if (r && r.skipped) {
      results.push({ name, ok: true, skipped: true });
      console.log(`skip ${name}: ${r.skipped}`);
      return;
    }
    results.push({ name, ok: true, ms: Date.now() - t0 });
    console.log(`ok   ${name} (${Date.now() - t0} ms)`);
  } catch (e) {
    results.push({ name, ok: false, error: e.stack ?? String(e) });
    console.log(`FAIL ${name}\n     ${String(e.stack ?? e).split('\n').slice(0, 8).join('\n     ')}`);
  }
}

// ---------------------------------------------------------------------------
// Proxy TCP: o "cabo" entre o servidor e um serviço

/** `down()` derruba as conexões e recusa as novas; `cutAt` corta a conexão que mandar mais que isso. */
function tcpProxy(targetPort) {
  const socks = new Set();
  const state = { port: 0, isDown: false, cutAt: null, cuts: 0 };
  const server = net.createServer((c) => {
    if (state.isDown) return void c.destroy();
    const u = net.connect(targetPort, '127.0.0.1');
    for (const s of [c, u]) {
      socks.add(s);
      s.on('error', () => {});
      s.on('close', () => {
        socks.delete(s);
        c.destroy();
        u.destroy();
      });
    }
    let sent = 0;
    c.on('data', (d) => {
      sent += d.length;
      if (state.cutAt !== null && sent > state.cutAt) {
        state.cuts++;
        c.destroy();
        u.destroy();
      }
    });
    c.pipe(u);
    u.pipe(c);
  });
  return {
    state,
    get port() {
      return state.port;
    },
    listen: () =>
      new Promise((resolve) =>
        server.listen(0, '127.0.0.1', () => {
          state.port = server.address().port;
          resolve();
        }),
      ),
    down() {
      state.isDown = true;
      for (const s of socks) s.destroy();
    },
    up() {
      state.isDown = false;
    },
    close() {
      for (const s of socks) s.destroy();
      server.close();
    },
  };
}

const pgProxy = tcpProxy(svc.db.port);
const s3Proxy = tcpProxy(svc.s3.port);

// ---------------------------------------------------------------------------
// Acesso direto ao banco e ao bucket (sem os proxies)

const s3 = new S3Client({
  endpoint: svc.s3.endpoint,
  region: svc.s3.region,
  forcePathStyle: true,
  credentials: { accessKeyId: svc.s3.accessKeyId, secretAccessKey: svc.s3.secretAccessKey },
});
let db = null; // pool no banco desta execução (criado depois do CREATE DATABASE)

async function objects(prefix, inBucket = bucket) {
  const out = [];
  let token;
  do {
    const r = await s3.send(new ListObjectsV2Command({ Bucket: inBucket, Prefix: prefix, ContinuationToken: token }));
    for (const o of r.Contents ?? []) out.push({ key: o.Key, size: o.Size });
    token = r.IsTruncated ? r.NextContinuationToken : undefined;
  } while (token);
  return out.sort((a, b) => (a.key < b.key ? -1 : 1));
}
async function object(key) {
  const r = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  return Buffer.from(await r.Body.transformToByteArray());
}
const putObject = (key, body) => s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body }));
async function bucketExists(name) {
  try {
    await s3.send(new HeadBucketCommand({ Bucket: name }));
    return true;
  } catch (e) {
    if (e.$metadata?.httpStatusCode === 404) return false;
    throw e;
  }
}
async function dropBucket(name) {
  if (!(await bucketExists(name))) return;
  const all = await objects('', name);
  for (let i = 0; i < all.length; i += 500) {
    await s3.send(new DeleteObjectsCommand({ Bucket: name, Delete: { Objects: all.slice(i, i + 500).map((o) => ({ Key: o.key })), Quiet: true } }));
  }
  await s3.send(new DeleteBucketCommand({ Bucket: name }));
}
const rows = async (sql, params = []) => (await db.query(sql, params)).rows;
const sessionRow = async (sid, pool = db) => (await pool.query('SELECT * FROM interview_sessions WHERE id = $1', [sid])).rows[0] ?? null;

// ---------------------------------------------------------------------------
// Servidor

const secrets = () => [svc.s3.secretAccessKey, new URL(svc.databaseUrl()).password, ilSecret];
function noSecrets(text, what = 'o log') {
  for (const s of secrets()) assert.equal(text.includes(s), false, `${what} não pode conter credenciais`);
  assert.doesNotMatch(text, /postgres(ql)?:\/\/[^\s/]*@/, `${what} não pode conter a URL do banco`);
}

/** Ambiente do servidor: login de desenvolvimento, banco e bucket desta execução, pelos proxies. */
function serverEnv(extra = {}) {
  return {
    NODE_ENV: 'test',
    IL_DEV_AUTH: '1',
    IL_DATA_DIR: dataDir,
    IL_WEB_DIR: path.join(tmp, 'no-web'),
    IL_SECRET: ilSecret,
    IL_MCP_POLL_MS: String(T.poll),
    IL_REC_END_MS: '600000',
    IL_RATE_AUTH_FAILS: '100000',
    IL_RATE_TOKENS: '100000',
    DATABASE_URL: svc.databaseUrl(dbName, pgProxy.port),
    S3_ENDPOINT: `http://127.0.0.1:${s3Proxy.port}`,
    S3_REGION: svc.s3.region,
    S3_ACCESS_KEY_ID: svc.s3.accessKeyId,
    S3_SECRET_ACCESS_KEY: svc.s3.secretAccessKey,
    S3_BUCKET: bucket,
    ...extra,
  };
}

const running = new Set();
/** Sobe out/server/index.mjs com o ambiente dado (variável com '' não é passada). Devolve { proc, base, log() }. */
async function startServer(env, { timeoutMs = 40_000 } = {}) {
  const clean = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== ''));
  const proc = spawn(process.execPath, ['out/server/index.mjs'], {
    cwd: root,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, PORT: '0', ...clean },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  proc.stdout.setEncoding('utf8');
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (d) => (log += d));
  const srv = { proc, base: '', log: () => log };
  running.add(srv);
  proc.once('exit', () => running.delete(srv));
  srv.base = await new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error(`o servidor não subiu:\n${log}`));
    }, timeoutMs);
    proc.stdout.on('data', (d) => {
      log += d;
      const m = /em http:\/\/([\d.]+):(\d+)/.exec(log);
      if (m) {
        clearTimeout(t);
        resolve(`http://${m[1]}:${m[2]}`);
      }
    });
    proc.on('exit', (c) => {
      clearTimeout(t);
      reject(new Error(`o servidor saiu (${c}):\n${log}`));
    });
  });
  return srv;
}

async function stopServer(s) {
  if (!s || s.proc.exitCode !== null || s.proc.signalCode !== null) return;
  s.proc.kill('SIGTERM');
  await new Promise((r) => s.proc.once('exit', r));
}

const workDir = (data, userId) => path.join(data, 'work', 'users', userId, 'sessions');
const workFolders = (data, userId) => (existsSync(workDir(data, userId)) ? readdirSync(workDir(data, userId)) : []);
const sessionPrefix = (userId, folder) => `users/${userId}/sessions/${folder}/`;

/**
 * Uma pasta de sessão pronta, como o motor e a gravação deixariam (para plantar em disco ou no S3).
 * `video`: Buffer do gravacao.webm, ou null para uma sessão só de transcrição.
 */
function sessionFiles({ sessionId = randomUUID(), marker = 'fala do aluno', video = null, startedAt = new Date(Date.now() - 60_000).toISOString() } = {}) {
  const endedAt = new Date(Date.parse(startedAt) + 42_000).toISOString();
  const files = {
    'session.json': JSON.stringify({
      sessionId,
      roteiroId: 'mock-rapido-a1',
      roteiroTitle: 'Mock rápido',
      startedAt,
      endedAt,
      endReason: 'user_ended',
      studentTurns: 1,
      transcript: [
        { role: 'interviewer', mode: 'interview', text: 'Tell me about yourself.', blockId: 'b1', at: startedAt, notes: 'anotação interna' },
        { role: 'student', mode: 'interview', text: marker, blockId: 'b1', at: endedAt },
      ],
    }),
    'gravacao.json': JSON.stringify({
      recId: sessionId,
      sessionId,
      state: video ? 'ready' : 'off',
      hasVideo: Boolean(video),
      hasVtt: true,
      durationMs: 42_000,
      seekable: Boolean(video),
      error: null,
      transcript: [{ speaker: 'student', text: marker, startMs: 1000, endMs: 2000 }],
      title: 'Mock rápido',
      startedAt,
    }),
    'transcricao.md': `# Mock rápido\n\n**Você:** ${marker}\n`,
    'legendas.vtt': `WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n<v Você>${marker}\n`,
  };
  if (video) files['gravacao.webm'] = video;
  return { sessionId, startedAt, endedAt, files };
}
function writeFolder(dir, files) {
  mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(files)) writeFileSync(path.join(dir, name), body);
}
const stampFolder = (iso) => iso.replace(/[:.]/g, '-');

// ---------------------------------------------------------------------------
// Preparação: serviços no ar, banco da execução, proxies e o build das classes

async function prepare() {
  const hint = '\nOs serviços locais não responderam. Suba com `npm run services:start` e rode de novo.';
  const admin = new pg.Client({ connectionString: svc.databaseUrl(), connectionTimeoutMillis: 4000 });
  try {
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
  } catch (e) {
    throw new Error(`Postgres local: ${e.code ?? e.message}.${hint}`);
  } finally {
    await admin.end().catch(() => {});
  }
  try {
    await s3.send(new HeadBucketCommand({ Bucket: svc.s3.bucket }), { abortSignal: AbortSignal.timeout(4000) });
  } catch (e) {
    throw new Error(`S3 local: ${e.name}.${hint}`);
  }
  db = new pg.Pool({ connectionString: svc.databaseUrl(dbName), max: 4 });
  await pgProxy.listen();
  await s3Proxy.listen();
  await build({
    root,
    configFile: false,
    logLevel: 'error',
    publicDir: false,
    build: {
      ssr: true,
      outDir: 'out/test-postgres',
      emptyOutDir: true,
      target: 'node24',
      minify: false,
      rollupOptions: { input: { postgres: 'src/server/postgres/index.ts', themeContract: 'src/server/dev/themeContract.ts', levelProfileContract: 'src/server/dev/levelProfileContract.ts', studentDocumentsContract: 'src/server/dev/studentDocumentsContract.ts', jobTargetsContract: 'src/server/dev/jobTargetsContract.ts' }, output: { format: 'es', entryFileNames: '[name].mjs', chunkFileNames: 'chunks/[name]-[hash].mjs' } },
    },
  });
  return import(pathToFileURL(path.join(root, 'out', 'test-postgres', 'postgres.mjs')).href);
}

async function dropDatabase(name) {
  const admin = new pg.Client({ connectionString: svc.databaseUrl() });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  } finally {
    await admin.end();
  }
}

let mod;
try {
  mod = await prepare();
} catch (e) {
  console.error(`[test:postgres] ${e.message}`);
  await db?.end().catch(() => {});
  await dropDatabase(dbName).catch(() => {});
  rmSync(tmp, { recursive: true, force: true });
  process.exit(1);
}

/** O armazenamento direto (classes), no banco e no bucket desta execução. */
const closers = [];
function makeStorage({ data = mkdtempSync(path.join(tmp, 'cls-')), viaProxy = false, retryWaitsMs = [], database = dbName } = {}) {
  const logs = [];
  const pool = mod.createPool(svc.databaseUrl(database, viaProxy ? pgProxy.port : svc.db.port), (m) => logs.push(m));
  const files = new mod.S3Files({
    endpoint: viaProxy ? `http://127.0.0.1:${s3Proxy.port}` : svc.s3.endpoint,
    region: svc.s3.region,
    accessKeyId: svc.s3.accessKeyId,
    secretAccessKey: svc.s3.secretAccessKey,
    bucket,
  });
  const dbx = new mod.Db(pool);
  const storage = new mod.PostgresStorage({ db: dbx, files, dataDir: data, log: (m) => logs.push(m), retryWaitsMs });
  closers.push(async () => {
    files.destroy();
    await pool.end().catch(() => {});
  });
  return { storage, users: new mod.PostgresUsers(dbx), pool, files, logs, data };
}
const isStorageError = (e) => {
  assert.equal(e.name, 'StorageError', `esperava StorageError, veio ${e.name}: ${e.message}`);
  assert.ok(e.cause, 'o erro original fica em `cause`');
  noSecrets(`${e.message}`, 'a mensagem do erro');
  assert.equal(/127\.0\.0\.1|localhost/.test(e.message), false, 'a mensagem não leva o endereço do serviço');
  return true;
};

// ---------------------------------------------------------------------------
// A opção "Gravar a chamada em vídeo" (por aluno, desligada por padrão)

const PUBLIC_URL = 'https://interview-lab.bmjtech.test';
const VIDEO_MIME = 'video/webm;codecs=vp9,opus';
const NO_VIDEO_FILES = ['gravacao.json', 'legendas.vtt', 'session.json', 'transcricao.md'];
const VIDEO_FILES = ['gravacao.json', 'gravacao.webm', 'legendas.vtt', 'session.json', 'transcricao.md'];
/** O cabeçalho do vídeo guardado ganha a duração: 11 bytes a mais que o que a interface mandou. */
const DURATION_PATCH = 11;

/**
 * O aluno `who` liga (ou desliga) a opção pela API, como a tela de Configurações faz. É o único jeito
 * de alguém ter vídeo nestes testes: nenhum servidor sobe com a gravação ligada.
 */
async function setRecordVideo(cl, who, on, headers = {}) {
  const r = await cl.call('PUT', '/api/settings', who, { recordVideo: on }, headers);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(r.json, { recordVideo: on, englishLevel: 'A1' });
}
/** As linhas de `user_settings` destes usuários, direto no banco (a data como texto, com os microssegundos). */
const settingsRows = async (userIds, pool = db) =>
  (await pool.query('SELECT user_id, record_video, updated_at::text AS updated_at FROM user_settings WHERE user_id = ANY($1) ORDER BY user_id', [userIds])).rows;
/** Nomes dos arquivos de uma sessão no S3. */
const storedNames = async (prefix) => (await objects(prefix)).map((o) => path.basename(o.key));
/** O vídeo guardado é o que foi mandado, só com a duração escrita no cabeçalho. */
function assertSameVideo(stored, sent, what) {
  assert.equal(stored.length, sent.length + DURATION_PATCH, `${what}: tudo o que chegou + a duração corrigida`);
  assert.ok(sent.length > 128 * 1024, 'vídeo de teste grande o bastante para a comparação valer');
  assert.ok(stored.subarray(64 * 1024 + DURATION_PATCH).equals(sent.subarray(64 * 1024)), `${what}: o corpo do vídeo é o que foi mandado`);
}

/**
 * Uma chamada curta em que a interface PEDE vídeo (`record: true`) e manda os pedaços de qualquer
 * jeito, sem supor o que o servidor decide: devolve a resposta do `begin` e o status de cada pedaço,
 * para o teste conferir se a opção do aluno valeu. `afterBegin({ recId, sid })` roda com a gravação
 * aberta, antes do primeiro pedaço. (Mesmo roteiro do `recordedCall` de e2e-helpers.mjs.)
 *
 * Para os testes do limite de duração: `sendChunks({ cl, recId, token })` toma o lugar do envio imediato
 * dos `pieces` (devolve a lista `{ status, code, error }` de cada pedaço, para o teste controlar o
 * tempo entre eles), `beforeStop({ recId, sid })` roda antes do `stop` e `measuredMs` é o que o `stop` diz.
 */
async function callAskingVideo({ c: cl, token, pieces, mcpToken: given = null, afterBegin = null, sendChunks = null, beforeStop = null, measuredMs = 5200 }) {
  const tok = given ?? (await cl.call('POST', '/api/connector/token', token)).json.token;
  assert.match(tok, /^il_/);
  const start = await cl.call('POST', '/api/interview/start', token, { roteiroId: 'mock-rapido-a1' });
  assert.equal(start.status, 200, JSON.stringify(start.json));
  const sid = start.json.sessionId;
  const agent = new FakeAgent({ url: `${cl.base}/mcp`, token: tok });
  await agent.connect();
  const brief = await agent.turn();
  assert.match(brief, /CALL_STARTED/);
  let pending = agent.turn(agent.replyFor(brief));
  const state = async () => (await cl.call('GET', '/api/interview/current', token)).json?.state;
  await until(async () => (await state()) === 'student_turn', 8000, 'a vez do aluno');
  const begin = (await cl.call('POST', '/api/recording/begin', token, { sessionId: sid, record: true, mimeType: VIDEO_MIME })).json;
  assert.equal(begin.ok, true, JSON.stringify(begin));
  const recId = begin.recId;
  await cl.call('POST', '/api/recording/started', token, { recId, epochMs: Date.now() });
  if (afterBegin) await afterBegin({ recId, sid });
  let chunks = [];
  if (sendChunks) chunks = await sendChunks({ cl, recId, token });
  else {
    for (let i = 0; i < pieces.length; i++) {
      const r = await cl.chunk(recId, i, pieces[i], token);
      const j = await r.json().catch(() => null);
      chunks.push({ status: r.status, code: j?.code ?? null, error: j?.error ?? null });
    }
  }
  await cl.call('POST', '/api/recording/cue', token, { recId, cue: { turn: null, role: 'interviewer', mode: 'interview', text: 'Hi, I am Angela.', startMs: 200, endMs: 1500 } });
  assert.equal((await cl.call('POST', '/api/interview/send', token, { sessionId: sid, text: 'I am a developer with eight years of experience.' })).status, 200);
  const msg = await pending;
  pending = agent.turn(agent.replyFor(msg));
  await until(async () => (await state()) === 'student_turn', 8000, 'a vez do aluno (2)');
  if (beforeStop) await beforeStop({ recId, sid });
  assert.equal((await cl.call('POST', '/api/recording/stop', token, { recId, measuredMs, chunks: pieces.length })).status, 200);
  const info = await until(
    async () => {
      const i = (await cl.call('GET', '/api/recording/info', token)).json;
      return i && i.recId === recId && ['ready', 'error', 'off'].includes(i.state) ? i : null;
    },
    15000,
    'a gravação pronta',
  );
  assert.equal((await cl.call('POST', '/api/interview/end', token, { sessionId: sid })).status, 200);
  await pending.catch(() => {});
  return { sid, recId, begin, chunks, chunkStatus: chunks.map((k) => k.status), info, mcpToken: tok };
}

// ---------------------------------------------------------------------------
// Admin do sistema e limite de duração do vídeo

/** Nos servidores do limite, um "minuto" dura 1 s (IL_TEST_REC_MINUTE_MS) e a folga do servidor é de 400 ms. */
const LIMIT_MINUTE_MS = 1000;
const LIMIT_GRACE_MS = 400;
async function createDatabase(name) {
  const admin = new pg.Client({ connectionString: svc.databaseUrl() });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${name}`);
  } finally {
    await admin.end();
  }
}
/** A linha única de `system_settings` (a data como texto, com os microssegundos). */
const systemRows = async (pool) =>
  (await pool.query('SELECT id, recording_max_minutes, updated_at::text AS updated_at, updated_by FROM system_settings')).rows;
/** Quem é admin na tabela `users`, por e-mail. */
const adminFlags = async (pool) => Object.fromEntries((await pool.query('SELECT email, is_admin FROM users ORDER BY email')).rows.map((r) => [r.email, r.is_admin]));


let srv = null;
let c = null;
let mcpToken = null;
let call1 = null;
let video1 = null;
const restart = async (extra = {}, { wipe = false } = {}) => {
  await stopServer(srv);
  if (wipe) rmSync(dataDir, { recursive: true, force: true });
  srv = await startServer(serverEnv(extra));
  c = client(srv.base);
  return srv;
};

try {
  // -------------------------------------------------------------------------
  await test('recusa de subida: DATABASE_URL sem o S3, S3 sem DATABASE_URL e S3 pela metade', async () => {
    const { DATABASE_URL, S3_ENDPOINT, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, S3_BUCKET, S3_REGION, ...rest } = serverEnv();
    const s3Env = { S3_ENDPOINT, S3_REGION, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, S3_BUCKET };
    const refused = async (env, re) =>
      assert.rejects(startServer(env), (e) => {
        assert.match(e.message, /o servidor saiu \(1\)/);
        assert.match(e.message, re);
        noSecrets(e.message, 'a mensagem de erro');
        return true;
      });
    await refused({ ...rest, DATABASE_URL }, /DATABASE_URL está definida, mas falta o S3/);
    await refused({ ...rest, ...s3Env }, /O S3 está configurado, mas falta o banco: defina também DATABASE_URL/);
    await refused({ ...rest, DATABASE_URL, ...s3Env, S3_BUCKET: '' }, /Configuração do S3 incompleta/);
    await refused({ ...rest, DATABASE_URL, ...s3Env, S3_SECRET_ACCESS_KEY: '' }, /Configuração do S3 incompleta/);
    await refused({ ...rest, ...s3Env, DATABASE_URL: 'mysql://x/y' }, /DATABASE_URL deve ser uma URL postgres/);
    assert.equal((await rows("SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'"))[0].n, 0, 'nenhuma subida recusada tocou no banco');
    assert.equal(await bucketExists(bucket), false);
  });

  // -------------------------------------------------------------------------
  const seedEmail = `Dona.${run}@Example.TEST`;
  await test('subida num banco novo: migrations sob trava, tabelas (com a user_settings vazia: gravação em vídeo desligada para todos), chaves estrangeiras em cascata, bucket criado (fora de produção) e usuários iniciais', async () => {
    srv = await startServer(serverEnv({ SEED_ADMIN_EMAIL: seedEmail, SEED_ADMIN_NAME: 'Dona do Site' }));
    c = client(srv.base);
    assert.match(srv.log(), /\[dados\] Postgres em 127\.0\.0\.1:\d+\/il_test_\w+: migrations aplicadas: 1 \(esquema_inicial\), 2 \(preferencias_do_usuario\), 3 \(admin_e_configuracao_do_sistema\), 4 \(temas_de_entrevista\), 5 \(perfis_de_nivel\), 6 \(contexto_da_sessao\), 7 \(documentos_do_aluno\), 8 \(importacoes_de_conteudo\), 9 \(vagas_alvo\), 10 \(temas_embutidos_oferecidos\)\n/);
    assert.match(srv.log(), new RegExp(`\\[dados\\] conteúdo inicial gravado: ${BUILTIN_THEMES.length} tema\\(s\\) \\(${BUILTIN_THEMES.join(', ')}\\), \\d+ pontos de gramática, \\d+ expressões do kit`));
    assert.match(srv.log(), /\[dados\] cadastrado: usuário de desenvolvimento \(dev\), usuário inicial \(SEED_ADMIN_EMAIL\)/);
    assert.match(srv.log(), new RegExp(`bucket "${bucket}" criado`));
    assert.match(srv.log(), /dados: Postgres \+ S3/);
    assert.match(srv.log(), /\[dados\] gravação em vídeo: por aluno \(opção em Configurações, desligada por padrão\); /);
    assert.doesNotMatch(srv.log(), /gravação em vídeo (ligada|desligada)/, 'não existe mais o liga-desliga do servidor');
    noSecrets(srv.log());
    assert.equal(srv.log().toLowerCase().includes(seedEmail.toLowerCase()), false, 'o e-mail do usuário inicial não vai para o log');
    assert.deepEqual((await c.call('GET', '/api/config')).json, { login: 'dev', devAuth: true }, 'a gravação em vídeo não é mais configuração do servidor');

    const tables = (await rows("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1")).map((r) => r.table_name);
    assert.deepEqual(tables, [
      'builtin_themes_offered',
      'connector_tokens',
      'content_imports',
      'english_level_profiles',
      'grammar_points',
      'interview_sessions',
      'interview_theme_versions',
      'interview_themes',
      'job_targets',
      'practice_companies',
      'profiles',
      'schema_migrations',
      'student_documents',
      'survival_phrases',
      'system_settings',
      'theme_level_packs',
      'user_settings',
      'users',
    ]);
    // Toda tabela de dados do aluno aponta para `users` e some com ele (ON DELETE CASCADE = 'c'); a
    // configuração do sistema e os temas só anotam quem mudou por último (ON DELETE SET NULL = 'n'); as
    // versões e os pacotes de nível somem com o tema.
    const fks = await rows(
      `SELECT conrelid::regclass::text AS t, confrelid::regclass::text AS ref, confdeltype::text AS del
         FROM pg_constraint WHERE contype = 'f' AND connamespace = 'public'::regnamespace ORDER BY 1, 2, 3`,
    );
    assert.deepEqual(fks, [
      { t: 'connector_tokens', ref: 'users', del: 'c' },
      { t: 'content_imports', ref: 'users', del: 'c' },
      { t: 'english_level_profiles', ref: 'users', del: 'n' },
      { t: 'interview_sessions', ref: 'users', del: 'c' },
      { t: 'interview_theme_versions', ref: 'interview_themes', del: 'c' },
      { t: 'interview_themes', ref: 'users', del: 'c' },
      { t: 'interview_themes', ref: 'users', del: 'n' },
      { t: 'job_targets', ref: 'users', del: 'c' },
      { t: 'profiles', ref: 'users', del: 'c' },
      { t: 'student_documents', ref: 'users', del: 'c' },
      { t: 'system_settings', ref: 'users', del: 'n' },
      { t: 'theme_level_packs', ref: 'interview_themes', del: 'c' },
      { t: 'user_settings', ref: 'users', del: 'c' },
    ]);
    // Preferências: uma linha por usuário, vídeo desligado por padrão, e ninguém começa com linha.
    const cols = await rows(
      `SELECT column_name AS col, data_type AS type, is_nullable AS nullable, column_default AS def
         FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'user_settings' ORDER BY ordinal_position`,
    );
    assert.deepEqual(cols, [
      { col: 'user_id', type: 'text', nullable: 'NO', def: null },
      { col: 'record_video', type: 'boolean', nullable: 'NO', def: 'false' },
      { col: 'updated_at', type: 'timestamp with time zone', nullable: 'NO', def: 'now()' },
      { col: 'english_level', type: 'text', nullable: 'NO', def: "'A1'::text" },
    ]);
    assert.equal((await rows('SELECT count(*)::int AS n FROM english_level_profiles'))[0].n, 0, 'nenhum perfil de nível ajustado: valem os padrões');
    assert.match((await rows("SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'user_settings'")).map((r) => r.indexdef).join('\n'), /UNIQUE INDEX .*\(user_id\)/);
    assert.equal((await rows('SELECT count(*)::int AS n FROM user_settings'))[0].n, 0, 'a subida não liga a gravação de ninguém');
    assert.equal((await rows('SELECT count(*)::int AS n FROM job_targets'))[0].n, 0, 'nenhuma vaga na subida');
    const idx = (await rows("SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'interview_sessions'")).map((r) => r.indexdef).join('\n');
    assert.match(idx, /\(user_id, started_at DESC\)/, 'índice por usuário e data');
    assert.match(idx, /UNIQUE INDEX .*\(user_id, folder\)/);
    assert.match((await rows("SELECT indexdef FROM pg_indexes WHERE tablename = 'connector_tokens'")).map((r) => r.indexdef).join('\n'), /UNIQUE INDEX .*\(token_hash\)/);
    assert.deepEqual(await rows('SELECT version, name FROM schema_migrations ORDER BY version'), [
      { version: 1, name: 'esquema_inicial' },
      { version: 2, name: 'preferencias_do_usuario' },
      { version: 3, name: 'admin_e_configuracao_do_sistema' },
      { version: 4, name: 'temas_de_entrevista' },
      { version: 5, name: 'perfis_de_nivel' },
      { version: 6, name: 'contexto_da_sessao' },
      { version: 7, name: 'documentos_do_aluno' },
      { version: 8, name: 'importacoes_de_conteudo' },
      { version: 9, name: 'vagas_alvo' },
      { version: 10, name: 'temas_embutidos_oferecidos' },
    ]);
    // Conteúdo inicial: todos os temas embutidos (publicados), os pacotes, a empresa padrão, as
    // bibliotecas e o registro dos temas oferecidos.
    assert.deepEqual(
      await rows('SELECT id, status, version, owner_user_id, updated_by FROM interview_themes ORDER BY id'),
      [...BUILTIN_THEMES].sort().map((id) => ({ id, status: 'published', version: 1, owner_user_id: null, updated_by: null })),
    );
    assert.deepEqual(await rows('SELECT theme_id, version FROM interview_theme_versions ORDER BY 1'), [...BUILTIN_THEMES].sort().map((theme_id) => ({ theme_id, version: 1 })));
    assert.ok((await rows('SELECT theme_id, level FROM theme_level_packs')).some((r) => r.theme_id === 'screening-call' && r.level === 'A1'));
    assert.deepEqual((await rows('SELECT theme_id FROM builtin_themes_offered ORDER BY 1')).map((r) => r.theme_id), [...BUILTIN_THEMES].sort());
    assert.deepEqual(await rows('SELECT id, is_default FROM practice_companies'), [{ id: 'lumora-pay', is_default: true }]);
    assert.ok((await rows('SELECT count(*)::int AS n FROM grammar_points'))[0].n >= 10);
    assert.ok((await rows('SELECT count(*)::int AS n FROM survival_phrases'))[0].n >= 5);

    const users = await rows('SELECT id, email, name FROM users');
    assert.equal(users.length, 2);
    assert.deepEqual(users.find((u) => u.id === 'dev'), { id: 'dev', email: 'dev@localhost', name: 'Dev' });
    const seeded = users.find((u) => u.id !== 'dev');
    assert.equal(seeded.email, seedEmail.toLowerCase(), 'e-mail guardado em minúsculas');
    assert.equal(seeded.name, 'Dona do Site');
    assert.match(seeded.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, 'id gerado pelo banco (cabe na regex de ids do servidor)');
    assert.equal(await bucketExists(bucket), true);
    assert.equal((await c.call('GET', '/api/me', 'dev')).json.userId, 'dev');
    assert.equal((await c.call('GET', '/api/me')).status, 401);
    assert.equal((await c.call('GET', '/api/settings')).status, 401);
    assert.equal((await c.call('PUT', '/api/settings', undefined, { recordVideo: true })).status, 401);
  });

  // -------------------------------------------------------------------------
  await test('segunda subida e duas subidas simultâneas num banco novo: migrations idempotentes e usuário inicial cadastrado uma só vez', async () => {
    const before = { migrations: await rows('SELECT * FROM schema_migrations ORDER BY version'), users: await rows('SELECT * FROM users ORDER BY id') };
    assert.equal(before.migrations.length, 10);
    // Mesmo e-mail com outra caixa e outro nome: nada muda.
    await restart({ SEED_ADMIN_EMAIL: seedEmail.toUpperCase(), SEED_ADMIN_NAME: 'Outro Nome' });
    assert.match(srv.log(), /esquema conferido \(nenhuma migration pendente\)/);
    assert.match(srv.log(), new RegExp(`bucket "${bucket}" conferido`));
    assert.doesNotMatch(srv.log(), /cadastrado:/);
    assert.match(srv.log(), /temas já estavam no armazenamento/);
    assert.deepEqual(await rows('SELECT * FROM schema_migrations ORDER BY version'), before.migrations);
    assert.deepEqual(await rows('SELECT * FROM users ORDER BY id'), before.users);

    // Nas classes: aplicar de novo não aplica nada.
    const cls = makeStorage();
    assert.deepEqual(await mod.migrate(svc.databaseUrl(dbName)), []);
    assert.deepEqual(await mod.seedUsers(new mod.Db(cls.pool), { seedAdmin: { email: seedEmail, name: 'X' }, devAuth: true }), []);
    assert.deepEqual(await rows('SELECT * FROM users ORDER BY id'), before.users);

    // Duas instâncias subindo ao mesmo tempo num banco vazio: a trava deixa só uma aplicar.
    const other = `${dbName}_b`;
    const admin = new pg.Client({ connectionString: svc.databaseUrl() });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${other}`);
    await admin.end();
    const both = [];
    const peek = new pg.Pool({ connectionString: svc.databaseUrl(other), max: 2 });
    try {
      const env = (n) =>
        serverEnv({ DATABASE_URL: svc.databaseUrl(other, pgProxy.port), IL_DATA_DIR: path.join(tmp, `par-${n}`), SEED_ADMIN_EMAIL: seedEmail, SEED_ADMIN_NAME: `Instância ${n}` });
      both.push(...(await Promise.all([startServer(env(1)), startServer(env(2))])));
      const logs = both.map((s) => s.log()).join('\n');
      assert.equal(logs.match(/migrations aplicadas: 1 \(esquema_inicial\), 2 \(preferencias_do_usuario\), 3 \(admin_e_configuracao_do_sistema\), 4 \(temas_de_entrevista\), 5 \(perfis_de_nivel\), 6 \(contexto_da_sessao\), 7 \(documentos_do_aluno\), 8 \(importacoes_de_conteudo\), 9 \(vagas_alvo\), 10 \(temas_embutidos_oferecidos\)\n/g)?.length, 1, 'só uma instância aplicou as migrations');
      assert.equal(logs.match(/conteúdo inicial gravado/g)?.length, 1, 'só uma instância gravou o conteúdo inicial');
      assert.equal(logs.match(/temas já estavam no armazenamento/g)?.length, 1, 'a outra esperou a trava e encontrou os temas');
      assert.equal(logs.match(/migrations aplicadas/g)?.length, 1);
      assert.equal(logs.match(/esquema conferido/g)?.length, 1, 'a outra esperou a trava e encontrou tudo pronto');
      assert.equal(logs.match(/usuário inicial \(SEED_ADMIN_EMAIL\)/g)?.length, 1, 'o usuário inicial entrou uma vez só');
      assert.deepEqual((await peek.query('SELECT version FROM schema_migrations ORDER BY version')).rows, [{ version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }, { version: 5 }, { version: 6 }, { version: 7 }, { version: 8 }, { version: 9 }, { version: 10 }]);
      assert.equal((await peek.query('SELECT count(*)::int AS n FROM interview_themes')).rows[0].n, BUILTIN_THEMES.length, 'cada tema entrou uma vez só');
      assert.equal((await peek.query('SELECT count(*)::int AS n FROM user_settings')).rows[0].n, 0, 'a tabela das preferências existe e está vazia');
      assert.deepEqual((await peek.query('SELECT email FROM users')).rows.map((r) => r.email).sort(), [seedEmail.toLowerCase(), 'dev@localhost'].sort());
      for (const s of both) assert.equal((await client(s.base).call('GET', '/api/profile', 'dev')).status, 200);
    } finally {
      for (const s of both) await stopServer(s);
      await peek.end();
      await dropDatabase(other);
    }
  });

  // -------------------------------------------------------------------------
  await test('subida: espera o Postgres que ainda não responde; senha errada, chave do S3 errada e (em produção) bucket inexistente falham com mensagem clara', async () => {
    // O banco "ainda está subindo": o proxy volta depois de alguns segundos e a subida segue.
    await stopServer(srv);
    pgProxy.down();
    setTimeout(() => pgProxy.up(), 2500);
    srv = await startServer(serverEnv());
    c = client(srv.base);
    assert.match(srv.log(), /Postgres indisponível \([^)]*\); nova tentativa em \d+ s/);
    assert.match(srv.log(), /esquema conferido/);
    noSecrets(srv.log());

    // Senha errada: definitivo, sem tentar de novo.
    const u = new URL(serverEnv().DATABASE_URL);
    Object.assign(u, { password: randomBytes(9).toString('hex') });
    const t0 = Date.now();
    await assert.rejects(startServer(serverEnv({ DATABASE_URL: u.href, IL_DATA_DIR: path.join(tmp, 'recusa') })), (e) => {
      assert.match(e.message, /o servidor saiu \(1\)/);
      assert.match(e.message, /não foi possível preparar o Postgres e o S3: o Postgres não aceitou a conexão ou as migrations \(28P01: usuário ou senha recusados\)/);
      assert.match(e.message, /npm run services:start/);
      assert.doesNotMatch(e.message, /nova tentativa/);
      assert.equal(e.message.includes(u.password), false);
      return true;
    });
    assert.ok(Date.now() - t0 < 8000, 'falhou na hora');

    // Chave do S3 recusada.
    await assert.rejects(startServer(serverEnv({ S3_SECRET_ACCESS_KEY: randomBytes(16).toString('hex'), IL_DATA_DIR: path.join(tmp, 'recusa') })), (e) => {
      assert.match(e.message, /o servidor S3 recusou a chave \(S3_ACCESS_KEY_ID e S3_SECRET_ACCESS_KEY\)/);
      noSecrets(e.message, 'a mensagem de erro');
      return true;
    });

    // Nas classes: em produção (`create` desligado) o bucket que falta não é criado.
    const missing = `il-test-${run}-falta`;
    const base = { endpoint: svc.s3.endpoint, region: svc.s3.region, accessKeyId: svc.s3.accessKeyId, secretAccessKey: svc.s3.secretAccessKey };
    const prod = new mod.S3Files({ ...base, bucket: missing });
    await assert.rejects(prod.checkBucket(false), (e) => {
      assert.equal(e.name, 'S3SetupError');
      assert.match(e.message, new RegExp(`o bucket "${missing}" não existe no servidor S3\\. Em produção o servidor não cria buckets`));
      return true;
    });
    assert.equal(await bucketExists(missing), false);
    assert.equal(await new mod.S3Files({ ...base, bucket }).checkBucket(false), 'existe');
    prod.destroy();
    // Servidor S3 que não responde: tenta de novo e desiste com mensagem clara.
    const logs = [];
    const dead = new mod.S3Files({ ...base, endpoint: 'http://127.0.0.1:9', bucket });
    await assert.rejects(dead.checkBucketWithRetry(false, (m) => logs.push(m), [20, 20]), (e) => {
      assert.equal(e.name, 'S3SetupError');
      assert.match(e.message, /o servidor S3 não respondeu \(ECONNREFUSED\)\. Confira S3_ENDPOINT\./);
      return true;
    });
    assert.equal(logs.length, 2);
    assert.match(logs[0], /servidor S3 indisponível \(ECONNREFUSED\); nova tentativa em 0\.02 s/);
    dead.destroy();
  });

  // -------------------------------------------------------------------------
  await test('perfil: gravado no Postgres (jsonb) e lido de volta; formato inválido é 400 e não grava', async () => {
    assert.deepEqual((await c.call('GET', '/api/profile', 'dev')).json, { exists: false, profile: null });
    const put = await c.call('PUT', '/api/profile', 'dev', { nome: 'Aluna Dev', cargo: 'Dev', stack: ['TypeScript', 'Postgres'] });
    assert.equal(put.status, 200, JSON.stringify(put.json));
    const saved = await rows('SELECT user_id, data, jsonb_typeof(data) AS kind FROM profiles');
    assert.equal(saved.length, 1);
    assert.equal(saved[0].user_id, 'dev');
    assert.equal(saved[0].kind, 'object', 'o perfil é um objeto jsonb, não um texto');
    assert.equal(saved[0].data.nome, 'Aluna Dev');
    assert.deepEqual(saved[0].data.stack, ['TypeScript', 'Postgres']);
    const got = (await c.call('GET', '/api/profile', 'dev')).json;
    assert.equal(got.exists, true);
    assert.deepEqual(got.profile, put.json);
    const bad = await c.call('PUT', '/api/profile', 'dev', { stack: 'x' });
    assert.equal(bad.status, 400);
    assert.match(bad.json.error, /Campo "stack" deve ser uma lista/);
    assert.equal((await rows('SELECT data FROM profiles'))[0].data.nome, 'Aluna Dev', 'o perfil inválido não gravou por cima');
    assert.equal((await c.call('PUT', '/api/profile', 'dev', { nome: 'Aluna Dev', cargo: 'Tech Lead' })).status, 200);
    assert.equal((await rows('SELECT count(*)::int AS n FROM profiles'))[0].n, 1, 'um perfil por usuário');
    assert.equal((await c.call('GET', '/api/profile', 'dev')).json.profile.cargo, 'Tech Lead');
  });

  // -------------------------------------------------------------------------
  await test('token do conector: só o sha256 na tabela, encontrado pelo hash, trocado na hora e válido depois de um reinício com a pasta de dados vazia', async () => {
    assert.equal((await c.call('GET', '/api/connector', 'dev')).json.hasToken, false);
    const t1 = (await c.call('POST', '/api/connector/token', 'dev')).json.token;
    assert.match(t1, /^il_[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{43}$/);
    let saved = await rows('SELECT * FROM connector_tokens');
    assert.equal(saved.length, 1);
    assert.equal(saved[0].user_id, 'dev');
    assert.equal(saved[0].token_hash, createHash('sha256').update(t1).digest('hex'));
    assert.equal(JSON.stringify(saved).includes(t1), false, 'o token em si nunca é guardado');
    const st = (await c.call('GET', '/api/connector', 'dev')).json;
    assert.equal(st.hasToken, true);
    assert.equal(st.tokenCreatedAt, saved[0].created_at.toISOString());
    await new FakeAgent({ url: `${c.base}/mcp`, token: t1 }).connect();

    // Reinício com a pasta de dados apagada: perfil e token continuam valendo (vêm do banco).
    await restart({}, { wipe: true });
    await new FakeAgent({ url: `${c.base}/mcp`, token: t1 }).connect();
    assert.equal((await c.call('GET', '/api/profile', 'dev')).json.profile.nome, 'Aluna Dev');
    assert.equal((await c.call('GET', '/api/connector', 'dev')).json.hasToken, true);

    // Trocar invalida o anterior na hora; continua uma linha só.
    const t2 = (await c.call('POST', '/api/connector/token', 'dev')).json.token;
    assert.notEqual(t2, t1);
    await assert.rejects(new FakeAgent({ url: `${c.base}/mcp`, token: t1 }).connect(), /HTTP 401/);
    await new FakeAgent({ url: `${c.base}/mcp`, token: t2 }).connect();
    saved = await rows('SELECT * FROM connector_tokens');
    assert.equal(saved.length, 1);
    assert.equal(saved[0].token_hash, createHash('sha256').update(t2).digest('hex'));
    // Um token do formato antigo (sem a etiqueta do aluno), gerado antes da mudança, continua valendo.
    const legacy = `il_${randomBytes(32).toString('base64url')}`;
    await db.query('UPDATE connector_tokens SET token_hash = $1 WHERE user_id = $2', [createHash('sha256').update(legacy).digest('hex'), 'dev']);
    await new FakeAgent({ url: `${c.base}/mcp`, token: legacy }).connect();
    await db.query('UPDATE connector_tokens SET token_hash = $1 WHERE user_id = $2', [createHash('sha256').update(t2).digest('hex'), 'dev']);
    mcpToken = t2;
  });

  // -------------------------------------------------------------------------
  await test('entrevista completa com vídeo de 7,8 MB (o aluno liga a opção antes): linha em interview_sessions, cinco arquivos no S3 (vídeo em stream), cópia local apagada', async () => {
    // O usuário `dev` nunca mexeu na opção: não tem linha e ela vale desligada.
    assert.deepEqual(await settingsRows(['dev']), []);
    assert.deepEqual((await c.call('GET', '/api/settings', 'dev')).json, { recordVideo: false, englishLevel: 'A1' });
    // Ele liga aqui, pela API. A opção fica no banco: é ela que dá vídeo às chamadas do `dev` nos testes
    // seguintes, inclusive depois dos reinícios (cada um deles confere que ela continua ligada).
    await setRecordVideo(c, 'dev', true);
    assert.deepEqual((await settingsRows(['dev'])).map((r) => [r.user_id, r.record_video]), [['dev', true]]);
    const webm = bigWebm(root, 6.8 * 1024 * 1024);
    call1 = await recordedCall({ c, token: 'dev', FakeAgent, pieces: webm.pieces, mcpToken });
    assert.equal(call1.info.state, 'ready', call1.info.error);
    assert.equal(call1.info.video, true);
    // O relatório já funciona (da pasta local) enquanto o envio termina.
    assert.equal((await c.media(call1.info.videoUrl, { range: 'bytes=0-3' })).status, 206);
    const row = await until(async () => {
      const r = await sessionRow(call1.sid);
      return r && r.video_status === 'stored' && r.end_reason ? r : null;
    }, 20000, 'a linha da sessão com o vídeo guardado');
    await until(() => workFolders(dataDir, 'dev').length === 0, 10000, 'a pasta local apagada');
    assert.equal(row.user_id, 'dev');
    assert.equal(row.has_video, true);
    assert.equal(row.has_recording, true);
    assert.equal(row.end_reason, 'user_ended');
    assert.equal(row.student_turns, 1);
    assert.equal(row.roteiro_id, 'screening-call', 'o alias mock-rapido-a1 abre o tema screening-call');
    assert.match(srv.log(), /conteúdo: tema screening-call v1 nível A1 \(armazenamento\)/, 'o tema veio do banco, não dos YAML');
    assert.ok(row.roteiro_title);
    assert.ok(row.started_at instanceof Date && row.ended_at instanceof Date && row.ended_at >= row.started_at);
    assert.ok(Number(row.duration_ms) > 1000);
    assert.equal(Number(row.video_bytes), webm.bytes + DURATION_PATCH, 'o vídeo tem tudo o que chegou + a duração corrigida');
    assert.ok(webm.bytes > 5 * 1024 * 1024, 'acima de 5 MiB o envio é em stream do disco');
    assert.match(srv.log(), /vídeo de \d,\d MB enviado ao S3 em/);

    const stored = await objects('users/');
    assert.deepEqual(
      stored.map((o) => o.key),
      VIDEO_FILES.map((n) => sessionPrefix('dev', row.folder) + n),
      'a chave é users/<userId>/sessions/<pasta>/<arquivo>',
    );
    assert.deepEqual(Object.fromEntries(stored.map((o) => [path.basename(o.key), o.size])), row.stored_files, 'a linha diz quais arquivos estão no S3 e de que tamanho');
    video1 = await object(sessionPrefix('dev', row.folder) + 'gravacao.webm');
    assertSameVideo(video1, Buffer.concat(webm.pieces), 'o vídeo no S3');
    const sessionJson = JSON.parse((await object(sessionPrefix('dev', row.folder) + 'session.json')).toString('utf8'));
    assert.equal(sessionJson.sessionId, call1.sid);
    assert.equal(row.started_at.toISOString(), sessionJson.startedAt, 'a data vai e volta sem perder precisão');
    assert.match(JSON.stringify(sessionJson), /"notes"/, 'o session.json guardado tem as anotações (elas só não saem pela API)');
    assert.match((await object(sessionPrefix('dev', row.folder) + 'transcricao.md')).toString('utf8'), /eight years/);
    noSecrets(srv.log());
  });

  // -------------------------------------------------------------------------
  await test('depois de um reinício com a pasta de dados vazia: lista e relatório vêm do banco e do S3; vídeo por Range (início, meio, fim, sufixo, faixa inválida) e downloads', async () => {
    await restart({}, { wipe: true });
    assert.deepEqual((await c.call('GET', '/api/settings', 'dev')).json, { recordVideo: true, englishLevel: 'A1' }, 'a opção do aluno vem do banco, não da pasta de dados');
    const list = (await c.call('GET', '/api/sessions', 'dev')).json;
    assert.equal(list.length, 1);
    assert.equal(list[0].sessionId, call1.sid);
    assert.equal(list[0].hasVideo, true);
    assert.equal(list[0].endReason, 'user_ended');
    assert.equal(list[0].studentTurns, 1);
    assert.equal(list[0].roteiroId, 'screening-call');
    assert.ok(list[0].durationMs > 1000);
    assert.equal(list[0].startedAt, (await sessionRow(call1.sid)).started_at.toISOString());
    assert.equal(JSON.stringify(list).includes('notes'), false);

    const rep = await c.call('GET', `/api/sessions/${call1.sid}`, 'dev');
    assert.equal(rep.status, 200);
    assert.equal(rep.json.recording.state, 'ready');
    assert.equal(rep.json.recording.video, true);
    assert.equal(rep.json.recording.error, null);
    assert.match(rep.json.recording.vtt, /^WEBVTT[\s\S]*<v Angela>/);
    assert.ok(rep.json.transcript.some((t) => t.role === 'student' && /eight years/.test(t.text)), 'a transcrição veio do session.json no S3');
    assert.equal(/hidden_notes|"notes"|"raw"/.test(JSON.stringify(rep.json)), false, 'as anotações nunca saem');
    assert.deepEqual(workFolders(dataDir, 'dev'), [], 'nada voltou para o disco');

    const src = video1;
    const url = rep.json.recording.videoUrl;
    let m = await c.media(url, { range: 'bytes=0-99' });
    assert.equal(m.status, 206);
    assert.equal(m.headers.get('content-range'), `bytes 0-99/${src.length}`);
    assert.equal(m.headers.get('content-type'), 'video/webm');
    assert.ok(m.body.equals(src.subarray(0, 100)), 'início');
    m = await c.media(url, { range: 'bytes=3000000-3001999' });
    assert.equal(m.status, 206);
    assert.equal(m.headers.get('content-range'), `bytes 3000000-3001999/${src.length}`);
    assert.ok(m.body.equals(src.subarray(3000000, 3002000)), 'meio');
    m = await c.media(url, { range: 'bytes=3000000-' });
    assert.equal(m.status, 206);
    assert.equal(m.headers.get('content-range'), `bytes 3000000-${src.length - 1}/${src.length}`);
    assert.equal(sha(m.body), sha(src.subarray(3000000)), 'do meio até o fim');
    m = await c.media(url, { range: `bytes=${src.length - 1}-` });
    assert.equal(m.status, 206);
    assert.ok(m.body.equals(src.subarray(src.length - 1)), 'o último byte');
    m = await c.media(url, { range: `bytes=${src.length - 10}-${src.length + 500}` });
    assert.equal(m.status, 206);
    assert.equal(m.headers.get('content-range'), `bytes ${src.length - 10}-${src.length - 1}/${src.length}`, 'o fim pedido além do arquivo é cortado no tamanho');
    m = await c.media(url, { range: 'bytes=-500' });
    assert.equal(m.status, 206);
    assert.ok(m.body.equals(src.subarray(src.length - 500)), 'sufixo');
    m = await c.media(url, { range: `bytes=${src.length}-` });
    assert.equal(m.status, 416, 'faixa fora do arquivo');
    assert.equal(m.headers.get('content-range'), `bytes */${src.length}`);
    assert.equal((await c.media(url, { range: 'bytes=5-2' })).status, 416);
    // Sem Range: o arquivo inteiro, em stream.
    m = await c.media(url);
    assert.equal(m.status, 200);
    assert.equal(m.headers.get('content-length'), String(src.length));
    assert.equal(sha(m.body), sha(src));
    // Um pedido abandonado no meio (o navegador faz isso o tempo todo) não derruba nada.
    const ctrl = new AbortController();
    const part = await fetch(`${c.base}${url}`, { signal: ctrl.signal });
    await part.body.getReader().read();
    ctrl.abort();
    assert.equal((await c.media(url, { range: 'bytes=0-9' })).status, 206);
    // Downloads e HEAD.
    const d = rep.json.recording.downloads;
    for (const [k, ext] of [['video', 'webm'], ['vtt', 'vtt'], ['md', 'md']]) {
      const r = await c.media(d[k], { range: 'bytes=0-9' });
      assert.equal(r.status, 206, k);
      assert.match(r.headers.get('content-disposition'), new RegExp(`^attachment; filename="entrevista-.*\\.${ext}"$`));
    }
    assert.match((await c.media(d.md)).body.toString('utf8'), /eight years/);
    assert.match((await c.media(d.vtt)).body.toString('utf8'), /^WEBVTT/);
    const head = await fetch(`${c.base}${url}`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), String(src.length));
    // Com o login no lugar da URL assinada.
    assert.equal((await c.media(`/api/recordings/${call1.sid}/video`, { token: 'dev', range: 'bytes=0-1' })).status, 206);
    assert.equal((await c.media(`/api/recordings/${call1.sid}/video`)).status, 401);
  });

  // -------------------------------------------------------------------------
  await test('isolamento pela API: linhas e arquivos de outro usuário (plantados no banco e no S3) não aparecem para o usuário do login', async () => {
    const other = `outro-${run}`;
    await db.query('INSERT INTO users (id, email, name) VALUES ($1, $2, $3)', [other, `${other}@example.test`, 'Outro Aluno']);
    const o = sessionFiles({ marker: 'segredo do outro aluno', video: fixture });
    const folder = stampFolder(o.startedAt);
    const sizes = {};
    for (const [name, body] of Object.entries(o.files)) {
      await putObject(sessionPrefix(other, folder) + name, body);
      sizes[name] = Buffer.byteLength(body);
    }
    await db.query(
      `INSERT INTO interview_sessions (id, user_id, folder, roteiro_id, roteiro_title, started_at, ended_at, end_reason, student_turns, duration_ms, has_recording, has_video, video_status, video_bytes, stored_files)
       VALUES ($1, $2, $3, 'mock-rapido-a1', 'Mock rápido', $4, $5, 'user_ended', 1, 42000, true, true, 'stored', $6, $7::jsonb)`,
      [o.sessionId, other, folder, o.startedAt, o.endedAt, fixture.length, JSON.stringify(sizes)],
    );
    await db.query(`INSERT INTO profiles (user_id, data) VALUES ($1, '{"nome":"Outro Aluno"}'::jsonb)`, [other]);

    const list = (await c.call('GET', '/api/sessions', 'dev')).json;
    assert.deepEqual(list.map((s) => s.sessionId), [call1.sid], 'a lista só tem a sessão do próprio usuário');
    assert.equal((await c.call('GET', `/api/sessions/${o.sessionId}`, 'dev')).status, 404);
    for (const kind of ['video', 'vtt', 'transcript.md']) {
      const r = await c.media(`/api/recordings/${o.sessionId}/${kind}`, { token: 'dev' });
      assert.equal(r.status, 404, kind);
      assert.equal(r.body.toString('utf8').includes('segredo'), false);
      assert.equal((await c.media(`/api/recordings/${call1.sid}/${kind}`, { token: 'dev', range: 'bytes=0-1' })).status, 206, kind);
    }
    assert.equal((await c.call('GET', '/api/profile', 'dev')).json.profile.nome, 'Aluna Dev');
    // A assinatura de uma sessão não abre outra, e o usuário da assinatura não pode ser trocado.
    const rep = (await c.call('GET', `/api/sessions/${call1.sid}`, 'dev')).json;
    const query = rep.recording.videoUrl.split('?')[1];
    assert.equal((await c.media(`/api/recordings/${o.sessionId}/video?${query}`)).status, 403);
    const u = new URL(rep.recording.videoUrl, c.base);
    u.searchParams.set('u', other);
    assert.equal((await fetch(u)).status, 403);
  });

  // -------------------------------------------------------------------------
  await test('isolamento nas classes: dois usuários chamando o armazenamento direto (perfil, token, opção de gravar em vídeo, sessões, arquivos, pasta e id de sessão do outro)', async () => {
    const A = `aluno-a-${run}`;
    const B = `aluno-b-${run}`;
    await db.query('INSERT INTO users (id, email, name) VALUES ($1, $2, $3), ($4, $5, $6)', [A, `a.${run}@example.test`, 'Aluno A', B, `b.${run}@example.test`, 'Aluno B']);
    const { storage, users, logs, data } = makeStorage();

    // Lista de usuários: e-mail sem diferenciar maiúsculas; quem não está cadastrado não existe.
    assert.deepEqual(await users.findByEmail(` A.${run}@Example.TEST `), { userId: A, email: `a.${run}@example.test`, name: 'Aluno A', admin: false });
    assert.deepEqual(await users.findById(B), { userId: B, email: `b.${run}@example.test`, name: 'Aluno B', admin: false });
    assert.equal(await users.findByEmail(`ninguem.${run}@example.test`), null);
    assert.equal(await users.findById(`ninguem-${run}`), null);
    assert.equal(await users.findById('../x'), null);
    assert.equal((await users.findByEmail(seedEmail)).name, 'Dona do Site');

    // Perfil e token.
    await storage.saveProfile(A, { nome: 'Perfil de A' });
    assert.deepEqual(await storage.getProfile(B), { exists: false, profile: null });
    await storage.saveProfile(B, { nome: 'Perfil de B' });
    assert.equal((await storage.getProfile(A)).profile.nome, 'Perfil de A');
    const hashA = sha(Buffer.from(`token-a-${run}`));
    const hashB = sha(Buffer.from(`token-b-${run}`));
    await storage.setConnectorToken(A, hashA);
    assert.equal(await storage.getConnectorToken(B), null);
    await storage.setConnectorToken(B, hashB);
    assert.equal(await storage.findUserByTokenHash(hashA), A);
    assert.equal(await storage.findUserByTokenHash(hashB), B);
    assert.equal(await storage.findUserByTokenHash(sha(Buffer.from('outro'))), null);
    // B não consegue ficar com o hash de A (único), e o token de A continua sendo de A.
    await assert.rejects(storage.setConnectorToken(B, hashA), isStorageError);
    assert.equal(await storage.findUserByTokenHash(hashA), A);
    assert.equal(await storage.findUserByTokenHash(hashB), B);
    await assert.rejects(storage.setConnectorToken(A, 'nao-e-hash'), /Hash de token inválido/);

    // Opção de gravar em vídeo: sem linha vale o padrão (desligada), ler não cria linha e cada um grava só a sua.
    assert.deepEqual(await storage.getSettings(A), { recordVideo: false, englishLevel: 'A1' });
    assert.deepEqual(await storage.getSettings(B), { recordVideo: false, englishLevel: 'A1' });
    assert.deepEqual(await settingsRows([A, B]), []);
    assert.deepEqual(await storage.saveSettings(A, { recordVideo: true, outraCoisa: 'x' }), { recordVideo: true, englishLevel: 'A1' }, 'só `recordVideo` é guardado');
    assert.deepEqual(await storage.getSettings(A), { recordVideo: true, englishLevel: 'A1' });
    assert.deepEqual(await storage.getSettings(B), { recordVideo: false, englishLevel: 'A1' }, 'a opção de A não vale para B');
    assert.deepEqual((await settingsRows([A, B])).map((r) => [r.user_id, r.record_video]), [[A, true]], 'B continua sem linha');
    const settingsA = (await settingsRows([A]))[0];
    assert.deepEqual(await storage.saveSettings(B, { recordVideo: false }), { recordVideo: false, englishLevel: 'A1' });
    assert.deepEqual(await storage.getSettings(A), { recordVideo: true, englishLevel: 'A1' });
    assert.deepEqual(await storage.saveSettings(B, { recordVideo: true }), { recordVideo: true, englishLevel: 'A1' });
    assert.deepEqual(await storage.getSettings(B), { recordVideo: true, englishLevel: 'A1' });
    assert.deepEqual(await storage.saveSettings(B, { recordVideo: false }), { recordVideo: false, englishLevel: 'A1' });
    assert.deepEqual(await storage.getSettings(B), { recordVideo: false, englishLevel: 'A1' });
    assert.deepEqual(await storage.getSettings(A), { recordVideo: true, englishLevel: 'A1' }, 'B ligar e desligar a dele não muda a de A');
    assert.deepEqual((await settingsRows([A]))[0], settingsA, 'a linha de A nem foi tocada');
    assert.deepEqual((await settingsRows([A, B])).map((r) => [r.user_id, r.record_video]), [[A, true], [B, false]], 'uma linha por usuário');
    // Formato inválido: erro comum com a mensagem de validação, e nada é gravado.
    for (const bad of [{ recordVideo: 'sim' }, { recordVideo: 1 }, {}, null, 'true', [true]]) {
      await assert.rejects(storage.saveSettings(A, bad), (e) => {
        assert.equal(e.name, 'Error', JSON.stringify(bad));
        assert.match(e.message, /^Configurações inválidas/);
        return true;
      });
    }
    assert.deepEqual((await settingsRows([A]))[0], settingsA, 'a opção inválida não gravou por cima');
    await assert.rejects(storage.getSettings('../x'), /Usuário inválido\./);
    await assert.rejects(storage.saveSettings('', { recordVideo: true }), /Usuário inválido\./);
    // O usuário é apagado: a linha das preferências dele vai junto (cascata), e a dos outros fica.
    const C = `aluno-c-${run}`;
    await db.query('INSERT INTO users (id, email, name) VALUES ($1, $2, $3)', [C, `c.${run}@example.test`, 'Aluno C']);
    await storage.saveSettings(C, { recordVideo: true });
    assert.equal((await settingsRows([C])).length, 1);
    await db.query('DELETE FROM users WHERE id = $1', [C]);
    assert.deepEqual(await settingsRows([C]), []);
    assert.deepEqual(await storage.getSettings(C), { recordVideo: false, englishLevel: 'A1' }, 'quem não tem linha (nem existe) lê o padrão');
    assert.deepEqual((await settingsRows([A, B])).map((r) => [r.user_id, r.record_video]), [[A, true], [B, false]]);

    // Sessão de A, guardada e apagada do disco.
    const a = sessionFiles({ marker: 'resposta secreta de A', video: fixture });
    const folder = stampFolder(a.startedAt);
    const dirA = path.join(storage.sessionsDir(A), folder);
    writeFolder(dirA, a.files);
    assert.deepEqual(await storage.persistSession(A, dirA, [], { final: true }), { note: null });
    assert.equal(existsSync(dirA), false, 'a cópia local de A foi apagada');
    assert.equal((await objects(sessionPrefix(A, folder))).length, 5);

    // B, com o id da sessão e o nome da pasta de A (os dois válidos), não lê nada.
    assert.equal(await storage.findSession(B, a.sessionId), null);
    assert.deepEqual(await storage.listSessions(B), []);
    for (const name of ['session.json', 'gravacao.json', 'transcricao.md', 'legendas.vtt', 'gravacao.webm']) {
      assert.equal(await storage.readSessionFile(B, folder, name), null, name);
      assert.equal(await storage.openSessionFile(B, folder, name), null, name);
    }
    // A lê tudo o que é seu.
    const mine = await storage.findSession(A, a.sessionId);
    assert.equal(mine.folder, folder);
    assert.equal(mine.session.sessionId, a.sessionId);
    assert.equal(mine.recording.hasVideo, true);
    assert.equal(mine.note, null);
    assert.deepEqual((await storage.listSessions(A)).map((s) => s.folder), [folder]);
    assert.match((await storage.readSessionFile(A, folder, 'transcricao.md')).toString('utf8'), /resposta secreta de A/);
    const handle = await storage.openSessionFile(A, folder, 'gravacao.webm');
    assert.equal(handle.size, fixture.length);
    const chunks = [];
    for await (const ch of handle.stream(1000, 1999)) chunks.push(ch);
    assert.ok(Buffer.concat(chunks).equals(fixture.subarray(1000, 2000)));
    assert.equal(await storage.readSessionFile(A, '../x', 'session.json'), null);
    assert.equal(await storage.readSessionFile(A, folder, '../../x'), null);
    assert.equal(await storage.findSession(A, 'nao-e-um-id'), null);

    // B grava uma sessão própria numa pasta com o MESMO nome: cada um lê a sua.
    const b = sessionFiles({ marker: 'resposta de B', startedAt: a.startedAt });
    const dirB = path.join(storage.sessionsDir(B), folder);
    writeFolder(dirB, b.files);
    await storage.persistSession(B, dirB, [], { final: true });
    assert.match((await storage.readSessionFile(B, folder, 'transcricao.md')).toString('utf8'), /resposta de B/);
    assert.match((await storage.readSessionFile(A, folder, 'transcricao.md')).toString('utf8'), /resposta secreta de A/);
    assert.deepEqual((await storage.listSessions(B)).map((s) => s.session.sessionId), [b.sessionId]);

    // B apresenta uma pasta cujo session.json traz o id da sessão de A: nada de A muda.
    const before = await sessionRow(a.sessionId);
    const fake = sessionFiles({ sessionId: a.sessionId, marker: 'B tentando sobrescrever' });
    const dirFake = path.join(storage.sessionsDir(B), '2020-01-01T00-00-00-000Z');
    writeFolder(dirFake, fake.files);
    await assert.rejects(storage.persistSession(B, dirFake, [], { final: true }), /A sessão pertence a outro usuário\./);
    assert.deepEqual(await sessionRow(a.sessionId), before, 'a linha de A ficou como estava');
    assert.match((await storage.readSessionFile(A, folder, 'transcricao.md')).toString('utf8'), /resposta secreta de A/);
    assert.equal(existsSync(path.join(dirFake, 'session.json')), true, 'o que não foi guardado continua no disco');
    assert.deepEqual(await objects(sessionPrefix(B, path.basename(dirFake))), [], 'nenhum arquivo dessa pasta foi para o S3');
    rmSync(dirFake, { recursive: true, force: true });
    // E não consegue apontar para a pasta de trabalho de A, nem usar um id inválido.
    writeFolder(dirA, sessionFiles({ marker: 'x' }).files);
    await assert.rejects(storage.persistSession(B, dirA, [], { final: true }), /Pasta de sessão inválida\./);
    rmSync(dirA, { recursive: true, force: true });
    await assert.rejects(storage.getProfile('../x'), /Usuário inválido\./);
    await assert.rejects(storage.listSessions(''), /Usuário inválido\./);

    // Perfil inválido: erro comum com a mensagem de validação (não é falha do armazenamento).
    await assert.rejects(storage.saveProfile(A, { stack: 'x' }), (e) => {
      assert.equal(e.name, 'Error');
      assert.match(e.message, /Campo "stack" deve ser uma lista/);
      return true;
    });

    // Usuário que não está em `users`: o banco recusa (chave estrangeira); a varredura registra e segue.
    const ghost = `fantasma-${run}`;
    await assert.rejects(storage.saveProfile(ghost, { nome: 'x' }), (e) => isStorageError(e) && /23503/.test(e.message) && mod.isTransient(e) === false);
    await assert.rejects(storage.saveSettings(ghost, { recordVideo: true }), (e) => isStorageError(e) && /23503/.test(e.message) && mod.isTransient(e) === false);
    assert.deepEqual(await settingsRows([ghost]), []);
    writeFolder(path.join(data, 'work', 'users', ghost, 'sessions', folder), sessionFiles().files);
    const dirA2 = path.join(storage.sessionsDir(A), '2021-01-01T00-00-00-000Z');
    const a2 = sessionFiles({ marker: 'segunda de A' });
    writeFolder(dirA2, a2.files);
    logs.length = 0;
    await storage.sweep()();
    assert.ok(logs.some((l) => l.includes(`[${ghost}] não foi possível reenviar ${folder}`)), logs.join('\n'));
    assert.equal(existsSync(path.join(data, 'work', 'users', ghost, 'sessions', folder, 'session.json')), true);
    assert.equal(existsSync(dirA2), false, 'a pasta seguinte foi reenviada mesmo assim');
    assert.equal((await storage.findSession(A, a2.sessionId)).session.sessionId, a2.sessionId);
    assert.deepEqual(await objects(`users/${ghost}/`), [], 'nada de um usuário que não existe vai para o S3');
    assert.equal((await rows('SELECT count(*)::int AS n FROM interview_sessions WHERE user_id = $1', [ghost]))[0].n, 0);
  });

  // -------------------------------------------------------------------------
  await test('contexto da sessão nas classes: o contextSnapshot do session.json vai para a coluna context_snapshot só com as chaves conhecidas, e um session.json sem ele não apaga o que já está na linha', async () => {
    const U = `aluno-ctx-${run}`;
    await db.query('INSERT INTO users (id, email, name) VALUES ($1, $2, $3)', [U, `ctx.${run}@example.test`, 'Aluno Contexto']);
    const { storage } = makeStorage();
    const snapshot = {
      version: 1,
      themes: [{ id: 'screening-call', version: 1, packLevel: 'A1' }],
      level: 'A1',
      levelProfileHash: 'h-nivel',
      candidateCardHash: 'h-cartao',
      companyId: 'lumora-pay',
      jobTargetId: null,
      plan: [{ themeId: 'screening-call', blockIds: ['b1', 'b2'] }],
      tokens: { start: 100, kickoff: 50, packs: 30 },
    };
    const s = sessionFiles({ marker: 'fala com contexto' });
    const folder = stampFolder(s.startedAt);
    const dir = path.join(storage.sessionsDir(U), folder);
    const withSnapshot = { ...JSON.parse(s.files['session.json']), contextSnapshot: { ...snapshot, cardText: 'secret' } };
    writeFolder(dir, { ...s.files, 'session.json': JSON.stringify(withSnapshot) });
    assert.deepEqual(await storage.persistSession(U, dir, [], { final: true }), { note: null });
    const col = async () => (await rows('SELECT context_snapshot FROM interview_sessions WHERE id = $1', [s.sessionId]))[0].context_snapshot;
    assert.deepEqual(await col(), snapshot, 'só as chaves conhecidas: a desconhecida (cardText) não foi gravada');
    // Um persist depois, com o session.json sem o snapshot: a coluna fica como estava.
    writeFolder(dir, s.files);
    await storage.persistSession(U, dir, [], { final: true });
    assert.deepEqual(await col(), snapshot, 'o session.json sem contextSnapshot não apagou a coluna');
    await db.query('DELETE FROM users WHERE id = $1', [U]);
  });


  // -------------------------------------------------------------------------
  await test('temas nas classes: contrato do PostgresStorage (com o golden do prompt), no banco que a subida já preencheu', async () => {
    const tm = await import(pathToFileURL(path.join(root, 'out', 'test-postgres', 'themeContract.mjs')).href);
    const { storage } = makeStorage();
    const contentDir = path.join(root, 'content');
    const r = await tm.themeStorageContract(storage, { contentDir, userId: 'dev', tag: run, scratch: false });
    assert.equal(r.seededNow, false, 'a subida já tinha gravado o conteúdo');
    // Um banco descartável, sem tema: o fallback dos YAML, depois o seed pela classe e as bibliotecas.
    const scratchDb = `${dbName}_temas`;
    await createDatabase(scratchDb);
    try {
      assert.ok((await mod.migrate(svc.databaseUrl(scratchDb))).length >= 4);
      const fresh = makeStorage({ database: scratchDb });
      await mod.seedUsers(new mod.Db(fresh.pool), { seedAdmin: null, devAuth: true });
      await tm.yamlFallbackCheck(fresh.storage, contentDir);
      assert.equal((await tm.themeStorageContract(fresh.storage, { contentDir, userId: 'dev', tag: run, scratch: true })).seededNow, true);
      await fresh.pool.end();
    } finally {
      await dropDatabase(scratchDb);
    }
    // Seed incremental: um banco descartável feito "instalação antiga" (só screening-call, sem registro).
    const upgradeDb = `${dbName}_seed`;
    await createDatabase(upgradeDb);
    try {
      await mod.migrate(svc.databaseUrl(upgradeDb));
      const old = makeStorage({ database: upgradeDb });
      await mod.seedUsers(new mod.Db(old.pool), { seedAdmin: null, devAuth: true });
      await tm.themeSeedUpgradeContract(old.storage, { contentDir, userId: 'dev' });
      const offered = (await old.pool.query('SELECT theme_id FROM builtin_themes_offered')).rows.map((r) => r.theme_id);
      assert.ok(offered.includes('screening-call') && offered.includes('contract-new-builtin'));
      await old.pool.end();
    } finally {
      await dropDatabase(upgradeDb);
    }
    // O tema do contrato ficou como rascunho e anotou quem mudou.
    assert.deepEqual(await rows('SELECT status, updated_by FROM interview_themes WHERE id = $1', [`contract-${run}`]), [{ status: 'draft', updated_by: 'dev' }]);
    // Quem não está em `users` não pode ser o autor (chave estrangeira): erro do armazenamento.
    await assert.rejects(storage.saveTheme({ ...(await storage.getTheme('screening-call')), id: `contract-ghost-${run}` }, `ghost-${run}`), isStorageError);
  });

  // -------------------------------------------------------------------------
  await test('nível de inglês nas classes: contrato do PostgresStorage (preferência englishLevel e perfis de nível); linhas inválidas são ignoradas; autor que não existe é erro do armazenamento', async () => {
    const lp = await import(pathToFileURL(path.join(root, 'out', 'test-postgres', 'levelProfileContract.mjs')).href);
    const { storage } = makeStorage();
    await lp.levelProfileStorageContract(storage, { userId: 'dev' });
    // O contrato anota quem mudou; depois de apagar, a tabela volta como estava.
    const left = await rows('SELECT level FROM english_level_profiles ORDER BY level');
    // Linhas que não passam na validação (ou com o nível trocado) valem o padrão: a lista as ignora.
    await db.query(`INSERT INTO english_level_profiles (level, data) VALUES ('B1', '{"level":"B1","lixo":true}'::jsonb)`);
    const c2 = (await storage.listLevelProfiles()).length;
    await db.query(`INSERT INTO english_level_profiles (level, data) VALUES ('C2', $1::jsonb)`, [JSON.stringify({ ...(await lp.defaultC1()) })]);
    assert.equal((await storage.listLevelProfiles()).length, c2, 'o perfil do C1 guardado na linha do C2 é ignorado');
    assert.equal((await storage.listLevelProfiles()).some((p) => p.level === 'B1' || p.level === 'C2'), false);
    await db.query("DELETE FROM english_level_profiles WHERE level IN ('B1', 'C2')");
    assert.deepEqual(await rows('SELECT level FROM english_level_profiles ORDER BY level'), left);
    // O CHECK do banco: nível fora da lista não entra nem por SQL.
    await assert.rejects(db.query(`INSERT INTO english_level_profiles (level, data) VALUES ('Z9', '{}'::jsonb)`), /check/i);
    await assert.rejects(db.query("UPDATE user_settings SET english_level = 'Z9' WHERE user_id = 'dev'"), /check/i);
    // Quem não está em `users` não pode ser o autor (chave estrangeira): erro do armazenamento.
    await assert.rejects(storage.saveLevelProfile(await lp.defaultC1(), `ghost-${run}`), isStorageError);
  });

  // -------------------------------------------------------------------------
  // Editor de temas pela API, no Postgres: o `dev` é o admin; uma aluna da tabela `users` (login central falso) não.
  {
    const fake = createFakeLogin();
    const loginInternal = await fake.start();
    const email = `aluna-temas-${run}@example.test`;
    await rows('INSERT INTO users (email, name) VALUES ($1, $2)', [email, 'Aluna dos Temas']);
    const sv = await startServer(
      serverEnv({ LOGIN_URL: 'https://login.bmjtech.test', LOGIN_INTERNAL_URL: loginInternal, IL_PUBLIC_URL: PUBLIC_URL, IL_TRUST_PROXY: '0', IL_DATA_DIR: mkdtempSync(path.join(tmp, 'temas-')) }),
    );
    try {
      const student = fake.addSession({ email, name: 'Aluna dos Temas' });
      await themeApiTests({ test, base: sv.base, admin: 'dev', student, origin: PUBLIC_URL, tag: run, label: 'Postgres', sql: rows });
    } finally {
      await stopServer(sv);
      await fake.stop();
    }
  }

  // -------------------------------------------------------------------------
  await test('documentos do aluno nas classes: migration 7 reescreve o projeto_star antigo, contrato do PostgresStorage e cascata ao apagar o usuário', async () => {
    const dm = await import(pathToFileURL(path.join(root, 'out', 'test-postgres', 'studentDocumentsContract.mjs')).href);
    const docsDb = `${dbName}_docs`;
    await createDatabase(docsDb);
    const peek = new pg.Pool({ connectionString: svc.databaseUrl(docsDb), max: 2 });
    try {
      // A database before migration 7 (1 to 6) with profiles in the old shape, then migration 7.
      assert.ok((await mod.migrate(svc.databaseUrl(docsDb), mod.MIGRATIONS.filter((m) => m.version < 7))).length >= 4);
      const [A, B, C] = ['doc-a', 'doc-b', 'doc-c'];
      await peek.query("INSERT INTO users (id, email, name) VALUES ('doc-a', 'doc-a@example.test', 'A'), ('doc-b', 'doc-b@example.test', 'B'), ('doc-c', 'doc-c@example.test', 'C')");
      const emptyStar = { ...dm.OLD_PROFILE, projeto_star: { situacao: ' ', tarefa: '', acao: '', resultado: '' } };
      const withStories = { ...dm.OLD_PROFILE, stories: [{ id: 'story-7', title: 'Kept', S: 's', T: 't', A: 'a', R: 'r' }] };
      for (const [u, d] of [[A, dm.OLD_PROFILE], [B, emptyStar], [C, withStories]]) {
        await peek.query('INSERT INTO profiles (user_id, data) VALUES ($1, $2::jsonb)', [u, JSON.stringify(d)]);
      }
      // Migration 7 and every later one (8, content_imports, and 9, job_targets, came in later stages).
      assert.deepEqual(await mod.migrate(svc.databaseUrl(docsDb)), mod.MIGRATIONS.filter((m) => m.version >= 7).map((m) => `${m.version} (${m.name})`));
      const data = Object.fromEntries((await peek.query('SELECT user_id, data FROM profiles')).rows.map((r) => [r.user_id, r.data]));
      const { projeto_star: star, ...rest } = dm.OLD_PROFILE;
      assert.deepEqual(data[A], { ...rest, stories: [{ id: 'story-1', title: '', S: star.situacao, T: star.tarefa, A: star.acao, R: star.resultado }] });
      assert.deepEqual(data[B], { ...rest, stories: [] });
      assert.deepEqual(data[C], { ...rest, stories: withStories.stories });
      const docs = makeStorage({ database: docsDb });
      // What the SQL wrote reads back as the read-time migration would have read the old shape.
      assert.deepEqual((await docs.storage.getProfile(A)).profile, dm.validateProfile(dm.OLD_PROFILE));
      assert.deepEqual((await docs.storage.getProfile(B)).profile, dm.validateProfile(emptyStar));
      assert.deepEqual((await docs.storage.getProfile(C)).profile.stories, withStories.stories);

      await dm.studentDocumentsContract(docs.storage, {
        userA: A,
        userB: B,
        writeOldProfile: async (userId, d) => {
          await peek.query('INSERT INTO profiles (user_id, data) VALUES ($1, $2::jsonb) ON CONFLICT (user_id) DO UPDATE SET data = EXCLUDED.data', [userId, JSON.stringify(d)]);
        },
      });
      // The database refuses what the validation would never let through.
      await assert.rejects(peek.query("INSERT INTO student_documents (user_id, kind, markdown) VALUES ('doc-a', 'resume', 'x')"), /student_documents_kind_check/);
      await assert.rejects(peek.query("INSERT INTO student_documents (user_id, kind, markdown) VALUES ('doc-a', 'cv', repeat('a', 30721))"), /student_documents_markdown_check/);
      // Saving for a user that does not exist is a storage error (foreign key), not a validation one.
      await assert.rejects(docs.storage.saveStudentDocument(`ghost-${run}`, 'cv', { markdown: 'x' }), isStorageError);
      // The documents go with the user.
      await docs.storage.saveStudentDocument(A, 'cv', { markdown: '# A' });
      await docs.storage.saveStudentDocument(A, 'linkedin', { markdown: '# A' });
      await docs.storage.saveStudentDocument(B, 'cv', { markdown: '# B' });
      await peek.query("DELETE FROM users WHERE id = 'doc-a'");
      assert.deepEqual((await peek.query('SELECT user_id, kind FROM student_documents')).rows, [{ user_id: B, kind: 'cv' }]);
      assert.equal(docs.logs.some((l) => l.includes('# B')), false, 'no document text in the log');
      await docs.pool.end();
    } finally {
      await peek.end().catch(() => {});
      await dropDatabase(docsDb);
    }
  });

  // -------------------------------------------------------------------------
  // Rascunho de conteúdo (S8a) no PostgresStorage: os mesmos testes do e2e.mjs, conferindo também as linhas.
  await contentDraftingTests({
    test,
    FakeAgent,
    rows,
    tag: String(Date.now()),
    mcpUrl: `${c.base}/mcp`,
    // Um token novo troca o do `dev`: os testes seguintes usam a variável `mcpToken`, então ela é atualizada.
    mcpToken: async () => (mcpToken = (await c.call('POST', '/api/connector/token', 'dev')).json.token),
    call: (m, p, b, who = 'dev') => c.call(m, p, who, b),
  });

  // -------------------------------------------------------------------------
  // Vagas-alvo (S9) no PostgresStorage: o contrato do Storage.jobTargets, as travas do banco e a cascata;
  // depois a API e o cruzamento com o CV (e2e-jobs.mjs) com duas alunas da tabela `users`.
  await test('vagas-alvo nas classes: contrato do PostgresStorage, travas da tabela job_targets e cascata ao apagar o usuário', async () => {
    const jm = await import(pathToFileURL(path.join(root, 'out', 'test-postgres', 'jobTargetsContract.mjs')).href);
    const [A, B] = [`job-a-${run}`, `job-b-${run}`];
    await rows('INSERT INTO users (id, email, name) VALUES ($1, $2, $3), ($4, $5, $6)', [A, `${A}@example.test`, 'A', B, `${B}@example.test`, 'B']);
    const { storage: st, logs } = makeStorage();
    await jm.jobTargetsContract(st, {
      userA: A,
      userB: B,
      writeUnreadable: async (userId) => {
        await rows(
          `INSERT INTO job_targets (id, user_id, title, company, markdown, requirements) VALUES (gen_random_uuid(), $1, 'x', 'x', 'x', '[{"id": "BAD ID"}]'::jsonb)`,
          [userId],
        );
      },
    });
    // The unreadable row is still there (only the store ignores it); then the database locks.
    assert.equal((await rows('SELECT count(*)::int AS n FROM job_targets WHERE user_id = $1', [A]))[0].n, 1);
    const ins = (cols, vals) => db.query(`INSERT INTO job_targets (id, user_id, title, markdown${cols}) VALUES (gen_random_uuid(), $1, 't', 'm'${vals})`, [B]);
    await assert.rejects(ins(', company_mode', ", 'secret'"), /job_targets_company_mode_check/);
    await assert.rejects(ins(', requirements', ", '{}'::jsonb"), /job_targets_requirements_check/);
    await assert.rejects(ins(', match_notes', ", '\"x\"'::jsonb"), /job_targets_match_notes_check/);
    await assert.rejects(db.query("INSERT INTO job_targets (id, user_id, title, markdown) VALUES (gen_random_uuid(), $1, 't', repeat('a', 30721))", [B]), /job_targets_markdown_check/);
    // Saving for a user that does not exist is a storage error (foreign key), not a validation one.
    await assert.rejects(st.jobTargets.create(`ghost-${run}`, jm.sampleJob()), isStorageError);
    // Jobs go with the user.
    await st.jobTargets.create(B, jm.sampleJob('Goes with B'));
    await rows('DELETE FROM users WHERE id = ANY($1)', [[A, B]]);
    assert.equal((await rows('SELECT count(*)::int AS n FROM job_targets WHERE user_id = ANY($1)', [[A, B]]))[0].n, 0);
    assert.equal(logs.some((l) => /Node\.js|Goes with B/.test(l)), false, 'no job text in the log');
  });
  {
    const fake = createFakeLogin();
    const loginInternal = await fake.start();
    const emails = [`aluna-vaga-a-${run}@example.test`, `aluna-vaga-b-${run}@example.test`, `aluna-cv-a-${run}@example.test`, `aluna-cv-b-${run}@example.test`];
    for (const email of emails) await rows('INSERT INTO users (email, name) VALUES ($1, $2)', [email, 'Aluna das Vagas']);
    const sv = await startServer(
      serverEnv({ LOGIN_URL: 'https://login.bmjtech.test', LOGIN_INTERNAL_URL: loginInternal, IL_PUBLIC_URL: PUBLIC_URL, IL_TRUST_PROXY: '0', IL_DATA_DIR: mkdtempSync(path.join(tmp, 'vagas-')) }),
    );
    try {
      const cv = client(sv.base);
      const [A, B, C, D] = emails.map((email) => fake.addSession({ email, name: 'Aluna das Vagas' }));
      const mcpToken = async (who) => (await cv.call('POST', '/api/connector/token', who)).json.token;
      await jobsApiTests({ test, base: sv.base, A, B, mcpToken, rows, label: 'Postgres' });
      await cvStoriesApiTests({ test, base: sv.base, A: C, B: D, mcpToken, rows, label: 'Postgres' });
    } finally {
      await stopServer(sv);
      await fake.stop();
    }
  }

  // -------------------------------------------------------------------------
  await test('opção "Gravar a chamada em vídeo" de um aluno, do começo ao fim: no padrão (sem linha em user_settings) os pedaços são recusados e nenhum vídeo vai para o S3; ligada (também depois de um reinício), o vídeo vai para o S3 e é lido por Range; desligada de novo, a chamada seguinte fica sem vídeo e o vídeo já gravado continua listado e servido; a opção vale como estava no começo da chamada', async () => {
    // Um aluno novo da tabela `users`, num servidor próprio com o login central falso (o `dev` já ligou
    // a opção dele acima). O servidor sobe como todos: sem nada que ligue a gravação.
    const fake = createFakeLogin();
    const loginInternal = await fake.start();
    const email = `aluna-opcao-${run}@example.test`;
    const uid = (await rows('INSERT INTO users (email, name) VALUES ($1, $2) RETURNING id', [email, 'Aluna da Opção']))[0].id;
    const data3 = mkdtempSync(path.join(tmp, 'opcao-'));
    const env = serverEnv({
      IL_DEV_AUTH: '',
      LOGIN_URL: 'https://login.bmjtech.test',
      LOGIN_INTERNAL_URL: loginInternal,
      IL_PUBLIC_URL: PUBLIC_URL,
      IL_TRUST_PROXY: '0',
      IL_DATA_DIR: data3,
    });
    const site = { Origin: PUBLIC_URL };
    let sv = await startServer(env);
    try {
      let cv = client(sv.base);
      const who = fake.addSession({ email, name: 'Aluna da Opção' });
      const webm = bigWebm(root, 1024 * 1024, 400 * 1024);
      const sent = Buffer.concat(webm.pieces);
      assert.ok(webm.pieces.length >= 3);
      const prefixOf = (row) => sessionPrefix(uid, row.folder);
      /** A linha da sessão depois de tudo guardado e de a pasta de trabalho local sumir. */
      const storedRow = async (sid, video) => {
        const row = await until(async () => {
          const r = await sessionRow(sid);
          return r && r.end_reason && (video ? r.video_status === 'stored' : Object.keys(r.stored_files).length === NO_VIDEO_FILES.length) ? r : null;
        }, 20000, `a sessão guardada (${video ? 'com' : 'sem'} vídeo)`);
        await until(() => !workFolders(data3, uid).includes(row.folder), 10000, 'a pasta local apagada');
        return row;
      };
      /** O vídeo de uma sessão lido de volta por Range (começo e meio), igual ao objeto do S3. */
      const rangesFromS3 = async (url, stored, auth = {}) => {
        let m = await cv.media(url, { range: 'bytes=0-99', ...auth });
        assert.equal(m.status, 206);
        assert.equal(m.headers.get('content-range'), `bytes 0-99/${stored.length}`);
        assert.equal(m.headers.get('content-type'), 'video/webm');
        assert.ok(m.body.equals(stored.subarray(0, 100)), 'começo');
        m = await cv.media(url, { range: 'bytes=700000-701999', ...auth });
        assert.equal(m.status, 206);
        assert.equal(m.headers.get('content-range'), `bytes 700000-701999/${stored.length}`);
        assert.ok(m.body.equals(stored.subarray(700000, 702000)), 'meio');
      };
      /** Uma chamada que pediu vídeo e ficou só com a transcrição: nada de vídeo aceito, guardado, listado ou servido. */
      const assertNoVideo = async (call) => {
        assert.deepEqual(call.begin, { ok: true, recId: call.recId, record: false }, 'a interface pediu vídeo e o servidor disse que não');
        assert.deepEqual(call.chunkStatus, webm.pieces.map(() => 403), 'todo pedaço é recusado');
        assert.match(call.chunks[0].error, /não está sendo gravada em vídeo/);
        assert.equal(call.info.state, 'off', call.info.error);
        assert.equal(call.info.video, false);
        assert.equal(call.info.videoUrl, null);
        assert.equal(call.info.downloads.video, null);
        const row = await storedRow(call.sid, false);
        assert.equal(row.user_id, uid);
        assert.equal(row.has_recording, true);
        assert.equal(row.has_video, false);
        assert.equal(row.video_status, 'none');
        assert.equal(row.video_bytes, null);
        assert.deepEqual(Object.keys(row.stored_files).sort(), NO_VIDEO_FILES);
        assert.deepEqual(await storedNames(prefixOf(row)), NO_VIDEO_FILES, 'transcrição, legendas e os dois .json no S3; nenhum gravacao.webm');
        assert.equal(existsSync(path.join(workDir(data3, uid), row.folder)), false, 'e nenhum vídeo ficou esperando no disco');
        const listed = (await cv.call('GET', '/api/sessions', who)).json.find((s) => s.sessionId === call.sid);
        assert.equal(listed.hasVideo, false);
        const rep = (await cv.call('GET', `/api/sessions/${call.sid}`, who)).json;
        assert.equal(rep.recording.state, 'off');
        assert.equal(rep.recording.video, false);
        assert.equal(rep.recording.videoUrl, null);
        assert.equal(rep.recording.downloads.video, null);
        assert.equal(rep.recording.error, null);
        assert.ok(rep.recording.transcript.length >= 2);
        const md = await cv.media(rep.recording.downloads.md);
        assert.equal(md.status, 200);
        assert.match(md.headers.get('content-disposition'), /^attachment; filename="entrevista-.*\.md"$/);
        assert.match(md.body.toString('utf8'), /eight years/);
        const vtt = await cv.media(rep.recording.downloads.vtt);
        assert.equal(vtt.status, 200);
        assert.match(vtt.headers.get('content-disposition'), /^attachment; filename="entrevista-.*\.vtt"$/);
        assert.match(vtt.body.toString('utf8'), /^WEBVTT[\s\S]*<v Angela>[\s\S]*<v Você>/);
        assert.ok(vtt.body.equals(await object(prefixOf(row) + 'legendas.vtt')), 'as legendas baixadas são as do S3');
        assert.equal((await cv.call('GET', `/api/recordings/${call.sid}/video`, who)).status, 404);
        assert.equal((await cv.call('GET', `/api/recordings/${call.sid}/video?download=1`, who)).status, 404);
        return row;
      };
      /** Uma chamada gravada em vídeo: aceita, guardada no S3 com os bytes mandados e lida de volta por Range. */
      const assertVideo = async (call) => {
        assert.deepEqual(call.begin, { ok: true, recId: call.recId, record: true, maxVideoMs: 40 * 60_000, maxVideoMinutes: 40 });
        assert.deepEqual(call.chunkStatus, webm.pieces.map(() => 200));
        assert.equal(call.info.state, 'ready', call.info.error);
        assert.equal(call.info.video, true);
        const row = await storedRow(call.sid, true);
        assert.equal(row.user_id, uid);
        assert.equal(row.has_video, true);
        assert.equal(row.video_status, 'stored');
        assert.deepEqual(await storedNames(prefixOf(row)), VIDEO_FILES);
        const stored = await object(prefixOf(row) + 'gravacao.webm');
        assertSameVideo(stored, sent, 'o vídeo no S3');
        assert.equal(Number(row.video_bytes), stored.length);
        assert.equal(existsSync(path.join(workDir(data3, uid), row.folder)), false, 'a pasta de trabalho local já não existe: o que for lido vem do S3');
        const rep = (await cv.call('GET', `/api/sessions/${call.sid}`, who)).json;
        assert.equal(rep.recording.state, 'ready');
        assert.equal(rep.recording.video, true);
        await rangesFromS3(rep.recording.videoUrl, stored);
        assert.equal(existsSync(path.join(workDir(data3, uid), row.folder)), false, 'ler do S3 não recria a pasta local');
        return { row, stored };
      };

      // ----- Padrão: desligada. Tudo neste bloco acontece ANTES de qualquer PUT /api/settings.
      assert.match(sv.log(), /gravação em vídeo: por aluno \(opção em Configurações, desligada por padrão\)/);
      assert.deepEqual((await cv.call('GET', '/api/config')).json, { login: 'central', devAuth: false });
      assert.equal((await cv.call('GET', '/api/settings')).status, 401);
      assert.deepEqual(await settingsRows([uid]), [], 'o aluno novo não tem linha em user_settings');
      const first = await cv.call('GET', '/api/settings', who);
      assert.equal(first.status, 200);
      assert.deepEqual(first.json, { recordVideo: false, englishLevel: 'A1' });
      assert.deepEqual(await settingsRows([uid]), [], 'ler a opção não cria a linha');
      // Um formato de vídeo que o servidor não aceita só importa quando a chamada teria vídeo: aqui o
      // pedido nem chega a ser recusado por isso (para na sessão, que não existe).
      const badFormat = { sessionId: randomUUID(), record: true, mimeType: 'video/mp4' };
      assert.deepEqual((await cv.call('POST', '/api/recording/begin', who, badFormat)).json, { ok: false, error: 'Sessão de entrevista não encontrada.' });
      let ev = cv.events(who);
      await ev.ready;
      const off1 = await callAskingVideo({ c: cv, token: who, pieces: webm.pieces });
      const rowOff1 = await assertNoVideo(off1);
      // Pedaço para uma gravação que não existe: 404 (e não 403).
      assert.equal((await cv.chunk(randomUUID(), 0, webm.pieces[0], who)).status, 404);
      const evOff = ev.list.filter((e) => e.type === 'recording' && e.info.recId === off1.recId);
      assert.ok(evOff.length >= 2, 'os eventos da gravação chegaram');
      assert.ok(evOff.every((e) => e.info.video === false), 'do começo ao fim a interface sabe que esta chamada não tem vídeo');
      ev.close();
      assert.deepEqual((await cv.call('GET', '/api/sessions', who)).json.map((s) => [s.sessionId, s.hasVideo]), [[off1.sid, false]]);
      assert.deepEqual((await objects(`users/${uid}/`)).filter((o) => o.key.endsWith('.webm')), [], 'nenhum vídeo deste aluno no S3');
      assert.deepEqual(await settingsRows([uid]), [], 'tudo acima aconteceu sem nenhuma linha em user_settings');

      // ----- Ligada.
      // De outro site do domínio (o cookie vale no domínio todo) o pedido é recusado e nada é gravado.
      const foreign = await cv.call('PUT', '/api/settings', who, { recordVideo: true }, { Origin: 'https://outro.bmjtech.test' });
      assert.equal(foreign.status, 403);
      assert.equal(foreign.json.code, 'origem_invalida');
      assert.equal((await cv.call('PUT', '/api/settings', undefined, { recordVideo: true }, site)).status, 401);
      assert.deepEqual(await settingsRows([uid]), []);
      await setRecordVideo(cv, who, true, site);
      const rowOn = await settingsRows([uid]);
      assert.deepEqual(rowOn.map((r) => [r.user_id, r.record_video]), [[uid, true]]);
      assert.deepEqual((await cv.call('GET', '/api/settings', who)).json, { recordVideo: true, englishLevel: 'A1' });
      // Formato inválido: 400 com a mensagem de validação, e a linha fica exatamente como estava (ligada).
      for (const bad of [{ recordVideo: 'sim' }, {}, { recordVideo: 1 }, { recordVideo: null }, { gravar: true }]) {
        const r = await cv.call('PUT', '/api/settings', who, bad, site);
        assert.equal(r.status, 400, JSON.stringify(bad));
        assert.match(r.json.error, /^Configurações inválidas/);
      }
      assert.deepEqual(await settingsRows([uid]), rowOn, 'o pedido inválido não gravou nada');
      assert.deepEqual((await cv.call('GET', '/api/settings', who)).json, { recordVideo: true, englishLevel: 'A1' });
      // Com a opção ligada, pedir vídeo num formato que o servidor não aceita é recusado.
      assert.deepEqual((await cv.call('POST', '/api/recording/begin', who, badFormat, site)).json, { ok: false, error: 'Formato de gravação inválido.' });
      // A opção é do banco: continua ligada depois de um reinício com a pasta de dados apagada.
      await stopServer(sv);
      rmSync(data3, { recursive: true, force: true });
      sv = await startServer(env);
      cv = client(sv.base);
      assert.deepEqual((await cv.call('GET', '/api/settings', who)).json, { recordVideo: true, englishLevel: 'A1' });
      assert.deepEqual(await settingsRows([uid]), rowOn);
      ev = cv.events(who);
      await ev.ready;
      const on = await callAskingVideo({ c: cv, token: who, pieces: webm.pieces, mcpToken: off1.mcpToken });
      const { row: rowVideo, stored } = await assertVideo(on);
      assert.ok(ev.list.filter((e) => e.type === 'recording' && e.info.recId === on.recId).every((e) => e.info.video === true));
      ev.close();
      assert.match(sv.log(), /vídeo de \d,\d MB enviado ao S3 em/);

      // ----- Desligada de novo: a mesma linha, atualizada.
      await setRecordVideo(cv, who, false, site);
      const rowOff = await settingsRows([uid]);
      assert.deepEqual(rowOff.map((r) => [r.user_id, r.record_video]), [[uid, false]], 'uma linha só, agora desligada');
      assert.equal((await rows('SELECT updated_at > $2::timestamptz AS moved FROM user_settings WHERE user_id = $1', [uid, rowOn[0].updated_at]))[0].moved, true, 'updated_at andou');
      assert.deepEqual((await cv.call('GET', '/api/settings', who)).json, { recordVideo: false, englishLevel: 'A1' });
      const off2 = await callAskingVideo({ c: cv, token: who, pieces: webm.pieces, mcpToken: off1.mcpToken });
      await assertNoVideo(off2);
      // O vídeo da chamada gravada antes continua listado, oferecido e servido por Range (do S3).
      let list = (await cv.call('GET', '/api/sessions', who)).json;
      assert.deepEqual(list.map((s) => [s.sessionId, s.hasVideo]), [[off2.sid, false], [on.sid, true], [off1.sid, false]], 'as mais recentes primeiro');
      const repOn = (await cv.call('GET', `/api/sessions/${on.sid}`, who)).json;
      assert.equal(repOn.recording.state, 'ready', 'nada vira "sem vídeo" porque a opção foi desligada');
      assert.equal(repOn.recording.video, true);
      assert.equal(repOn.recording.error, null);
      assert.match(repOn.recording.vtt, /^WEBVTT[\s\S]*<v Angela>/);
      assert.ok(repOn.recording.durationMs > 0);
      await rangesFromS3(repOn.recording.videoUrl, stored);
      await rangesFromS3(`/api/recordings/${on.sid}/video`, stored, { token: who });
      const dl = await cv.media(repOn.recording.downloads.video, { range: 'bytes=0-9' });
      assert.equal(dl.status, 206);
      assert.match(dl.headers.get('content-disposition'), /^attachment; filename="entrevista-.*\.webm"$/);
      assert.equal((await sessionRow(on.sid)).video_status, 'stored');
      assert.deepEqual((await objects(`users/${uid}/`)).filter((o) => o.key.endsWith('.webm')).map((o) => o.key), [prefixOf(rowVideo) + 'gravacao.webm'], 'só o vídeo da chamada gravada com a opção ligada');
      assert.deepEqual(await storedNames(prefixOf(rowOff1)), NO_VIDEO_FILES, 'a primeira chamada continua sem vídeo');

      // ----- A opção vale como estava no começo da chamada: desligar no meio não corta o vídeo dela.
      await setRecordVideo(cv, who, true, site);
      const frozen = await callAskingVideo({
        c: cv,
        token: who,
        pieces: webm.pieces,
        mcpToken: off1.mcpToken,
        afterBegin: async () => {
          await setRecordVideo(cv, who, false, site);
          assert.deepEqual((await cv.call('GET', '/api/settings', who)).json, { recordVideo: false, englishLevel: 'A1' });
        },
      });
      await assertVideo(frozen);
      assert.deepEqual((await settingsRows([uid])).map((r) => r.record_video), [false]);
      list = (await cv.call('GET', '/api/sessions', who)).json;
      assert.deepEqual(list.map((s) => [s.sessionId, s.hasVideo]), [[frozen.sid, true], [off2.sid, false], [on.sid, true], [off1.sid, false]]);
      assert.equal((await rows('SELECT count(*)::int AS n FROM user_settings WHERE user_id = $1', [uid]))[0].n, 1);
      assert.deepEqual(workFolders(data3, uid), []);
      noSecrets(sv.log());
    } finally {
      await stopServer(sv);
      await fake.stop();
    }
  });

  // -------------------------------------------------------------------------
  await test('S3 fora do ar no fim da entrevista: tudo fica na pasta local e é servido dela; depois de um reinício, a varredura reenvia', async () => {
    // O `dev` ligou a opção no teste da entrevista completa; ela continua ligada no banco.
    assert.deepEqual((await c.call('GET', '/api/settings', 'dev')).json, { recordVideo: true, englishLevel: 'A1' });
    s3Proxy.down();
    const webm = bigWebm(root, 100_000);
    const call = await recordedCall({ c, token: 'dev', FakeAgent, pieces: webm.pieces, mcpToken, endFirst: true });
    assert.equal(call.info.state, 'ready', call.info.error);
    await until(() => /envio da sessão falhou \(O servidor de arquivos \(S3\) falhou ao enviar um arquivo \([^)]*\)\.\); nova tentativa em 2 s/.test(srv.log()), 15000, 'a primeira tentativa de envio falhar');
    assert.equal(await sessionRow(call.sid), null, 'sem os arquivos no S3 a linha não é gravada');
    const folders = workFolders(dataDir, 'dev');
    assert.equal(folders.length, 1);
    assert.deepEqual(readdirSync(path.join(workDir(dataDir, 'dev'), folders[0])).sort(), VIDEO_FILES);
    // Enquanto isso o aluno não perde nada: lista, relatório e vídeo saem da pasta local.
    const list = (await c.call('GET', '/api/sessions', 'dev')).json;
    assert.equal(list[0].sessionId, call.sid);
    const rep = await c.call('GET', `/api/sessions/${call.sid}`, 'dev');
    assert.equal(rep.status, 200);
    assert.ok(rep.json.transcript.some((t) => /eight years/.test(t.text)));
    assert.equal((await c.media(rep.json.recording.videoUrl, { range: 'bytes=0-9' })).status, 206);
    // As sessões já guardadas continuam listadas (o banco está no ar), mas o arquivo delas não vem.
    assert.ok(list.some((s) => s.sessionId === call1.sid));
    const gone = await c.media(`/api/recordings/${call1.sid}/transcript.md`, { token: 'dev' }).catch((e) => ({ failed: e }));
    assert.ok(gone.failed || gone.status !== 200 || gone.body.length === 0, 'com o S3 fora do ar o arquivo não é servido pela metade como se estivesse inteiro');
    noSecrets(srv.log());

    // O servidor é desligado com o envio pendente; o S3 volta; a subida seguinte reenvia.
    await stopServer(srv);
    s3Proxy.up();
    srv = await startServer(serverEnv());
    c = client(srv.base);
    assert.deepEqual((await c.call('GET', '/api/settings', 'dev')).json, { recordVideo: true, englishLevel: 'A1' });
    const row = await until(async () => {
      const r = await sessionRow(call.sid);
      return r && r.video_status === 'stored' ? r : null;
    }, 20000, 'a sessão reenviada');
    assert.match(srv.log(), /1 pasta\(s\) de sessão ficaram em disco da última execução: reenviando/);
    await until(() => workFolders(dataDir, 'dev').length === 0, 10000, 'a pasta local apagada');
    assert.equal(row.folder, folders[0]);
    assert.equal(row.end_reason, 'user_ended');
    assert.equal((await objects(sessionPrefix('dev', row.folder))).length, 5);
    assert.equal((await c.media(`/api/recordings/${call.sid}/transcript.md`, { token: 'dev' })).status, 200);
    assert.equal((await c.media(`/api/recordings/${call1.sid}/transcript.md`, { token: 'dev' })).status, 200);
  });

  // -------------------------------------------------------------------------
  await test('envio do vídeo interrompido no meio: transcrição e linha gravadas, vídeo só no disco com aviso (nada parcial no S3); a subida seguinte envia o vídeo', async () => {
    assert.deepEqual((await c.call('GET', '/api/settings', 'dev')).json, { recordVideo: true, englishLevel: 'A1' }, 'a opção do `dev` continua ligada');
    s3Proxy.state.cutAt = 1024 * 1024; // corta qualquer conexão que mande mais de 1 MiB
    const webm = bigWebm(root, 6.8 * 1024 * 1024);
    const call = await recordedCall({ c, token: 'dev', FakeAgent, pieces: webm.pieces, mcpToken });
    assert.equal(call.info.state, 'ready', call.info.error);
    const row = await until(async () => {
      const r = await sessionRow(call.sid);
      return r && r.end_reason && r.video_status === 'local' ? r : null;
    }, 30000, 'a linha com o vídeo ainda local');
    assert.ok(s3Proxy.state.cuts >= 1, 'o envio foi mesmo cortado no meio');
    assert.match(srv.log(), /vídeo de \d,\d MB não foi para o S3 \([^)]*\): fica só no disco até a próxima subida/);
    assert.equal(row.has_video, true);
    assert.equal(Number(row.video_bytes), webm.bytes + DURATION_PATCH);
    assert.deepEqual(Object.keys(row.stored_files).sort(), NO_VIDEO_FILES);
    const dir = path.join(workDir(dataDir, 'dev'), row.folder);
    await until(() => readdirSync(dir).length === 1, 10000, 'só o vídeo no disco');
    assert.deepEqual(readdirSync(dir), ['gravacao.webm']);
    assert.deepEqual(await storedNames(sessionPrefix('dev', row.folder)), NO_VIDEO_FILES, 'nada parcial no S3');
    await until(async () => /ainda não foi para o armazenamento definitivo/.test((await c.call('GET', '/api/recording/info', 'dev')).json.error ?? ''), 5000, 'o aviso no estado da gravação');
    // Relatório: transcrição do S3, vídeo da cópia local.
    let rep = (await c.call('GET', `/api/sessions/${call.sid}`, 'dev')).json;
    assert.match(rep.recording.vtt, /Angela/);
    const local = readFileSync(path.join(dir, 'gravacao.webm'));
    let m = await c.media(rep.recording.videoUrl, { range: 'bytes=0-99' });
    assert.equal(m.status, 206);
    assert.ok(m.body.equals(local.subarray(0, 100)));
    assert.equal((await c.call('GET', '/api/sessions', 'dev')).json.find((s) => s.sessionId === call.sid).hasVideo, true);

    s3Proxy.state.cutAt = null;
    await restart();
    assert.deepEqual((await c.call('GET', '/api/settings', 'dev')).json, { recordVideo: true, englishLevel: 'A1' });
    await until(async () => (await sessionRow(call.sid)).video_status === 'stored', 20000, 'o vídeo reenviado');
    assert.match(srv.log(), /1 pasta\(s\) de sessão ficaram em disco/);
    await until(() => workFolders(dataDir, 'dev').length === 0, 10000, 'a pasta local apagada');
    assert.equal(sha(await object(sessionPrefix('dev', row.folder) + 'gravacao.webm')), sha(local));
    rep = (await c.call('GET', `/api/sessions/${call.sid}`, 'dev')).json;
    assert.equal(rep.recording.error, null);
    m = await c.media(rep.recording.videoUrl, { range: 'bytes=5000000-5000099' });
    assert.equal(m.status, 206);
    assert.ok(m.body.equals(local.subarray(5000000, 5000100)));

    // A cópia local some sem o vídeo ter subido: a transcrição continua e o aviso muda.
    s3Proxy.state.cutAt = 1024 * 1024;
    const call2 = await recordedCall({ c, token: 'dev', FakeAgent, pieces: webm.pieces, mcpToken, endFirst: true });
    const row2 = await until(async () => {
      const r = await sessionRow(call2.sid);
      return r && r.video_status === 'local' && Object.keys(r.stored_files).length === 4 ? r : null;
    }, 30000, 'a segunda linha');
    const dir2 = path.join(workDir(dataDir, 'dev'), row2.folder);
    await until(() => existsSync(dir2) && readdirSync(dir2).length === 1, 10000, 'só o vídeo no disco (2)');
    s3Proxy.state.cutAt = null;
    rmSync(dir2, { recursive: true, force: true });
    assert.equal((await c.call('GET', '/api/sessions', 'dev')).json.find((s) => s.sessionId === call2.sid).hasVideo, false);
    rep = (await c.call('GET', `/api/sessions/${call2.sid}`, 'dev')).json;
    assert.equal(rep.recording.videoUrl, null);
    assert.equal(rep.recording.video, true, 'a chamada foi gravada em vídeo; ele é que se perdeu');
    assert.match(rep.recording.error, /não está mais disponível; a transcrição continua guardada/);
    assert.ok(rep.recording.transcript.length > 0);
  });

  // -------------------------------------------------------------------------
  await test('Postgres e S3 fora do ar, nas classes: toda falha é StorageError com `cause`, sem endereço nem credencial; perfil e opção inválidos continuam sendo erro de validação', async () => {
    const { storage, users, logs } = makeStorage({ viaProxy: true, retryWaitsMs: [50, 50] });
    assert.equal((await storage.getProfile('dev')).profile.nome, 'Aluna Dev');
    assert.deepEqual(await storage.getSettings('dev'), { recordVideo: true, englishLevel: 'A1' });
    const devSettings = await settingsRows(['dev']);
    const hash = (await rows('SELECT token_hash FROM connector_tokens WHERE user_id = $1', ['dev']))[0].token_hash;
    const folder1 = (await sessionRow(call1.sid)).folder;

    pgProxy.down();
    for (const [what, fn] of [
      ['getProfile', () => storage.getProfile('dev')],
      ['saveProfile', () => storage.saveProfile('dev', { nome: 'x' })],
      ['getSettings', () => storage.getSettings('dev')],
      // O mesmo valor que já está no banco: se um dia chegasse a gravar, não mudaria a opção do `dev`.
      ['saveSettings', () => storage.saveSettings('dev', { recordVideo: true })],
      ['getConnectorToken', () => storage.getConnectorToken('dev')],
      ['setConnectorToken', () => storage.setConnectorToken('dev', hash)],
      ['findUserByTokenHash', () => storage.findUserByTokenHash(hash)],
      ['listSessions', () => storage.listSessions('dev')],
      ['findSession', () => storage.findSession('dev', call1.sid)],
      ['readSessionFile', () => storage.readSessionFile('dev', folder1, 'transcricao.md')],
      ['openSessionFile', () => storage.openSessionFile('dev', folder1, 'gravacao.webm')],
      ['users.findByEmail', () => users.findByEmail('dev@localhost')],
      ['users.findById', () => users.findById('dev')],
    ]) {
      await assert.rejects(fn(), (e) => isStorageError(e) && /^O Postgres falhou ao /.test(e.message) && mod.isTransient(e), what);
    }
    await assert.rejects(storage.saveProfile('dev', { stack: 'x' }), (e) => e.name === 'Error' && /Campo "stack"/.test(e.message));
    await assert.rejects(storage.saveSettings('dev', { recordVideo: 'sim' }), (e) => e.name === 'Error' && /^Configurações inválidas/.test(e.message));
    // Um envio com o banco fora do ar: tenta de novo (as esperas aqui são curtas) e deixa a pasta no disco.
    const s = sessionFiles({ marker: 'banco fora do ar' });
    const dir = path.join(storage.sessionsDir('dev'), stampFolder(s.startedAt));
    writeFolder(dir, s.files);
    await assert.rejects(storage.persistSession('dev', dir, [], { final: true }), isStorageError);
    assert.equal(logs.filter((l) => /envio da sessão falhou .*nova tentativa/.test(l)).length, 2);
    assert.equal(readdirSync(dir).length, 4, 'nada foi apagado do disco');
    pgProxy.up();
    assert.equal((await storage.getProfile('dev')).profile.nome, 'Aluna Dev', 'o pool se recupera sozinho');
    assert.deepEqual(await settingsRows(['dev']), devSettings, 'a opção do `dev` ficou como estava');

    s3Proxy.down();
    await assert.rejects(storage.readSessionFile('dev', folder1, 'transcricao.md'), (e) => isStorageError(e) && /^O servidor de arquivos \(S3\) falhou ao ler um arquivo/.test(e.message) && mod.isTransient(e));
    const h = await storage.openSessionFile('dev', folder1, 'gravacao.webm');
    await assert.rejects(
      (async () => {
        for await (const _ of h.stream(0, 99));
      })(),
      isStorageError,
    );
    await assert.rejects(storage.persistSession('dev', dir, [], { final: true }), isStorageError);
    assert.equal(await sessionRow(s.sessionId), null);
    s3Proxy.up();
    assert.deepEqual(await storage.persistSession('dev', dir, [], { final: true }), { note: null });
    assert.equal(existsSync(dir), false);
    assert.equal((await sessionRow(s.sessionId)).user_id, 'dev');
  });

  // -------------------------------------------------------------------------
  await test('Postgres fora do ar, pela API: 503 com aviso genérico (e não 500), o servidor continua de pé e volta sozinho; uma chamada que começa nessa hora fica só com a transcrição', async () => {
    assert.equal((await c.call('GET', '/api/profile', 'dev')).status, 200);
    const reads = [];
    let begun = null;
    pgProxy.down();
    try {
      for (const [m, p, body] of [
        ['GET', '/api/profile'],
        ['GET', '/api/sessions'],
        ['PUT', '/api/profile', { nome: 'x' }],
        ['GET', `/api/sessions/${randomUUID()}`],
        ['GET', '/api/settings'],
        ['PUT', '/api/settings', { recordVideo: false }],
        ['GET', '/api/system-settings'],
        // O `dev` é admin: o pedido chega ao armazenamento (o mesmo valor que já está no banco).
        ['PUT', '/api/system-settings', { recordingMaxMinutes: 40 }],
      ]) {
        reads.push([`${m} ${p.replace(/[0-9a-f-]{36}/, '<id>')}`, await c.call(m, p, 'dev', body)]);
      }
      // Começo de uma chamada com o banco fora do ar: a opção do `dev` está ligada, mas não dá para lê-la.
      // A gravação começa mesmo assim, só com a transcrição (que não depende do banco).
      begun = await c.call('POST', '/api/recording/begin', 'dev', { sessionId: null, record: true, mimeType: 'video/webm' });
      assert.equal((await c.call('GET', '/api/health')).status, 200, 'o servidor continua de pé');
    } finally {
      pgProxy.up();
    }
    assert.equal(begun.status, 200, JSON.stringify(begun.json));
    assert.equal(begun.json.ok, true, JSON.stringify(begun.json));
    assert.equal(begun.json.record, false, 'sem conseguir ler a opção, a chamada não é gravada em vídeo');
    assert.match(srv.log(), /não foi possível ler a opção de gravar em vídeo/);
    assert.equal((await c.chunk(begun.json.recId, 0, Buffer.from('pedaço'), 'dev')).status, 403, 'e os pedaços são recusados');
    assert.equal((await c.call('POST', '/api/recording/stop', 'dev', { recId: begun.json.recId, measuredMs: null, chunks: 0 })).status, 200);
    await until(async () => (await c.call('GET', '/api/recording/info', 'dev')).json?.state === 'off', 5000, 'a gravação só de transcrição fechada');
    for (const [what, r] of reads) {
      noSecrets(JSON.stringify(r.json), 'a resposta');
      assert.ok(r.status >= 400, `${what}: nunca um 200 com dados inventados (veio ${r.status})`);
    }
    await until(async () => (await c.call('GET', '/api/profile', 'dev')).status === 200, 10000, 'o banco de volta');
    assert.equal((await c.call('GET', '/api/profile', 'dev')).json.profile.nome, 'Aluna Dev', 'nada foi gravado durante a queda');
    assert.deepEqual((await c.call('GET', '/api/settings', 'dev')).json, { recordVideo: true, englishLevel: 'A1' }, 'nem a opção de vídeo: o PUT que pedia para desligar não gravou');
    assert.equal(srv.proc.exitCode, null, 'a queda das conexões não derrubou o processo');
    noSecrets(srv.log());
    for (const [what, r] of reads) {
      assert.equal(r.status, 503, `${what}: ${JSON.stringify(r.json)}`);
      assert.match(r.json.error, /não respondeu agora|Tente de novo/);
    }
  });

  // -------------------------------------------------------------------------
  await test('login central com a tabela users: quem entra é achado pelo e-mail (sem diferenciar maiúsculas), cada aluno só vê o que é seu (a opção de vídeo ligada pela A não vale para o B: a chamada dele fica sem vídeo) e conta fora da tabela leva 403 sem gravar nada', async () => {
    const fake = createFakeLogin();
    const loginInternal = await fake.start();
    const emailA = `aluna-a-${run}@example.test`;
    const emailB = `aluno-b-${run}@example.test`;
    const emailOut = `visita-${run}@example.test`;
    const data2 = mkdtempSync(path.join(tmp, 'login-'));
    // A é o usuário inicial (cadastrado na subida); B é uma linha comum da tabela.
    await db.query('INSERT INTO users (email, name) VALUES ($1, $2)', [emailB, 'Aluno B']);
    const s2 = await startServer(
      serverEnv({
        IL_DEV_AUTH: '',
        LOGIN_URL: 'https://login.bmjtech.test',
        LOGIN_INTERNAL_URL: loginInternal,
        IL_PUBLIC_URL: PUBLIC_URL,
        IL_TRUST_PROXY: '0',
        IL_DATA_DIR: data2,
        SEED_ADMIN_EMAIL: emailA,
        SEED_ADMIN_NAME: 'Aluna A',
      }),
    );
    try {
      const c2 = client(s2.base);
      assert.match(s2.log(), /dados: Postgres \+ S3/);
      assert.deepEqual((await c2.call('GET', '/api/config')).json, { login: 'central', devAuth: false });
      const a = fake.addSession({ email: emailA.toUpperCase(), name: 'Nome no login central' });
      const b = fake.addSession({ email: emailB, name: 'B no login central' });
      const out = fake.addSession({ email: emailOut, name: 'Visita' });

      const rows = (await db.query('SELECT id, email, name FROM users WHERE email = ANY($1) ORDER BY email', [[emailA, emailB, emailOut]])).rows;
      assert.deepEqual(rows.map((r) => r.email), [emailA, emailB], 'a visita não está na tabela');
      const [rowA, rowB] = rows;
      const meA = await c2.call('GET', '/api/me', a);
      assert.equal(meA.status, 200, JSON.stringify(meA.json));
      // O id, o e-mail e o nome são os da tabela deste sistema, não os da conta do login central.
      assert.deepEqual(meA.json, { userId: rowA.id, email: emailA, name: 'Aluna A', admin: true });
      assert.deepEqual((await c2.call('GET', '/api/me', b)).json, { userId: rowB.id, email: emailB, name: 'Aluno B', admin: false });
      // O login de desenvolvimento não existe aqui, mesmo com a linha `dev` na tabela.
      assert.equal((await c2.call('GET', '/api/me', 'dev')).status, 401);

      // Conta do login central que não está na tabela: 403 em tudo, e nada é gravado para ela.
      const usersBefore = Number((await db.query('SELECT count(*) FROM users')).rows[0].count);
      const settingsBefore = await db.query('SELECT user_id, record_video, updated_at::text FROM user_settings ORDER BY user_id');
      for (const [m, p, body] of [
        ['GET', '/api/me'],
        ['GET', '/api/profile'],
        ['PUT', '/api/profile', { nome: 'Visita' }],
        ['POST', '/api/connector/token'],
        ['GET', '/api/sessions'],
        ['GET', '/api/settings'],
        ['PUT', '/api/settings', { recordVideo: true }],
      ]) {
        const r = await c2.call(m, p, out, body);
        assert.equal(r.status, 403, `${m} ${p}`);
        assert.equal(r.json.code, 'sem_acesso');
      }
      assert.equal(Number((await db.query('SELECT count(*) FROM users')).rows[0].count), usersBefore, 'o login não cadastra ninguém');
      assert.deepEqual((await db.query('SELECT user_id, record_video, updated_at::text FROM user_settings ORDER BY user_id')).rows, settingsBefore.rows, 'nem grava preferência de quem não é aluno');

      // Perfil e token do conector: cada um na sua linha.
      assert.equal((await c2.call('PUT', '/api/profile', a, { nome: 'Perfil da A' })).status, 200);
      assert.equal((await c2.call('PUT', '/api/profile', b, { nome: 'Perfil do B' })).status, 200);
      assert.equal((await c2.call('GET', '/api/profile', a)).json.profile.nome, 'Perfil da A');
      assert.equal((await c2.call('GET', '/api/profile', b)).json.profile.nome, 'Perfil do B');
      const profiles = (await db.query('SELECT user_id, data FROM profiles WHERE user_id = ANY($1)', [[rowA.id, rowB.id]])).rows;
      assert.deepEqual(Object.fromEntries(profiles.map((r) => [r.user_id, r.data.nome])), { [rowA.id]: 'Perfil da A', [rowB.id]: 'Perfil do B' });

      // Opção de gravar em vídeo: os dois começam no padrão (desligada, sem linha). Só a A liga a dela.
      assert.deepEqual((await c2.call('GET', '/api/settings', a)).json, { recordVideo: false, englishLevel: 'A1' });
      assert.deepEqual((await c2.call('GET', '/api/settings', b)).json, { recordVideo: false, englishLevel: 'A1' });
      assert.deepEqual(await settingsRows([rowA.id, rowB.id]), []);
      await setRecordVideo(c2, a, true);
      assert.deepEqual((await c2.call('GET', '/api/settings', a)).json, { recordVideo: true, englishLevel: 'A1' });
      assert.deepEqual((await c2.call('GET', '/api/settings', b)).json, { recordVideo: false, englishLevel: 'A1' }, 'a opção da A não vale para o B');

      // Uma entrevista de verdade da A (com vídeo): a linha e os arquivos ficam com o id dela.
      const callA = await callAskingVideo({
        c: c2,
        token: a,
        pieces: [fixture],
        // Com a gravação da A aberta, o B não consegue mandar pedaço para ela (nem sabendo o id).
        afterBegin: async ({ recId }) => assert.equal((await c2.chunk(recId, 0, Buffer.from('pedaço do B'), b)).status, 404),
      });
      assert.deepEqual(callA.begin, { ok: true, recId: callA.recId, record: true, maxVideoMs: 40 * 60_000, maxVideoMinutes: 40 });
      assert.deepEqual(callA.chunkStatus, [200]);
      assert.equal(callA.info.state, 'ready', callA.info.error);
      assert.equal(callA.info.video, true);
      const row = await until(async () => {
        const r = await sessionRow(callA.sid);
        return r && r.video_status === 'stored' && r.end_reason ? r : null;
      }, 20000, 'a sessão da A guardada');
      assert.equal(row.user_id, rowA.id);
      assert.deepEqual(await storedNames(sessionPrefix(rowA.id, row.folder)), VIDEO_FILES);
      const videoA = await object(sessionPrefix(rowA.id, row.folder) + 'gravacao.webm');
      assertSameVideo(videoA, fixture, 'o vídeo da A no S3');
      assert.equal((await objects(`users/${rowB.id}/`)).length, 0, 'nada foi parar na pasta do B');
      assert.equal((await db.query('SELECT user_id FROM connector_tokens WHERE user_id = ANY($1)', [[rowA.id, rowB.id]])).rows.map((r) => r.user_id).join(), rowA.id, 'só a A gerou token');
      await until(() => workFolders(data2, rowA.id).length === 0, 10000, 'a pasta local da A apagada');

      // A vê a sessão dela (lista, relatório e vídeo do S3); o B não vê nada dela.
      assert.deepEqual((await c2.call('GET', '/api/sessions', a)).json.map((s) => s.sessionId), [callA.sid]);
      const repA = await c2.call('GET', `/api/sessions/${callA.sid}`, a);
      assert.equal(repA.status, 200);
      assert.equal((await c2.media(`/api/recordings/${callA.sid}/video`, { token: a, range: 'bytes=0-3' })).status, 206);
      assert.deepEqual((await c2.call('GET', '/api/sessions', b)).json, []);
      assert.equal((await c2.call('GET', `/api/sessions/${callA.sid}`, b)).status, 404);
      for (const kind of ['video', 'vtt', 'transcript.md']) {
        assert.equal((await c2.media(`/api/recordings/${callA.sid}/${kind}`, { token: b })).status, 404, kind);
      }
      // O token do conector da A é dela: o agente entra como A, e o B continua sem token.
      const hash = createHash('sha256').update(callA.mcpToken).digest('hex');
      assert.equal((await db.query('SELECT user_id FROM connector_tokens WHERE token_hash = $1', [hash])).rows[0].user_id, rowA.id);
      // As sessões do usuário `dev` (dos testes acima) também não aparecem para ninguém daqui.
      assert.equal((await c2.call('GET', `/api/sessions/${call1.sid}`, a)).status, 404);

      // O B, no padrão, faz a chamada dele pedindo vídeo: o servidor recusa, por mais que a A grave.
      assert.deepEqual((await c2.call('GET', '/api/settings', b)).json, { recordVideo: false, englishLevel: 'A1' });
      const callB = await callAskingVideo({ c: c2, token: b, pieces: [fixture] });
      assert.deepEqual(callB.begin, { ok: true, recId: callB.recId, record: false });
      assert.deepEqual(callB.chunkStatus, [403]);
      assert.equal(callB.info.state, 'off', callB.info.error);
      assert.equal(callB.info.video, false);
      assert.equal(callB.info.videoUrl, null);
      const rowCallB = await until(async () => {
        const r = await sessionRow(callB.sid);
        return r && r.end_reason && Object.keys(r.stored_files).length === NO_VIDEO_FILES.length ? r : null;
      }, 20000, 'a sessão do B guardada');
      await until(() => workFolders(data2, rowB.id).length === 0, 10000, 'a pasta local do B apagada');
      assert.equal(rowCallB.user_id, rowB.id);
      assert.equal(rowCallB.has_video, false);
      assert.equal(rowCallB.video_status, 'none');
      // No S3: nenhum gravacao.webm no prefixo do B; o da A continua lá, intacto.
      assert.deepEqual((await objects(`users/${rowB.id}/`)).map((o) => o.key), NO_VIDEO_FILES.map((n) => sessionPrefix(rowB.id, rowCallB.folder) + n));
      assert.deepEqual((await objects(`users/${rowA.id}/`)).filter((o) => o.key.endsWith('.webm')).map((o) => o.key), [sessionPrefix(rowA.id, row.folder) + 'gravacao.webm']);
      assert.ok((await object(sessionPrefix(rowA.id, row.folder) + 'gravacao.webm')).equals(videoA));
      assert.equal((await c2.call('GET', `/api/recordings/${callB.sid}/video`, b)).status, 404);
      assert.equal((await c2.media(`/api/recordings/${callA.sid}/video`, { token: a, range: 'bytes=0-3' })).status, 206);
      // Cada um lista só a sua chamada, e a tabela das preferências só tem a linha da A (ligada).
      assert.deepEqual((await c2.call('GET', '/api/sessions', a)).json.map((s) => [s.sessionId, s.hasVideo]), [[callA.sid, true]]);
      assert.deepEqual((await c2.call('GET', '/api/sessions', b)).json.map((s) => [s.sessionId, s.hasVideo]), [[callB.sid, false]]);
      assert.equal((await c2.call('GET', `/api/sessions/${callB.sid}`, a)).status, 404);
      assert.deepEqual((await settingsRows([rowA.id, rowB.id])).map((r) => [r.user_id, r.record_video]), [[rowA.id, true]], 'o B nunca ganhou linha em user_settings');
      assert.deepEqual((await c2.call('GET', '/api/settings', b)).json, { recordVideo: false, englishLevel: 'A1' });
      noSecrets(s2.log());
    } finally {
      await stopServer(s2);
      await fake.stop();
    }
  });

  // -------------------------------------------------------------------------
  await test('admin do sistema no banco: coluna is_admin, o usuário de SEED_ADMIN_EMAIL e o `dev` são admins e toda linha inserida por SQL (os alunos dos testes acima) não é; /api/me reflete', async () => {
    const col = await rows("SELECT data_type AS type, is_nullable AS nullable, column_default AS def FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'is_admin'");
    assert.deepEqual(col, [{ type: 'boolean', nullable: 'NO', def: 'false' }]);
    const flags = await adminFlags(db);
    const admins = Object.entries(flags).filter(([, v]) => v).map(([k]) => k).sort();
    // Admins desta execução: o `dev`, o SEED_ADMIN_EMAIL da primeira subida e o da subida do login central.
    assert.deepEqual(admins, [`aluna-a-${run}@example.test`, 'dev@localhost', seedEmail.toLowerCase()].sort());
    assert.ok(Object.keys(flags).length >= 6, 'há bastante linha comum para a conferência valer');
    assert.equal(flags[`aluno-b-${run}@example.test`], false, 'linha inserida por SQL não é admin');
    assert.equal(flags[`outro-${run}@example.test`], false);
    assert.deepEqual((await c.call('GET', '/api/me', 'dev')).json, { userId: 'dev', email: 'dev@localhost', name: 'Dev', admin: true });
    // Nas classes: a leitura do usuário traz a marca.
    const { users } = makeStorage();
    assert.equal((await users.findByEmail(seedEmail)).admin, true);
    assert.equal((await users.findByEmail(`aluno-b-${run}@example.test`)).admin, false);
    assert.equal((await users.findById('dev')).admin, true);
  });

  // -------------------------------------------------------------------------
  await test('promoção na subida de um banco que já tinha as migrations 1 e 2 (como a produção): só a 3 é aplicada e o usuário de SEED_ADMIN_EMAIL é promovido; o aluno comum, o `dev` e uma linha de SQL não; segunda subida não muda nada; ninguém é rebaixado; o `dev` é promovido só com o login de desenvolvimento', async () => {
    const upDb = `${dbName}_up`;
    await createDatabase(upDb);
    const peek = new pg.Pool({ connectionString: svc.databaseUrl(upDb), max: 3 });
    const fake = createFakeLogin();
    const loginInternal = await fake.start();
    const ownerEmail = `dona-antiga-${run}@example.test`;
    const studentEmail = `aluno-antigo-${run}@example.test`;
    const sqlEmail = `linha-sql-${run}@example.test`;
    let sv = null;
    try {
      // O estado de produção: só as migrations 1 e 2, com os usuários já cadastrados (sem a coluna is_admin).
      assert.deepEqual(await mod.migrate(svc.databaseUrl(upDb), mod.MIGRATIONS.filter((m) => m.version <= 2)), ['1 (esquema_inicial)', '2 (preferencias_do_usuario)']);
      assert.deepEqual((await peek.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'users' ORDER BY ordinal_position")).rows.map((r) => r.column_name), ['id', 'email', 'name', 'created_at']);
      assert.equal((await peek.query("SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name = 'system_settings'")).rows[0].n, 0);
      await peek.query('INSERT INTO users (email, name) VALUES ($1, $2), ($3, $4)', [ownerEmail, 'Dona Antiga', studentEmail, 'Aluno Antigo']);
      await peek.query("INSERT INTO users (id, email, name) VALUES ('dev', 'dev@localhost', 'Dev')");
      const snapshot = async () => (await peek.query('SELECT id, email, name, created_at::text AS created_at FROM users ORDER BY email')).rows;
      const before = await snapshot();
      assert.equal(before.length, 3);

      const env = serverEnv({
        DATABASE_URL: svc.databaseUrl(upDb, pgProxy.port),
        IL_DEV_AUTH: '',
        LOGIN_URL: 'https://login.bmjtech.test',
        LOGIN_INTERNAL_URL: loginInternal,
        IL_PUBLIC_URL: PUBLIC_URL,
        IL_TRUST_PROXY: '0',
        IL_DATA_DIR: mkdtempSync(path.join(tmp, 'subida-')),
        SEED_ADMIN_EMAIL: ownerEmail.toUpperCase(),
        SEED_ADMIN_NAME: 'Outro Nome',
      });
      const boot = async () => {
        await stopServer(sv);
        sv = await startServer(env);
        return { log: sv.log(), cl: client(sv.base) };
      };
      const same = async (what) => assert.deepEqual((await snapshot()).filter((u) => u.email !== sqlEmail), before, `${what}: id, e-mail, nome e data de cadastro ficaram como estavam`);

      // 1ª subida: aplica só a 3 e promove o usuário inicial.
      let { log, cl } = await boot();
      assert.match(log, /migrations aplicadas: 3 \(admin_e_configuracao_do_sistema\), 4 \(temas_de_entrevista\), 5 \(perfis_de_nivel\), 6 \(contexto_da_sessao\), 7 \(documentos_do_aluno\), 8 \(importacoes_de_conteudo\), 9 \(vagas_alvo\), 10 \(temas_embutidos_oferecidos\)\n/);
      assert.doesNotMatch(log, /1 \(esquema_inicial\)|2 \(preferencias_do_usuario\)/, 'as migrations 1 e 2 não rodaram de novo');
      assert.match(log, /\[dados\] cadastrado: usuário inicial \(SEED_ADMIN_EMAIL\) promovido a admin\n/);
      assert.doesNotMatch(log, /usuário de desenvolvimento/, 'o dev só é promovido com o login de desenvolvimento ligado');
      assert.equal(log.toLowerCase().includes(ownerEmail), false, 'o e-mail não vai para o log');
      noSecrets(log);
      assert.deepEqual(await adminFlags(peek), { 'dev@localhost': false, [ownerEmail]: true, [studentEmail]: false });
      await same('1ª subida');
      assert.deepEqual((await peek.query('SELECT version FROM schema_migrations ORDER BY version')).rows, [{ version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }, { version: 5 }, { version: 6 }, { version: 7 }, { version: 8 }, { version: 9 }, { version: 10 }]);
      const settings = await systemRows(peek);
      assert.equal(settings.length, 1);
      assert.deepEqual([settings[0].recording_max_minutes, settings[0].updated_by], [40, null], 'a migração deixou a configuração no padrão');
      // /api/me: o dono é admin, o aluno antigo e uma linha plantada depois por SQL não são.
      const owner = fake.addSession({ email: ownerEmail, name: 'Nome no login central' });
      const student = fake.addSession({ email: studentEmail, name: 'x' });
      const sqlUser = fake.addSession({ email: sqlEmail, name: 'y' });
      await peek.query('INSERT INTO users (email, name) VALUES ($1, $2)', [sqlEmail, 'Linha de SQL']);
      const me = async (who) => (await cl.call('GET', '/api/me', who)).json;
      const ownerMe = await me(owner);
      assert.deepEqual(ownerMe, { userId: before.find((u) => u.email === ownerEmail).id, email: ownerEmail, name: 'Dona Antiga', admin: true });
      assert.equal((await me(student)).admin, false);
      assert.equal((await me(sqlUser)).admin, false);
      assert.equal((await peek.query('SELECT is_admin FROM users WHERE email = $1', [sqlEmail])).rows[0].is_admin, false);
      assert.equal((await cl.call('PUT', '/api/system-settings', student, { recordingMaxMinutes: 10 }, { Origin: PUBLIC_URL })).status, 403, 'o promovido é só o dono');
      assert.equal((await cl.call('PUT', '/api/system-settings', sqlUser, { recordingMaxMinutes: 10 }, { Origin: PUBLIC_URL })).status, 403);
      assert.equal((await cl.call('PUT', '/api/system-settings', owner, { recordingMaxMinutes: 10 }, { Origin: PUBLIC_URL })).status, 200, 'o promovido já pode mudar a configuração');
      assert.equal((await systemRows(peek))[0].updated_by, ownerMe.userId);

      // 2ª subida: nada a aplicar, nada a promover, nada muda.
      const flags = await adminFlags(peek);
      ({ log, cl } = await boot());
      assert.match(log, /esquema conferido \(nenhuma migration pendente\)/);
      assert.doesNotMatch(log, /cadastrado:|promovido/);
      assert.deepEqual(await adminFlags(peek), flags);
      await same('2ª subida');
      assert.deepEqual((await cl.call('GET', '/api/system-settings', student)).json, { recordingMaxMinutes: 10 }, 'a subida não mexeu na configuração');

      // Quem já é admin por SQL continua (a subida nunca rebaixa), e quem perdeu a marca e é o SEED_ADMIN_EMAIL a recupera.
      await peek.query('UPDATE users SET is_admin = true WHERE email = $1', [studentEmail]);
      await peek.query('UPDATE users SET is_admin = false WHERE email = $1', [ownerEmail]);
      ({ log, cl } = await boot());
      assert.match(log, /\[dados\] cadastrado: usuário inicial \(SEED_ADMIN_EMAIL\) promovido a admin\n/);
      assert.deepEqual(await adminFlags(peek), { 'dev@localhost': false, [ownerEmail]: true, [studentEmail]: true, [sqlEmail]: false });
      await same('3ª subida');
      ({ log } = await boot());
      assert.doesNotMatch(log, /cadastrado:|promovido/);
      assert.deepEqual(await adminFlags(peek), { 'dev@localhost': false, [ownerEmail]: true, [studentEmail]: true, [sqlEmail]: false });

      // O `dev`, que já existia sem a marca, é promovido só com o login de desenvolvimento ligado (nas classes).
      const dbx = new mod.Db(peek);
      assert.deepEqual(await mod.seedUsers(dbx, { seedAdmin: { email: ownerEmail, name: 'X' }, devAuth: false }), []);
      assert.equal((await adminFlags(peek))['dev@localhost'], false);
      assert.deepEqual(await mod.seedUsers(dbx, { seedAdmin: { email: ownerEmail, name: 'X' }, devAuth: true }), ['usuário de desenvolvimento (dev) promovido a admin']);
      assert.equal((await adminFlags(peek))['dev@localhost'], true);
      assert.deepEqual(await mod.seedUsers(dbx, { seedAdmin: null, devAuth: true }), []);
      await same('as promoções');
    } finally {
      await stopServer(sv);
      await fake.stop();
      await peek.end();
      await dropDatabase(upDb);
    }
  });

  // -------------------------------------------------------------------------
  // Configuração do sistema e corte do vídeo: um banco só para estes testes (a configuração é uma linha
  // única para todos, e aqui ela muda), o servidor com o "minuto" de 1 s (IL_TEST_REC_MINUTE_MS) e a
  // folga de 400 ms (IL_REC_LIMIT_GRACE_MS), login central falso e três pessoas: o admin (SEED_ADMIN_EMAIL)
  // e dois alunos comuns.
  const limDb = `${dbName}_lim`;
  await createDatabase(limDb);
  const lim = new pg.Pool({ connectionString: svc.databaseUrl(limDb), max: 4 });
  const limFake = createFakeLogin();
  const limLogin = await limFake.start();
  let lsv = null;
  try {
    const limData = mkdtempSync(path.join(tmp, 'limite-'));
    const adminEmail = `admin-limite-${run}@example.test`;
    const e1 = `aluna-1-${run}@example.test`;
    const e2 = `aluno-2-${run}@example.test`;
    const limEnv = serverEnv({
      DATABASE_URL: svc.databaseUrl(limDb, pgProxy.port),
      IL_DEV_AUTH: '',
      LOGIN_URL: 'https://login.bmjtech.test',
      LOGIN_INTERNAL_URL: limLogin,
      IL_PUBLIC_URL: PUBLIC_URL,
      IL_TRUST_PROXY: '0',
      IL_DATA_DIR: limData,
      // O agente falso espera a fala do aluno numa chamada só: com a espera curta dos outros testes (1,5 s)
      // ela acabaria antes de o corte acontecer.
      IL_MCP_POLL_MS: '30000',
      IL_TEST_REC_MINUTE_MS: String(LIMIT_MINUTE_MS),
      IL_REC_LIMIT_GRACE_MS: String(LIMIT_GRACE_MS),
      SEED_ADMIN_EMAIL: adminEmail,
      SEED_ADMIN_NAME: 'Admin do Limite',
    });
    lsv = await startServer(limEnv);
    let lc = client(lsv.base);
    const limRestart = async ({ wipe = false } = {}) => {
      await stopServer(lsv);
      if (wipe) rmSync(limData, { recursive: true, force: true });
      lsv = await startServer(limEnv);
      lc = client(lsv.base);
    };
    const site = { Origin: PUBLIC_URL };
    const adm = limFake.addSession({ email: adminEmail, name: 'Admin' });
    const st1 = limFake.addSession({ email: e1, name: 'Aluna 1' });
    const st2 = limFake.addSession({ email: e2, name: 'Aluno 2' });
    const uid1 = (await lim.query('INSERT INTO users (email, name) VALUES ($1, $2) RETURNING id', [e1, 'Aluna 1'])).rows[0].id;
    const uid2 = (await lim.query('INSERT INTO users (email, name) VALUES ($1, $2) RETURNING id', [e2, 'Aluno 2'])).rows[0].id;
    const adminId = (await lim.query('SELECT id FROM users WHERE email = $1', [adminEmail])).rows[0].id;
    const getLimit = async (who) => (await lc.call('GET', '/api/system-settings', who)).json;
    const putLimit = (who, v, headers = site) => lc.call('PUT', '/api/system-settings', who, { recordingMaxMinutes: v }, headers);
    const setLimit = async (v) => {
      const r = await putLimit(adm, v);
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.deepEqual(r.json, { recordingMaxMinutes: v });
    };
    // Uma gravação aberta e fechada logo (sem pedaços): só para ver o que o `begin` devolve.
    const quickBegin = async (who) => {
      const r = (await lc.call('POST', '/api/recording/begin', who, { sessionId: null, record: true, mimeType: VIDEO_MIME })).json;
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal((await lc.call('POST', '/api/recording/stop', who, { recId: r.recId, measuredMs: null, chunks: 0 })).status, 200);
      await until(async () => {
        const i = (await lc.call('GET', '/api/recording/info', who)).json;
        return i && i.recId === r.recId && ['ready', 'error', 'off'].includes(i.state);
      }, 15000, 'a gravação fechada');
      return r;
    };

    // -----------------------------------------------------------------------
    await test('configuração do sistema no banco: a migração 3 deixa uma linha só com 40 min; o esquema recusa uma segunda linha e valor fora de 1 a 180; /api/me do admin e do aluno', async () => {
      const cols = await lim.query(
        `SELECT column_name AS col, data_type AS type, is_nullable AS nullable, column_default AS def
           FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'system_settings' ORDER BY ordinal_position`,
      );
      assert.deepEqual(cols.rows, [
        { col: 'id', type: 'boolean', nullable: 'NO', def: 'true' },
        { col: 'recording_max_minutes', type: 'integer', nullable: 'NO', def: '40' },
        { col: 'updated_at', type: 'timestamp with time zone', nullable: 'NO', def: 'now()' },
        { col: 'updated_by', type: 'text', nullable: 'YES', def: null },
      ]);
      const first = await systemRows(lim);
      assert.equal(first.length, 1, 'uma linha só');
      assert.deepEqual([first[0].id, first[0].recording_max_minutes, first[0].updated_by], [true, 40, null]);
      // O esquema se defende sozinho (por SQL direto, sem passar pela API).
      const refuses = (sql, code) => assert.rejects(lim.query(sql), (e) => e.code === code, sql);
      await refuses('INSERT INTO system_settings (id) VALUES (true)', '23505'); // segunda linha com a mesma chave
      await refuses('INSERT INTO system_settings (id, recording_max_minutes) VALUES (false, 10)', '23514'); // a chave só aceita true
      await refuses('UPDATE system_settings SET id = false', '23514');
      for (const v of [0, -5, 181, 1000]) await refuses(`UPDATE system_settings SET recording_max_minutes = ${v}`, '23514');
      await refuses('UPDATE system_settings SET recording_max_minutes = NULL', '23502');
      await refuses("UPDATE system_settings SET updated_by = 'ninguem-" + run + "'", '23503');
      assert.deepEqual(await systemRows(lim), first, 'nada do que o esquema recusou chegou à linha');
      // As bordas valem (e voltam ao que estava).
      for (const v of [1, 180, 40]) await lim.query('UPDATE system_settings SET recording_max_minutes = $1', [v]);
      await lim.query('UPDATE system_settings SET updated_at = $1::timestamptz', [first[0].updated_at]);
      assert.deepEqual(await systemRows(lim), first);
      // Quem é admin: o SEED_ADMIN_EMAIL; os alunos inseridos por SQL não.
      assert.deepEqual(await adminFlags(lim), { [adminEmail]: true, [e1]: false, [e2]: false });
      assert.deepEqual((await lc.call('GET', '/api/me', adm)).json, { userId: adminId, email: adminEmail, name: 'Admin do Limite', admin: true });
      assert.deepEqual((await lc.call('GET', '/api/me', st1)).json, { userId: uid1, email: e1, name: 'Aluna 1', admin: false });
      assert.deepEqual((await lc.call('GET', '/api/me', st2)).json, { userId: uid2, email: e2, name: 'Aluno 2', admin: false });
    });

    // -----------------------------------------------------------------------
    await test('/api/system-settings: todo mundo lê o mesmo valor (40 de padrão); aluno comum recebe 403 somente_admin e a linha não muda; o admin grava (valor, quem e quando), valor inválido é 400 sem mudar a linha, e o valor sobrevive a um reinício', async () => {
      assert.equal((await lc.call('GET', '/api/system-settings')).status, 401);
      assert.equal((await lc.call('PUT', '/api/system-settings', undefined, { recordingMaxMinutes: 10 }, site)).status, 401);
      for (const who of [adm, st1, st2]) assert.deepEqual(await getLimit(who), { recordingMaxMinutes: 40 });

      // Aluno comum: 403 com o código, e a linha fica exatamente como estava.
      const row0 = await systemRows(lim);
      for (const who of [st1, st2]) {
        const r = await putLimit(who, 10);
        assert.equal(r.status, 403, JSON.stringify(r.json));
        assert.equal(r.json.code, 'somente_admin');
        assert.match(r.json.error, /administrador/);
      }
      // O 403 sai antes de ler o corpo: nem um corpo inválido muda o código.
      const junk = await lc.call('PUT', '/api/system-settings', st1, { recordingMaxMinutes: 'abc' }, site);
      assert.equal(junk.status, 403);
      assert.equal(junk.json.code, 'somente_admin');
      // De outro site do domínio o pedido é recusado até para o admin.
      const foreign = await putLimit(adm, 10, { Origin: 'https://outro.bmjtech.test' });
      assert.equal(foreign.status, 403);
      assert.equal(foreign.json.code, 'origem_invalida');
      assert.deepEqual(await systemRows(lim), row0, 'nenhum desses pedidos gravou');

      // O admin grava: valor, quem e quando; continua uma linha só.
      await setLimit(25);
      const row1 = await systemRows(lim);
      assert.equal(row1.length, 1);
      assert.deepEqual([row1[0].recording_max_minutes, row1[0].updated_by], [25, adminId]);
      assert.equal((await lim.query('SELECT updated_at > $1::timestamptz AS moved FROM system_settings', [row0[0].updated_at])).rows[0].moved, true, 'updated_at andou');
      for (const who of [adm, st1, st2]) assert.deepEqual(await getLimit(who), { recordingMaxMinutes: 25 });
      // Campo a mais é ignorado; as bordas 1 e 180 valem.
      const extra = await lc.call('PUT', '/api/system-settings', adm, { recordingMaxMinutes: 180, outraCoisa: 'x' }, site);
      assert.deepEqual([extra.status, extra.json], [200, { recordingMaxMinutes: 180 }]);
      await setLimit(1);
      await setLimit(25);
      assert.equal((await systemRows(lim)).length, 1, 'uma linha só depois de tantas gravações');

      // Valores inválidos: 400 com a mensagem de validação, e a linha fica como estava.
      const row2 = await systemRows(lim);
      for (const bad of [{ recordingMaxMinutes: 0 }, { recordingMaxMinutes: 181 }, { recordingMaxMinutes: -1 }, { recordingMaxMinutes: 1.5 }, { recordingMaxMinutes: '30' }, { recordingMaxMinutes: null }, { recordingMaxMinutes: true }, {}, { minutos: 30 }]) {
        const r = await lc.call('PUT', '/api/system-settings', adm, bad, site);
        assert.equal(r.status, 400, JSON.stringify(bad));
        assert.match(r.json.error, /^Configuração inválida: "recordingMaxMinutes" deve ser um número inteiro de 1 a 180\.$/, JSON.stringify(bad));
      }
      // Corpo que nem é um objeto: recusado antes da validação, também sem gravar.
      for (const bad of [[30], 30, 'abc']) {
        const r = await lc.call('PUT', '/api/system-settings', adm, bad, site);
        assert.equal(r.status, 400, JSON.stringify(bad));
        assert.match(r.json.error, /Formato de requisição inválido/);
      }
      assert.deepEqual(await systemRows(lim), row2, 'o valor inválido não gravou nada');
      assert.deepEqual(await getLimit(st1), { recordingMaxMinutes: 25 });

      // O valor é do banco: sobrevive a um reinício com a pasta de dados apagada.
      await limRestart({ wipe: true });
      for (const who of [adm, st1]) assert.deepEqual(await getLimit(who), { recordingMaxMinutes: 25 });
      assert.deepEqual(await systemRows(lim), row2);
      noSecrets(lsv.log());
    });

    // -----------------------------------------------------------------------
    const webm = bigWebm(root, 800 * 1024, 150 * 1024);
    assert.ok(webm.pieces.length >= 5);
    const accepted3 = Buffer.concat(webm.pieces.slice(0, 3));
    const limPrefix = (uid, row) => sessionPrefix(uid, row.folder);
    const storedLimRow = async (sid) => {
      const row = await until(async () => {
        const r = await sessionRow(sid, lim);
        return r && r.end_reason && r.video_status === 'stored' ? r : null;
      }, 20000, 'a sessão guardada com o vídeo');
      await until(() => !workFolders(limData, row.user_id).includes(row.folder), 10000, 'a pasta local apagada');
      return row;
    };
    const videoRange = async (cl, url, stored, from, to, who = null) => {
      const m = await cl.media(url, { range: `bytes=${from}-${to}`, ...(who ? { token: who } : {}) });
      assert.equal(m.status, 206);
      assert.equal(m.headers.get('content-range'), `bytes ${from}-${to}/${stored.length}`);
      assert.ok(m.body.equals(stored.subarray(from, to + 1)), `bytes ${from}-${to}`);
    };
    /** Manda `first` pedaços, espera o relógio passar de `afterMs` desde o primeiro e manda os `rest` seguintes (os recusados). */
    const paced = ({ first, afterMs, rest, duringWait = null }) => async ({ cl, recId, token }) => {
      const out = [];
      const send = async (seq) => {
        const r = await cl.chunk(recId, seq, webm.pieces[seq], token);
        const j = await r.json().catch(() => null);
        out.push({ status: r.status, code: j?.code ?? null, error: j?.error ?? null });
      };
      const t0 = Date.now();
      for (let i = 0; i < first; i++) await send(i);
      if (duringWait) await duringWait({ recId, token, cl });
      await sleep(Math.max(0, afterMs - (Date.now() - t0)));
      for (const seq of rest) await send(seq);
      return out;
    };
    let cut = null; // a chamada cortada, para o teste de depois do reinício

    await test('corte do vídeo pelo servidor: begin traz o limite do banco; pedaços aceitos antes, 409 limite_video (que trava) depois do limite + folga; a chamada termina ready sem erro; no S3 só os pedaços aceitos, por Range; duration_ms é o da chamada', async () => {
      await setLimit(2);
      await setRecordVideo(lc, st1, true, site);
      const ev = lc.events(st1);
      await ev.ready;
      let infoDuring = null;
      const call = await callAskingVideo({
        c: lc,
        token: st1,
        pieces: webm.pieces,
        measuredMs: 99_000, // depois da trava o servidor ignora o que o `stop` diz
        // 3 pedaços logo; passados 2 s (limite) + 400 ms (folga) do primeiro, o seguinte é recusado.
        sendChunks: paced({
          first: 3,
          afterMs: 2 * LIMIT_MINUTE_MS + LIMIT_GRACE_MS + 400,
          rest: [3, 4, 5],
          duringWait: async ({ cl, token }) => {
            infoDuring = (await cl.call('GET', '/api/recording/info', token)).json;
          },
        }),
        beforeStop: () => sleep(1500), // a chamada segue um pouco mais depois do corte
      });
      // O begin devolve o limite do banco (2 min de 1 s), e não o padrão de 40.
      assert.deepEqual(call.begin, { ok: true, recId: call.recId, record: true, maxVideoMs: 2 * LIMIT_MINUTE_MS, maxVideoMinutes: 2 });
      assert.match(lsv.log(), /\] começou \(video\/webm[^)]*, vídeo até 2 min\)/);
      assert.deepEqual(call.chunkStatus, [200, 200, 200, 409, 409, 409]);
      for (const k of call.chunks.slice(3)) {
        assert.equal(k.code, 'limite_video', 'a trava vale para todo pedaço seguinte');
        assert.match(k.error, /limite de 2 min\. A chamada continua/);
      }
      assert.equal(infoDuring.state, 'recording');
      assert.equal(infoDuring.videoLimitMinutes, null, 'antes do limite o servidor não tinha cortado nada');
      // Os eventos avisaram a interface na hora do corte (ainda gravando a chamada).
      const evCut = ev.list.filter((e) => e.type === 'recording' && e.info.recId === call.recId && e.info.videoLimitMinutes === 2);
      assert.ok(evCut.some((e) => e.info.state === 'recording'), 'o aviso do corte saiu com a chamada ainda em andamento');
      ev.close();
      // A chamada termina bem: ready, sem erro, com o limite anotado.
      assert.equal(call.info.state, 'ready', call.info.error);
      assert.equal(call.info.error, null);
      assert.equal(call.info.video, true);
      assert.equal(call.info.videoLimitMinutes, 2);
      assert.match(lsv.log(), /o vídeo parou no limite de 2 min/);

      // No S3: só os pedaços aceitos (mais a duração no cabeçalho), lido por Range.
      const row = await storedLimRow(call.sid);
      assert.equal(row.user_id, uid1);
      assert.deepEqual(await storedNames(limPrefix(uid1, row)), VIDEO_FILES);
      const stored = await object(limPrefix(uid1, row) + 'gravacao.webm');
      assertSameVideo(stored, accepted3, 'o vídeo no S3');
      assert.equal(Number(row.video_bytes), stored.length);
      const gj = JSON.parse((await object(limPrefix(uid1, row) + 'gravacao.json')).toString('utf8'));
      assert.equal(gj.videoLimitMinutes, 2);
      assert.equal(typeof gj.callDurationMs, 'number');
      assert.ok(gj.durationMs > 0 && gj.callDurationMs > gj.durationMs, `a chamada (${gj.callDurationMs} ms) durou mais que o vídeo (${gj.durationMs} ms)`);
      assert.equal(call.info.durationMs, gj.durationMs, 'RecordingInfo.durationMs é a duração do vídeo');
      assert.equal(Number(row.duration_ms), gj.callDurationMs, 'interview_sessions.duration_ms é a duração da chamada, não a do vídeo');
      assert.match((await object(limPrefix(uid1, row) + 'transcricao.md')).toString('utf8'), /Vídeo: parou aos 2 min/);
      const rep = (await lc.call('GET', `/api/sessions/${call.sid}`, st1)).json;
      assert.equal(rep.recording.state, 'ready');
      assert.equal(rep.recording.videoLimitMinutes, 2);
      await videoRange(lc, rep.recording.videoUrl, stored, 0, 99);
      await videoRange(lc, rep.recording.videoUrl, stored, 200_000, 201_999);
      await videoRange(lc, `/api/recordings/${call.sid}/video`, stored, stored.length - 100, stored.length - 1, st1);
      assert.equal((await lc.media(rep.recording.videoUrl, { range: `bytes=${stored.length}-` })).status, 416, 'não há mais vídeo que o aceito');
      assert.equal(existsSync(path.join(workDir(limData, uid1), row.folder)), false, 'tudo vem do S3');
      cut = { sid: call.sid, gj, stored, row };
      noSecrets(lsv.log());
    });

    await test('depois de reiniciar o servidor com a pasta local apagada, a chamada cortada continua com videoLimitMinutes, a duração da chamada na lista e o vídeo tocável', async () => {
      assert.ok(cut, 'depende do teste do corte');
      await limRestart({ wipe: true });
      const list = (await lc.call('GET', '/api/sessions', st1)).json;
      const item = list.find((s) => s.sessionId === cut.sid);
      assert.equal(item.hasVideo, true);
      assert.equal(item.durationMs, cut.gj.callDurationMs, 'a lista mostra a duração da chamada');
      const rep = (await lc.call('GET', `/api/sessions/${cut.sid}`, st1)).json;
      assert.equal(rep.recording.state, 'ready');
      assert.equal(rep.recording.error, null);
      assert.equal(rep.recording.video, true);
      assert.equal(rep.recording.videoLimitMinutes, 2);
      assert.equal(rep.recording.durationMs, cut.gj.durationMs, 'o vídeo guarda a duração dele');
      assert.ok(rep.recording.transcript.length >= 2, 'a transcrição segue inteira');
      await videoRange(lc, rep.recording.videoUrl, cut.stored, 0, 99);
      await videoRange(lc, rep.recording.videoUrl, cut.stored, 100_000, 100_999);
      assert.deepEqual(workFolders(limData, uid1), [], 'ler do S3 não recria a pasta local');
    });

    await test('limite congelado: o admin muda o limite com uma chamada em andamento, ela mantém o antigo (corta nele) e a chamada seguinte usa o novo (e, dentro dele, não é cortada)', async () => {
      await setLimit(2);
      const fixed = await callAskingVideo({
        c: lc,
        token: st1,
        pieces: webm.pieces,
        // O admin sobe para 3 min com a chamada aberta; ela segue valendo 2.
        afterBegin: async () => {
          await setLimit(3);
          assert.deepEqual(await getLimit(st1), { recordingMaxMinutes: 3 });
        },
        // Aos 2,8 s do primeiro pedaço: dentro de 3 min + folga (3,4 s), fora de 2 min + folga (2,4 s).
        sendChunks: paced({ first: 2, afterMs: 2800, rest: [2] }),
      });
      assert.deepEqual(fixed.begin, { ok: true, recId: fixed.recId, record: true, maxVideoMs: 2 * LIMIT_MINUTE_MS, maxVideoMinutes: 2 });
      assert.deepEqual(fixed.chunkStatus, [200, 200, 409], 'o pedaço que o limite novo aceitaria foi recusado pelo antigo');
      assert.match(fixed.chunks[2].error, /limite de 2 min/);
      assert.equal(fixed.info.state, 'ready', fixed.info.error);
      assert.equal(fixed.info.videoLimitMinutes, 2);
      const row = await storedLimRow(fixed.sid);
      assertSameVideo(await object(limPrefix(uid1, row) + 'gravacao.webm'), Buffer.concat(webm.pieces.slice(0, 2)), 'o vídeo da chamada de limite antigo');

      // A chamada seguinte já usa o limite novo; dentro dele o vídeo vai inteiro e não há corte.
      assert.deepEqual(await getLimit(st1), { recordingMaxMinutes: 3 });
      const next = await callAskingVideo({ c: lc, token: st1, pieces: webm.pieces.slice(0, 3) });
      assert.deepEqual(next.begin, { ok: true, recId: next.recId, record: true, maxVideoMs: 3 * LIMIT_MINUTE_MS, maxVideoMinutes: 3 });
      assert.deepEqual(next.chunkStatus, [200, 200, 200]);
      assert.equal(next.info.state, 'ready', next.info.error);
      assert.equal(next.info.videoLimitMinutes, null, 'sem corte, sem aviso de limite');
      const row2 = await storedLimRow(next.sid);
      assertSameVideo(await object(limPrefix(uid1, row2) + 'gravacao.webm'), accepted3, 'o vídeo da chamada de limite novo');
      const gj2 = JSON.parse((await object(limPrefix(uid1, row2) + 'gravacao.json')).toString('utf8'));
      assert.equal(gj2.videoLimitMinutes, null);
      assert.equal(gj2.callDurationMs, null, 'sem corte, a duração é a do vídeo');
      assert.ok(Math.abs(Number(row2.duration_ms) - gj2.durationMs) < 1);
      assert.equal((await lc.call('GET', `/api/sessions/${next.sid}`, st1)).json.recording.videoLimitMinutes, null);
    });

    await test('o limite é um só para todos, a opção de gravar continua por aluno: dois alunos leem o mesmo valor e o begin de quem tem a opção ligada traz o limite, o de quem não tem não traz vídeo nem limite', async () => {
      // st1 está com a opção ligada; st2 nunca mexeu nela.
      assert.deepEqual((await lc.call('GET', '/api/settings', st1)).json, { recordVideo: true, englishLevel: 'A1' });
      assert.deepEqual((await lc.call('GET', '/api/settings', st2)).json, { recordVideo: false, englishLevel: 'A1' });
      const limit = (await systemRows(lim))[0].recording_max_minutes;
      assert.equal(limit, 3);
      for (const who of [adm, st1, st2]) assert.deepEqual(await getLimit(who), { recordingMaxMinutes: limit });
      const b1 = await quickBegin(st1);
      assert.deepEqual(b1, { ok: true, recId: b1.recId, record: true, maxVideoMs: limit * LIMIT_MINUTE_MS, maxVideoMinutes: limit });
      const b2 = await quickBegin(st2);
      assert.deepEqual(b2, { ok: true, recId: b2.recId, record: false }, 'sem a opção ligada não há vídeo, logo nem limite');
      // O admin muda o limite: os dois alunos passam a ler o novo; quem liga a opção depois recebe o novo.
      await setLimit(7);
      for (const who of [adm, st1, st2]) assert.deepEqual(await getLimit(who), { recordingMaxMinutes: 7 });
      await setRecordVideo(lc, st2, true, site);
      const c2 = await quickBegin(st2);
      assert.deepEqual(c2, { ok: true, recId: c2.recId, record: true, maxVideoMs: 7 * LIMIT_MINUTE_MS, maxVideoMinutes: 7 });
      // A opção do st1 desligada não mexe na do st2 nem no limite.
      await setRecordVideo(lc, st1, false, site);
      const c1 = await quickBegin(st1);
      assert.deepEqual(c1, { ok: true, recId: c1.recId, record: false });
      assert.deepEqual((await settingsRows([uid1, uid2], lim)).map((r) => [r.user_id, r.record_video]).sort(), [[uid1, false], [uid2, true]].sort());
      assert.equal((await systemRows(lim)).length, 1);
      assert.deepEqual(await getLimit(st2), { recordingMaxMinutes: 7 });
    });

    await test('leitura do limite falhando no begin: vale 40 min, sai uma linha no log, a opção do aluno continua sendo lida e a chamada segue com vídeo (e GET /api/system-settings dá 503)', async () => {
      await setLimit(5);
      await setRecordVideo(lc, st1, true, site);
      const logBefore = lsv.log().length;
      // Só a tabela da configuração some: a opção do aluno (`user_settings`) continua legível.
      await lim.query('ALTER TABLE system_settings RENAME TO system_settings_fora');
      try {
        const gone = await lc.call('GET', '/api/system-settings', st1);
        assert.equal(gone.status, 503, JSON.stringify(gone.json));
        noSecrets(JSON.stringify(gone.json), 'a resposta');
        assert.deepEqual((await lc.call('GET', '/api/settings', st1)).json, { recordVideo: true, englishLevel: 'A1' });
        const b = await quickBegin(st1);
        assert.deepEqual(b, { ok: true, recId: b.recId, record: true, maxVideoMs: 40 * LIMIT_MINUTE_MS, maxVideoMinutes: 40 }, 'vale 40, e nunca "sem limite"');
      } finally {
        await lim.query('ALTER TABLE system_settings_fora RENAME TO system_settings');
      }
      const added = lsv.log().slice(logBefore);
      assert.match(added, /\[gravação\] \[[^\]]+\] não foi possível ler o limite de duração do vídeo \(.*\): esta chamada usa o padrão de 40 min/);
      assert.equal(added.match(/não foi possível ler o limite/g).length, 1, 'uma linha só no log');
      assert.doesNotMatch(added, /não foi possível ler a opção de gravar em vídeo/, 'a opção do aluno foi lida normalmente');
      noSecrets(added);
      // Com a tabela de volta, vale o valor do banco de novo.
      assert.deepEqual(await getLimit(st1), { recordingMaxMinutes: 5 });
      const again = await quickBegin(st1);
      assert.deepEqual(again, { ok: true, recId: again.recId, record: true, maxVideoMs: 5 * LIMIT_MINUTE_MS, maxVideoMinutes: 5 });
    });
  } finally {
    await stopServer(lsv);
    await limFake.stop();
    await lim.end().catch(() => {});
    await dropDatabase(limDb).catch((e) => console.log(`[test:postgres] não foi possível apagar o banco ${limDb}: ${e.message}`));
  }

  // -------------------------------------------------------------------------
  // O ensaio da publicação: o servidor como vai rodar em produção (NODE_ENV=production, login central,
  // Postgres e S3, sem login de desenvolvimento, gravação em vídeo por aluno e desligada por padrão), num
  // banco ainda vazio e com o bucket já criado pela infraestrutura. Só o que é de teste: o login central falso, HOST e
  // IL_TRUST_PROXY (não há proxy na frente) e IL_MCP_POLL_MS (para o agente falso não esperar 40 s).
  await test('modo de produção, do começo ao fim: sobe num banco vazio com o bucket pronto; o aluno do SEED_ADMIN_EMAIL entra pelo login central, grava o perfil, faz uma entrevista (sem vídeo: o padrão), lê a transcrição do S3 depois de a pasta local sumir, liga a opção, grava uma chamada com vídeo e sai; conta fora da tabela leva 403', async () => {
    const PUBLIC = PUBLIC_URL;
    const fake = createFakeLogin();
    const loginInternal = await fake.start();
    const prodDb = `${dbName}_prod`;
    const admin = new pg.Client({ connectionString: svc.databaseUrl() });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${prodDb}`);
    await admin.end();
    const peek = new pg.Pool({ connectionString: svc.databaseUrl(prodDb), max: 2 });
    const dataProd = path.join(tmp, 'prod');
    const prodSecret = randomBytes(32).toString('hex');
    const email = `aluna-prod-${run}@example.test`;
    const prodEnv = {
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      LOGIN_URL: 'https://login.bmjtech.test',
      LOGIN_INTERNAL_URL: loginInternal,
      IL_PUBLIC_URL: PUBLIC,
      IL_SECRET: prodSecret,
      IL_TRUST_PROXY: '0',
      IL_DATA_DIR: dataProd,
      IL_MCP_POLL_MS: String(T.poll),
      DATABASE_URL: svc.databaseUrl(prodDb),
      S3_ENDPOINT: svc.s3.endpoint,
      S3_REGION: svc.s3.region,
      S3_ACCESS_KEY_ID: svc.s3.accessKeyId,
      S3_SECRET_ACCESS_KEY: svc.s3.secretAccessKey,
      S3_BUCKET: bucket,
      SEED_ADMIN_EMAIL: email.toUpperCase(),
      SEED_ADMIN_NAME: 'Aluna da Produção',
    };
    const clean = (log) => {
      noSecrets(log);
      assert.equal(log.includes(prodSecret), false, 'o IL_SECRET nunca aparece no log');
    };
    let prod = await startServer(prodEnv);
    try {
      let cp = client(prod.base);
      assert.match(prod.log(), /\(produção; login: central; dados: Postgres \+ S3;/);
      assert.match(prod.log(), /migrations aplicadas: 1 \(esquema_inicial\), 2 \(preferencias_do_usuario\), 3 \(admin_e_configuracao_do_sistema\), 4 \(temas_de_entrevista\), 5 \(perfis_de_nivel\), 6 \(contexto_da_sessao\), 7 \(documentos_do_aluno\), 8 \(importacoes_de_conteudo\), 9 \(vagas_alvo\), 10 \(temas_embutidos_oferecidos\)\n/);
      assert.match(prod.log(), new RegExp(`conteúdo inicial gravado: ${BUILTIN_THEMES.length} tema\\(s\\)`));
      assert.match(prod.log(), /\[dados\] cadastrado: usuário inicial \(SEED_ADMIN_EMAIL\)/);
      assert.match(prod.log(), new RegExp(`bucket "${bucket}" conferido`), 'em produção o bucket é só conferido, nunca criado');
      assert.match(prod.log(), /gravação em vídeo: por aluno \(opção em Configurações, desligada por padrão\)/);
      assert.deepEqual((await cp.call('GET', '/api/config')).json, { login: 'central', devAuth: false });
      assert.equal(Number((await peek.query('SELECT count(*) FROM user_settings')).rows[0].count), 0, 'ninguém começa com a gravação ligada');
      assert.equal((await cp.call('GET', '/api/health')).status, 200);
      // A tabela só tem o aluno inicial: nem o usuário `dev` existe aqui.
      const users = (await peek.query('SELECT id, email, name FROM users')).rows;
      assert.deepEqual(users.map((u) => [u.email, u.name]), [[email, 'Aluna da Produção']]);
      const uid = users[0].id;

      // Sem cookie, com `Bearer dev` ou com conta que não está na tabela, ninguém entra.
      assert.equal((await cp.call('GET', '/api/me')).status, 401);
      assert.equal((await cp.call('GET', '/api/me', 'dev')).status, 401, 'o login de desenvolvimento não existe em produção');
      const out = fake.addSession({ email: `visita-prod-${run}@example.test`, name: 'Visita' });
      for (const [m, p, body] of [
        ['GET', '/api/me'],
        ['GET', '/api/profile'],
        ['PUT', '/api/profile', { nome: 'Visita' }],
        ['GET', '/api/settings'],
        ['PUT', '/api/settings', { recordVideo: true }],
        ['POST', '/api/connector/token'],
        ['GET', '/api/sessions'],
        ['POST', '/api/interview/start', { roteiroId: 'mock-rapido-a1' }],
      ]) {
        const r = await cp.call(m, p, out, body, { Origin: PUBLIC });
        assert.equal(r.status, 403, `${m} ${p}`);
        assert.equal(r.json.code, 'sem_acesso');
      }
      assert.equal(Number((await peek.query('SELECT count(*) FROM users')).rows[0].count), 1, 'o login não cadastra ninguém');
      assert.equal(Number((await peek.query('SELECT count(*) FROM profiles')).rows[0].count), 0);
      assert.equal(Number((await peek.query('SELECT count(*) FROM user_settings')).rows[0].count), 0);

      // O aluno cadastrado entra com o cookie do login central.
      const aluna = fake.addSession({ email, name: 'Nome no login central' });
      const me = await cp.call('GET', '/api/me', aluna);
      assert.equal(me.status, 200, JSON.stringify(me.json));
      assert.deepEqual(me.json, { userId: uid, email, name: 'Aluna da Produção', admin: true });
      // Um pedido que altera dados vindo de outro site do domínio é recusado (o cookie vale no domínio todo).
      const foreign = await cp.call('PUT', '/api/profile', aluna, { nome: 'De outro site' }, { Origin: 'https://outro.bmjtech.test' });
      assert.equal(foreign.status, 403);
      assert.equal(foreign.json.code, 'origem_invalida');
      assert.equal((await cp.call('PUT', '/api/profile', aluna, { nome: 'Aluna da Produção', cargo: 'Backend' }, { Origin: PUBLIC })).status, 200);
      assert.equal((await cp.call('GET', '/api/profile', aluna)).json.profile.cargo, 'Backend');
      assert.deepEqual((await peek.query('SELECT user_id, data FROM profiles')).rows.map((r) => [r.user_id, r.data.nome]), [[uid, 'Aluna da Produção']]);
      // Não há gravação sem entrevista, e o /mcp só aceita o token do conector (nunca o cookie).
      assert.equal((await cp.call('POST', '/api/recording/begin', aluna, { sessionId: null, record: true, mimeType: 'video/webm' })).json.ok, false);
      const mcp = await fetch(`${prod.base}/mcp`, { method: 'POST', headers: { Cookie: aluna.cookie, 'Content-Type': 'application/json' }, body: '{}' });
      assert.equal(mcp.status, 401);

      // Uma entrevista curta com o agente falso. A aluna nunca mexeu na opção de gravar em vídeo: vale o
      // padrão (desligada), mesmo com a interface pedindo vídeo e mandando o pedaço.
      assert.equal((await cp.call('GET', '/api/settings')).status, 401);
      assert.deepEqual((await cp.call('GET', '/api/settings', aluna)).json, { recordVideo: false, englishLevel: 'A1' });
      const call = await callAskingVideo({ c: cp, token: aluna, pieces: [fixture] });
      assert.deepEqual(call.begin, { ok: true, recId: call.recId, record: false });
      assert.deepEqual(call.chunkStatus, [403]);
      assert.equal(call.info.state, 'off', call.info.error);
      assert.equal(call.info.video, false);
      assert.equal(call.info.videoUrl, null);
      assert.equal(Number((await peek.query('SELECT count(*) FROM user_settings')).rows[0].count), 0, 'nada ligou a opção por ela');
      const row = await until(async () => {
        const r = (await peek.query('SELECT * FROM interview_sessions WHERE id = $1', [call.sid])).rows[0];
        return r && r.end_reason && Object.keys(r.stored_files).length === 4 ? r : null;
      }, 20000, 'a sessão guardada');
      await until(() => workFolders(dataProd, uid).length === 0, 10000, 'a pasta local apagada');
      assert.equal(row.user_id, uid);
      assert.equal(row.has_video, false);
      assert.equal(row.video_status, 'none');
      const prefix = sessionPrefix(uid, row.folder);
      assert.deepEqual(await storedNames(prefix), NO_VIDEO_FILES);
      const storedMd = await object(`${prefix}transcricao.md`);
      assert.match(storedMd.toString('utf8'), /eight years/);
      clean(prod.log());

      // A pasta de dados some (como num contêiner novo sem o volume): tudo vem do banco e do S3.
      await stopServer(prod);
      rmSync(dataProd, { recursive: true, force: true });
      prod = await startServer(prodEnv);
      cp = client(prod.base);
      assert.match(prod.log(), /esquema conferido/);
      assert.doesNotMatch(prod.log(), /cadastrado:/, 'o usuário inicial não é cadastrado de novo');
      const list = (await cp.call('GET', '/api/sessions', aluna)).json;
      assert.equal(list.length, 1);
      assert.equal(list[0].sessionId, call.sid);
      assert.equal(list[0].hasVideo, false);
      assert.equal(list[0].endReason, 'user_ended');
      assert.equal(list[0].studentTurns, 1);
      assert.ok(list[0].durationMs >= 0, 'duração da chamada (fim − começo)');
      const rep = await cp.call('GET', `/api/sessions/${call.sid}`, aluna);
      assert.equal(rep.status, 200);
      assert.equal(rep.json.recording.state, 'off');
      assert.equal(rep.json.recording.video, false);
      assert.equal(rep.json.recording.videoUrl, null);
      assert.equal(rep.json.recording.downloads.video, null);
      assert.ok(rep.json.recording.transcript.length >= 2);
      assert.ok(rep.json.transcript.some((t) => t.role === 'student' && /eight years/.test(t.text)));
      assert.equal(/hidden_notes|"notes"|"raw"/.test(JSON.stringify(rep.json)), false, 'as anotações nunca saem');
      for (const [k, ext] of [['vtt', 'vtt'], ['md', 'md']]) {
        const r = await cp.media(rep.json.recording.downloads[k]);
        assert.equal(r.status, 200, k);
        assert.match(r.headers.get('content-disposition'), new RegExp(`^attachment; filename="entrevista-.*\\.${ext}"$`));
      }
      const md = await cp.media(rep.json.recording.downloads.md);
      assert.ok(md.body.equals(storedMd), 'a transcrição baixada é a que está no S3');
      assert.equal((await cp.call('GET', `/api/recordings/${call.sid}/video`, aluna)).status, 404);
      assert.equal(workFolders(dataProd, uid).length, 0, 'ler do S3 não recria a pasta local');

      // A aluna liga a opção em Configurações (de outro site do domínio o pedido é recusado) e grava uma
      // chamada com vídeo: ele vai para o S3 e é lido de lá por Range. A primeira chamada continua sem vídeo.
      const foreignSettings = await cp.call('PUT', '/api/settings', aluna, { recordVideo: true }, { Origin: 'https://outro.bmjtech.test' });
      assert.equal(foreignSettings.status, 403);
      assert.equal(foreignSettings.json.code, 'origem_invalida');
      assert.equal(Number((await peek.query('SELECT count(*) FROM user_settings')).rows[0].count), 0);
      await setRecordVideo(cp, aluna, true, { Origin: PUBLIC });
      assert.deepEqual((await settingsRows([uid], peek)).map((r) => [r.user_id, r.record_video]), [[uid, true]]);
      assert.deepEqual((await cp.call('GET', '/api/settings', aluna)).json, { recordVideo: true, englishLevel: 'A1' });
      const call2 = await callAskingVideo({ c: cp, token: aluna, pieces: [fixture], mcpToken: call.mcpToken });
      assert.deepEqual(call2.begin, { ok: true, recId: call2.recId, record: true, maxVideoMs: 40 * 60_000, maxVideoMinutes: 40 });
      assert.deepEqual(call2.chunkStatus, [200]);
      assert.equal(call2.info.state, 'ready', call2.info.error);
      assert.equal(call2.info.video, true);
      const row2 = await until(async () => {
        const r = (await peek.query('SELECT * FROM interview_sessions WHERE id = $1', [call2.sid])).rows[0];
        return r && r.end_reason && r.video_status === 'stored' ? r : null;
      }, 20000, 'a sessão com vídeo guardada');
      await until(() => workFolders(dataProd, uid).length === 0, 10000, 'a pasta local apagada (2)');
      assert.equal(row2.has_video, true);
      const prefix2 = sessionPrefix(uid, row2.folder);
      assert.deepEqual(await storedNames(prefix2), VIDEO_FILES);
      const video2 = await object(`${prefix2}gravacao.webm`);
      assertSameVideo(video2, fixture, 'o vídeo no S3');
      const rep2 = (await cp.call('GET', `/api/sessions/${call2.sid}`, aluna)).json;
      assert.equal(rep2.recording.state, 'ready');
      assert.equal(rep2.recording.video, true);
      const part = await cp.media(rep2.recording.videoUrl, { range: 'bytes=600000-600999' });
      assert.equal(part.status, 206);
      assert.equal(part.headers.get('content-range'), `bytes 600000-600999/${video2.length}`);
      assert.ok(part.body.equals(video2.subarray(600000, 601000)));
      assert.deepEqual((await cp.call('GET', '/api/sessions', aluna)).json.map((s) => [s.sessionId, s.hasVideo]), [[call2.sid, true], [call.sid, false]]);
      assert.deepEqual(await storedNames(prefix), NO_VIDEO_FILES, 'a primeira chamada continua sem vídeo');
      assert.equal(workFolders(dataProd, uid).length, 0);
      clean(prod.log());

      // A SPA (quando foi construída) sai sem endereço externo no CSP e fora dos buscadores.
      if (existsSync(path.join(root, 'out', 'web', 'index.html'))) {
        const html = await fetch(`${prod.base}/lobby`, { headers: { Accept: 'text/html' } });
        assert.equal(html.status, 200);
        const csp = html.headers.get('content-security-policy');
        assert.match(csp, /connect-src 'self' blob:(;|$)/);
        assert.ok(!/https?:/.test(csp), 'nenhum endereço externo no CSP');
        assert.equal(html.headers.get('x-robots-tag'), 'noindex, nofollow');
        assert.match(await html.text(), /<div id="root">/);
        // Isolamento (COOP/COEP) no HTML e nos arquivos que ele carrega: sem isso, sem threads no WASM.
        for (const r of [html, await fetch(`${prod.base}/vad/vad.worklet.bundle.min.js`)]) {
          assert.equal(r.headers.get('cross-origin-opener-policy'), 'same-origin', r.url);
          assert.equal(r.headers.get('cross-origin-embedder-policy'), 'require-corp', r.url);
        }
      } else {
        console.log('     (out/web não existe: a conferência do CSP da SPA não rodou; construa com `npm run build`)');
      }

      // Sair: a sessão é encerrada no login central e o cookie deixa de valer aqui.
      const outs = fake.state.signOuts.length;
      const bye = await cp.call('POST', '/api/auth/sign-out', aluna, undefined, { Origin: PUBLIC });
      assert.equal(bye.status, 204);
      assert.equal(fake.state.signOuts.length, outs + 1);
      assert.equal((await cp.call('GET', '/api/me', aluna)).status, 401, 'depois de sair, o cookie não entra mais');
      clean(prod.log());
    } finally {
      await stopServer(prod);
      await fake.stop();
      await peek.end();
      await dropDatabase(prodDb);
    }
  });
} finally {
  pgProxy.up();
  s3Proxy.up();
  for (const s of [...running]) await stopServer(s).catch(() => {});
  for (const close of closers) await close().catch(() => {});
  await db?.end().catch(() => {});
  const failedNow = results.some((r) => !r.ok);
  if (failedNow && srv) console.log('\nLog do servidor:\n' + srv.log().split('\n').slice(-40).join('\n'));
  // Limpeza: o banco e o bucket desta execução, as conexões e a pasta temporária.
  await dropDatabase(dbName).catch((e) => console.log(`[test:postgres] não foi possível apagar o banco ${dbName}: ${e.message}`));
  await dropDatabase(`${dbName}_b`).catch(() => {});
  await dropDatabase(`${dbName}_up`).catch(() => {});
  await dropDatabase(`${dbName}_lim`).catch(() => {});
  await dropBucket(bucket).catch((e) => console.log(`[test:postgres] não foi possível apagar o bucket ${bucket}: ${e.message}`));
  s3.destroy();
  pgProxy.close();
  s3Proxy.close();
  rmSync(tmp, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
const skipped = results.filter((r) => r.skipped).length;
console.log(`\n${results.length - failed.length}/${results.length} testes passaram${skipped ? ` (${skipped} pendente(s))` : ''}.`);
process.exit(failed.length ? 1 : 0);
