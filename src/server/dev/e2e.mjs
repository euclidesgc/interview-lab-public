// Teste ponta a ponta (sem Claude de verdade, custo zero, nada sai da máquina). A Etapa 2 (voz e
// gravação) fica em e2e-etapa2.mjs e o login central da BMJ Tech (com um login falso em memória) em
// e2e-login.mjs.
//
// Os dados no Postgres e os arquivos no S3 (e a subida em modo de produção, que os exige) são
// conferidos à parte, com os serviços locais no ar: e2e-postgres.mjs (`npm run test:postgres`).
//
//   npm run web:build:server && node src/server/dev/e2e.mjs [pasta-de-dados]
//
// Sobe out/server/index.mjs numa porta livre, com login de desenvolvimento, prazos curtos e uma pasta
// de dados temporária; conduz entrevistas pela API HTTP como o usuário `dev` e faz o agente com o
// FakeAgent. Mata o servidor no fim (também em falha).

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'vite';
import { FakeAgent } from './fake-agent.mjs';
import { etapa2Tests, findModels } from './e2e-etapa2.mjs';
import { refuseServer, startServer as startBuilt, stopServer } from './e2e-helpers.mjs';
import { loginTests } from './e2e-login.mjs';
import { lobbyTests } from './e2e-lobby.mjs';
import { importReviewTests } from './e2e-import-review.mjs';
import { themeEditorTests } from './e2e-themes.mjs';
import { voiceStatsTests } from './e2e-voice-stats.mjs';
import { voiceAssetsTests } from './e2e-voice-assets.mjs';
import { voiceCapabilitiesTests } from './e2e-voice-capabilities.mjs';
import { voicePhonemesTests } from './e2e-voice-phonemes.mjs';
import { contentDraftingTests } from './e2e-content-drafting.mjs';
import { jobSessionTests } from './e2e-job-session.mjs';
import { jobsTests } from './e2e-jobs.mjs';
import { cvStoriesTests } from './e2e-cv-stories.mjs';
import { jobsUiTests } from './e2e-jobs-ui.mjs';
import { cvStoriesUiTests } from './e2e-cv-stories-ui.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const dataDir = process.argv[2] ? path.resolve(process.argv[2]) : mkdtempSync(path.join(os.tmpdir(), 'il-e2e-'));
const T = { poll: 1500, join: 4000, gone: 2500, turn: 8000, recEnd: 1500, recGone: 1500, mediaTtl: 4000 };
const models = findModels(root);

/** Sobe o servidor construído com o ambiente dado e devolve { proc, base, log() }. */
const startServer = (extraEnv) => startBuilt(root, extraEnv);

const main = await startServer({
  NODE_ENV: 'test',
  IL_DEV_AUTH: '1',
  IL_DATA_DIR: dataDir,
  IL_WEB_DIR: path.join(dataDir, 'no-web'),
  IL_MCP_POLL_MS: String(T.poll),
  IL_MCP_JOIN_MS: String(T.join),
  IL_MCP_GONE_MS: String(T.gone),
  IL_TURN_TIMEOUT_MS: String(T.turn),
  IL_REC_END_MS: String(T.recEnd),
  IL_REC_GONE_MS: String(T.recGone),
  IL_MEDIA_URL_TTL_MS: String(T.mediaTtl),
  // Os testes fazem dezenas de pedidos sem login e geram muitos tokens: os limites têm teste próprio.
  IL_RATE_AUTH_FAILS: '100000',
  IL_RATE_TOKENS: '100000',
  ...(models ? { IL_WHISPER_MODEL: models.whisper, IL_KOKORO_DIR: models.kokoro } : {}),
});
const base = main.base;
const MCP = `${base}/mcp`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - t0 });
    console.log(`ok   ${name} (${Date.now() - t0} ms)`);
  } catch (e) {
    results.push({ name, ok: false, error: e.stack ?? String(e) });
    console.log(`FAIL ${name}\n     ${String(e.stack ?? e).split('\n').slice(0, 6).join('\n     ')}`);
  }
}

async function api(method, p, body, token = 'dev') {
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(`${base}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: r.status, json, headers: r.headers };
}

/** Stream de eventos do usuário dev (NDJSON). */
function openEvents(token = 'dev') {
  const events = [];
  const ctrl = new AbortController();
  const ready = (async () => {
    const r = await fetch(`${base}/api/events`, { headers: { Authorization: `Bearer ${token}` }, signal: ctrl.signal });
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /ndjson/);
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let nl;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            if (!line.trim()) continue;
            events.push(JSON.parse(line));
          }
        }
      } catch {
        // abortado
      }
    })();
  })();
  return {
    events,
    ready,
    close: () => ctrl.abort(),
    interview: (sid) => events.filter((e) => e.type === 'interview' && (!sid || e.event.sessionId === sid)).map((e) => e.event),
    async waitFor(pred, ms = 10000, what = 'evento', from = 0) {
      const t0 = Date.now();
      for (;;) {
        const hit = events.slice(from).find(pred);
        if (hit) return hit;
        if (Date.now() - t0 > ms) throw new Error(`timeout esperando ${what}`);
        await sleep(50);
      }
    },
  };
}

/** Build of src/server/dev/themeContract.ts (the contract of the theme part of Storage). */
async function buildThemeContract() {
  await build({
    root,
    configFile: false,
    logLevel: 'error',
    publicDir: false,
    build: {
      ssr: true,
      outDir: 'out/test-themes',
      emptyOutDir: true,
      target: 'node24',
      minify: false,
      rollupOptions: { input: { themeContract: 'src/server/dev/themeContract.ts', levelProfileContract: 'src/server/dev/levelProfileContract.ts', studentDocumentsContract: 'src/server/dev/studentDocumentsContract.ts' }, output: { format: 'es', entryFileNames: '[name].mjs', chunkFileNames: 'chunks/[name]-[hash].mjs' } },
    },
  });
  return import(pathToFileURL(path.join(root, 'out', 'test-themes', 'themeContract.mjs')).href);
}

async function newToken() {
  const r = await api('POST', '/api/connector/token');
  assert.equal(r.status, 200);
  assert.match(r.json.token, /^il_[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{43}$/);
  return r.json;
}

async function waitState(ev, sid, state, ms = 10000) {
  return ev.waitFor((e) => e.type === 'interview' && e.event.sessionId === sid && e.event.type === 'state' && e.event.state === state, ms, `state ${state}`);
}

const countTurns = (ev, sid) => ev.interview(sid).filter((e) => e.type === 'turn').length;
async function waitTurns(ev, sid, n, ms = 10000) {
  const t0 = Date.now();
  while (countTurns(ev, sid) < n) {
    if (Date.now() - t0 > ms) throw new Error(`timeout esperando ${n} turnos (tem ${countTurns(ev, sid)})`);
    await sleep(50);
  }
}

try {
  // ---------------------------------------------------------------------------
  await test('público: /api/config, robots.txt e X-Robots-Tag', async () => {
    const c = await api('GET', '/api/config', undefined, null);
    assert.equal(c.status, 200);
    assert.equal(c.json.devAuth, true);
    assert.equal(c.json.login, 'dev');
    // Gravar em vídeo é opção de cada aluno (/api/settings, com login): não aparece na configuração pública.
    assert.deepEqual(Object.keys(c.json).sort(), ['devAuth', 'login'], 'a configuração pública só tem estes campos');
    assert.equal(c.headers.get('x-robots-tag'), 'noindex, nofollow');
    const r = await fetch(`${base}/robots.txt`);
    assert.equal(await r.text(), 'User-agent: *\nDisallow: /\n');
    assert.equal(r.headers.get('x-robots-tag'), 'noindex, nofollow');
    const nf = await api('GET', '/qualquer-coisa', undefined, null);
    assert.equal(nf.status, 404);
    assert.equal(nf.headers.get('x-robots-tag'), 'noindex, nofollow');
    // Healthcheck: sem login, sem segredos e sem subir a voz.
    const h = await api('GET', '/api/health', undefined, null);
    assert.equal(h.status, 200);
    assert.equal(h.json.ok, true);
    assert.ok(['off', 'starting', 'ready', 'error'].includes(h.json.voice.stt));
    assert.equal(typeof h.json.whisperModel, 'string');
    assert.equal(typeof h.json.stt.count, 'number');
    assert.ok(!/secret|key|token/i.test(JSON.stringify(h.json)), 'o health não pode citar segredos');
  });

  await test('recusa de subida: produção sem o login central, sem IL_SECRET, com IL_DEV_AUTH ou sem o banco e o S3; desenvolvimento sem login nenhum', async () => {
    const refuse = (extra) => refuseServer(root, { IL_DATA_DIR: path.join(dataDir, 'recusa'), ...extra });
    const login = { LOGIN_URL: 'https://login.bmjtech.test', IL_PUBLIC_URL: 'https://interview-lab.bmjtech.test' };
    const secret = { IL_SECRET: randomBytes(32).toString('hex') };
    let r = await refuse({ NODE_ENV: 'production' });
    assert.equal(r.code, 1);
    assert.match(r.out, /LOGIN_URL/);
    r = await refuse({ NODE_ENV: 'production', ...login });
    assert.equal(r.code, 1);
    assert.match(r.out, /IL_SECRET/);
    r = await refuse({ NODE_ENV: 'production', ...login, ...secret, IL_DEV_AUTH: '1' });
    assert.equal(r.code, 1);
    assert.match(r.out, /IL_DEV_AUTH/);
    // Em produção os dados nunca ficam só em disco.
    r = await refuse({ NODE_ENV: 'production', ...login, ...secret });
    assert.equal(r.code, 1);
    assert.match(r.out, /Em produção, defina DATABASE_URL e o S3/);
    r = await refuse({ NODE_ENV: 'development' });
    assert.equal(r.code, 1);
    assert.match(r.out, /IL_DEV_AUTH=1/);
    // A lista de usuários de teste só vale com NODE_ENV=test.
    r = await refuse({ NODE_ENV: 'development', IL_DEV_AUTH: '1', IL_TEST_USER_EMAILS: 'alguem@example.test' });
    assert.equal(r.code, 1);
    assert.match(r.out, /IL_TEST_USER_EMAILS/);
    // O "minuto" encurtado do limite de vídeo também só vale nos testes: em desenvolvimento e em produção
    // o servidor não sobe (senão um engano no ambiente encurtaria o limite de todos os vídeos).
    r = await refuse({ NODE_ENV: 'development', IL_DEV_AUTH: '1', IL_TEST_REC_MINUTE_MS: '1000' });
    assert.equal(r.code, 1);
    assert.match(r.out, /IL_TEST_REC_MINUTE_MS só vale nos testes \(NODE_ENV=test\)/);
    r = await refuse({ NODE_ENV: 'production', ...login, ...secret, IL_TEST_REC_MINUTE_MS: '1000' });
    assert.equal(r.code, 1);
    assert.match(r.out, /IL_TEST_REC_MINUTE_MS/);
    r = await refuse({ IL_DEV_AUTH: '1', IL_TEST_REC_MINUTE_MS: '1000' }); // sem NODE_ENV
    assert.equal(r.code, 1);
    assert.match(r.out, /IL_TEST_REC_MINUTE_MS/);
  });

  await test('sem login: 401 na API, no stream e no MCP', async () => {
    for (const [m, p] of [['GET', '/api/roteiros'], ['GET', '/api/events'], ['GET', '/api/profile'], ['GET', '/api/settings'], ['PUT', '/api/settings'], ['GET', '/api/level-profiles'], ['PUT', '/api/level-profiles/A1'], ['DELETE', '/api/level-profiles/A1'], ['POST', '/api/interview/start'], ['GET', '/api/connector'], ['GET', '/api/avatar/ember']]) {
      const r = await api(m, p, undefined, null);
      assert.equal(r.status, 401, `${m} ${p}`);
      assert.equal(r.json.error, 'Faça login para continuar.');
      assert.equal(r.headers.get('x-robots-tag'), 'noindex, nofollow');
    }
    assert.equal((await api('GET', '/api/roteiros', undefined, 'outro')).status, 401);
    const m1 = await fetch(MCP, { method: 'POST', body: '{}' });
    assert.equal(m1.status, 401);
    assert.equal(m1.headers.get('x-robots-tag'), 'noindex, nofollow');
    const m2 = await fetch(MCP, { method: 'POST', headers: { Authorization: 'Bearer il_xxx' }, body: '{}' });
    assert.equal(m2.status, 401);
    const m3 = await fetch(MCP, { method: 'POST', headers: { Authorization: 'Bearer dev' }, body: '{}' });
    assert.equal(m3.status, 401, 'o login da interface não vale no MCP');
    assert.equal((await fetch(MCP)).status, 405);
  });

  await test('validação de ids e caminhos', async () => {
    for (const id of ['..%2F..%2Fpackage.json', 'EMBER', 'nao-existe', '..', 'ember.vrm']) {
      const r = await api('GET', `/api/avatar/${id}`);
      assert.equal(r.status, 404, id);
    }
    const r = await fetch(`${base}/api/avatar/ember`, { headers: { Authorization: 'Bearer dev' } });
    assert.equal(r.status, 200);
    const b = new Uint8Array(await r.arrayBuffer());
    assert.equal(String.fromCharCode(...b.slice(0, 4)), 'glTF');
    assert.equal(r.headers.get('x-avatar-id'), 'ember');
    assert.equal((await api('GET', '/api/avatar')).status, 200);
    assert.equal((await api('POST', '/api/interview/start', { roteiroId: '../x' })).status, 400);
    assert.equal((await api('POST', '/api/interview/start', { roteiroId: 'nao-existe' })).status, 404);
    // Elenco inválido: o mesmo avatar nos dois papéis, id desconhecido ou formato errado.
    for (const cast of [{ interviewer: 'ember', coach: 'ember' }, { interviewer: 'ember', coach: 'zed' }, { interviewer: 'nova' }, 'ember', ['ember', 'nova']]) {
      const r = await api('POST', '/api/interview/start', { roteiroId: 'mock-rapido-a1', cast });
      assert.equal(r.status, 400, JSON.stringify(cast));
      assert.match(r.json.error, /Elenco inválido/);
    }
    assert.equal((await api('POST', '/api/interview/send', { sessionId: 'x', text: 'oi' })).status, 404);
    assert.equal((await api('POST', '/api/interview/end', { sessionId: '00000000-0000-0000-0000-000000000000' })).status, 404);
    const big = await api('PUT', '/api/profile', { nome: 'x'.repeat(70000) });
    assert.equal(big.status, 413);
    const bad = await api('PUT', '/api/profile', { anos_experiencia: 99 });
    assert.equal(bad.status, 400);
    assert.match(bad.json.error, /Anos de experiência/);
    assert.equal((await api('GET', '/.well-known/oauth-protected-resource', undefined, null)).status, 404);
  });

  await test('perfil por usuário: get/put', async () => {
    const g0 = await api('GET', '/api/profile');
    assert.deepEqual(g0.json, { exists: false, profile: null });
    const p = await api('PUT', '/api/profile', { nome: 'Teste', cargo: 'Backend', anos_experiencia: '3', stack: ['Java'] });
    assert.equal(p.status, 200);
    assert.equal(p.json.anos_experiencia, 3);
    const g1 = await api('GET', '/api/profile');
    assert.equal(g1.json.exists, true);
    assert.equal(g1.json.profile.nome, 'Teste');
    assert.ok(existsSync(path.join(dataDir, 'users', 'dev', 'profile.json')));
  });

  // Nível de inglês nas preferências. O teste de gravação (e2e-etapa2.mjs) confere que o aluno `dev`
  // nunca gravou preferências: no fim o settings.json é apagado.
  const devSettingsFile = path.join(dataDir, 'users', 'dev', 'settings.json');
  await test('preferências: nível de inglês (padrão A1, PUT com B2, PUT sem o nível mantém, inválido é 400, settings.json antigo lê A1)', async () => {
    try {
      assert.deepEqual((await api('GET', '/api/settings')).json, { recordVideo: false, englishLevel: 'A1' });
      const p = await api('PUT', '/api/settings', { recordVideo: false, englishLevel: 'B2' });
      assert.equal(p.status, 200);
      assert.deepEqual(p.json, { recordVideo: false, englishLevel: 'B2' });
      assert.deepEqual((await api('GET', '/api/settings')).json, { recordVideo: false, englishLevel: 'B2' });
      // A tela antiga só manda recordVideo: o nível guardado continua.
      assert.deepEqual((await api('PUT', '/api/settings', { recordVideo: true })).json, { recordVideo: true, englishLevel: 'B2' });
      assert.deepEqual((await api('GET', '/api/settings')).json, { recordVideo: true, englishLevel: 'B2' });
      for (const bad of ['Z9', 'b2', '', 2, null]) {
        const r = await api('PUT', '/api/settings', { recordVideo: false, englishLevel: bad });
        assert.equal(r.status, 400, JSON.stringify(bad));
        assert.match(r.json.error, /englishLevel/);
      }
      assert.deepEqual((await api('GET', '/api/settings')).json, { recordVideo: true, englishLevel: 'B2' }, 'nada mudou');
      // Arquivo de antes do nível: lê recordVideo como estava e o nível padrão.
      writeFileSync(devSettingsFile, JSON.stringify({ recordVideo: true }));
      assert.deepEqual((await api('GET', '/api/settings')).json, { recordVideo: true, englishLevel: 'A1' });
    } finally {
      rmSync(devSettingsFile, { force: true });
    }
  });

  await test('nível de inglês: contrato do LocalStorage (preferência englishLevel e perfis de nível)', async () => {
    await buildThemeContract();
    const lp = await import(pathToFileURL(path.join(root, 'out', 'test-themes', 'levelProfileContract.mjs')).href);
    await lp.levelProfileStorageContract(new lp.LocalStorage(mkdtempSync(path.join(os.tmpdir(), 'il-levels-'))), { userId: 'dev' });
  });

  await test('perfis de nível: GET com os 6 padrões; o admin salva o A1 (isDefault false), inválido é 400, DELETE volta ao padrão', async () => {
    const LEVELS = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'];
    const file = path.join(dataDir, 'level-profiles.json');
    const g0 = await api('GET', '/api/level-profiles');
    assert.equal(g0.status, 200);
    assert.deepEqual(g0.json.map((e) => e.profile.level), LEVELS);
    assert.ok(g0.json.every((e) => e.isDefault === true));
    assert.equal(g0.json[0].profile.client.ttsSpeed, 0.85);
    assert.equal(g0.json[3].profile.client.ttsSpeed, 1);
    const a1 = structuredClone(g0.json[0].profile);
    const edited = { ...a1, interviewer: { ...a1.interviewer, maxWordsPerSentence: 10 }, client: { ...a1.client, ttsSpeed: 0.8 } };

    // Inválidos: 400 e nada é gravado.
    for (const [lvl, body] of [
      ['A1', { ...edited, level: 'A2' }],
      ['A1', { ...edited, client: { ...edited.client, ttsSpeed: 5 } }],
      ['A1', { ...edited, interviewer: { ...edited.interviewer, vocabulary: 'fancy' } }],
      ['A1', {}],
      ['Z9', { ...edited, level: 'Z9' }],
    ]) {
      const r = await api('PUT', `/api/level-profiles/${lvl}`, body);
      assert.equal(r.status, 400, `${lvl} ${JSON.stringify(body).slice(0, 80)}`);
    }
    assert.ok(!existsSync(file), 'nenhum level-profiles.json foi criado');

    const put = await api('PUT', '/api/level-profiles/A1', edited);
    assert.equal(put.status, 200);
    assert.deepEqual(put.json, { profile: edited, isDefault: false });
    const g1 = (await api('GET', '/api/level-profiles')).json;
    assert.deepEqual(g1[0], { profile: edited, isDefault: false });
    assert.ok(g1.slice(1).every((e) => e.isDefault === true));
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).profiles.A1.updatedBy, 'dev', 'guarda quem mudou');

    // Uma entrada ilegível no arquivo é ignorada (vale o padrão do nível).
    const disk = JSON.parse(readFileSync(file, 'utf8'));
    disk.profiles.B1 = { profile: { level: 'B1', lixo: true }, updatedBy: 'dev', updatedAt: new Date().toISOString() };
    writeFileSync(file, JSON.stringify(disk));
    const g2 = (await api('GET', '/api/level-profiles')).json;
    assert.equal(g2[0].isDefault, false);
    assert.deepEqual(g2[2], g0.json[2]);

    const del = await api('DELETE', '/api/level-profiles/A1');
    assert.equal(del.status, 200);
    assert.deepEqual(del.json, g0.json[0]);
    assert.equal((await api('DELETE', '/api/level-profiles/A1')).status, 200, 'apagar de novo não é erro');
    assert.equal((await api('DELETE', '/api/level-profiles/Z9')).status, 400);
    assert.deepEqual((await api('GET', '/api/level-profiles')).json, g0.json);
    rmSync(file, { force: true });
  });

  await test('documentos do aluno (CV e LinkedIn em Markdown): rotas GET/PUT/DELETE e contrato do LocalStorage', async () => {
    const url = '/api/documents/cv';
    assert.equal((await api('GET', url)).json, null);
    assert.equal((await api('GET', url)).status, 200);
    const md = '# Alex Example\n\n## EXPERIENCE\n\nBackend developer at a fictional company.';
    const p1 = await api('PUT', url, { markdown: md, sourceName: 'C:\\Users\\x\\alex-cv.pdf' });
    assert.equal(p1.status, 200);
    assert.equal(p1.json.sourceName, 'alex-cv.pdf');
    assert.deepEqual((await api('GET', url)).json, p1.json);
    assert.ok(existsSync(path.join(dataDir, 'users', 'dev', 'documents', 'cv.json')));
    await sleep(10);
    const p2 = await api('PUT', url, { markdown: `${md}\n- Added line`, sourceName: p1.json.sourceName });
    assert.equal(p2.status, 200);
    assert.ok(p2.json.updatedAt > p1.json.updatedAt);
    assert.deepEqual((await api('GET', url)).json, p2.json);
    assert.equal((await api('GET', '/api/documents/linkedin')).json, null);
    // A full 30 KB document passes the body limit even when JSON escaping makes it much bigger:
    // quotes and line breaks (2 bytes each), and accents sent as \u escapes (6 bytes for 2).
    const quotes = `x${'"\n'.repeat(15359)}x`;
    const full = await api('PUT', '/api/documents/linkedin', { markdown: quotes });
    assert.equal(full.status, 200, JSON.stringify(full.json).slice(0, 200));
    assert.equal(full.json.markdown, quotes);
    const asciiJson = JSON.stringify({ markdown: 'é'.repeat(15360) }).replace(/é/g, '\\u00e9');
    assert.ok(asciiJson.length > 90 * 1024);
    const accents = await fetch(`${base}/api/documents/linkedin`, { method: 'PUT', headers: { Authorization: 'Bearer dev', 'Content-Type': 'application/json' }, body: asciiJson });
    assert.equal(accents.status, 200);
    assert.equal((await accents.json()).markdown, 'é'.repeat(15360));
    // Errors: bad kind, too big (with its own message, not 413), empty, no login.
    const badKind = await api('PUT', '/api/documents/resume', { markdown: md });
    assert.equal(badKind.status, 400);
    assert.match(badKind.json.error, /"cv" ou "linkedin"/);
    assert.equal((await api('GET', '/api/documents/..%2Fprofile')).status, 400);
    assert.equal((await api('DELETE', '/api/documents/x')).status, 400);
    const big = await api('PUT', url, { markdown: '\n'.repeat(5) + 'a'.repeat(31000) });
    assert.equal(big.status, 400);
    assert.match(big.json.error, /limite de 30 KB/);
    assert.equal((await api('PUT', url, { markdown: ' ' })).status, 400);
    assert.equal((await api('PUT', url, 'texto')).status, 400);
    assert.equal((await api('PUT', url, { markdown: 'x'.repeat(250 * 1024) })).status, 413);
    assert.deepEqual((await api('GET', url)).json, p2.json, 'nothing changed');
    for (const [m, b] of [['GET'], ['PUT', { markdown: md }], ['DELETE']]) {
      assert.equal((await api(m, url, b, null)).status, 401, m);
    }
    assert.deepEqual((await api('DELETE', url)).json, { ok: true });
    assert.deepEqual((await api('DELETE', url)).json, { ok: true }, 'no error when there is none');
    assert.equal((await api('GET', url)).json, null);
    assert.deepEqual((await api('DELETE', '/api/documents/linkedin')).json, { ok: true });
    assert.equal(existsSync(path.join(dataDir, 'users', 'dev', 'documents', 'cv.json')), false);

    // Contract on a LocalStorage of the server's own data folder (other users).
    await buildThemeContract(); // builds both contracts
    const mod = await import(pathToFileURL(path.join(root, 'out', 'test-themes', 'studentDocumentsContract.mjs')).href);
    const storage = new mod.LocalStorage(dataDir);
    await mod.studentDocumentsContract(storage, {
      userA: 'doc-a',
      userB: 'doc-b',
      writeOldProfile: async (userId, data) => writeFileSync(path.join(storage.userDir(userId), 'profile.json'), JSON.stringify(data)),
    });
    assert.ok(existsSync(path.join(dataDir, 'users', 'doc-a', 'profile.json')));
    // An unreadable document file is treated as absent.
    writeFileSync(path.join(dataDir, 'users', 'doc-b', 'documents', 'cv.json'), '{not json');
    assert.equal(await storage.getStudentDocument('doc-b', 'cv'), null);
    assert.equal(await storage.deleteStudentDocument('doc-b', 'cv'), true);
  });

  await test('roteiros (temas publicados; o antigo mock-rapido-a1 é o tema screening-call)', async () => {
    const r = await api('GET', '/api/roteiros');
    assert.equal(r.status, 200);
    // Every built-in roteiro of content/roteiros is seeded; the old one is still the screening-call theme.
    const sc = r.json.find((x) => x.id === 'screening-call');
    assert.ok(sc, r.json.map((x) => x.id).join());
    assert.equal(new Set(r.json.map((x) => x.id)).size, r.json.length);
    assert.ok(r.json.every((x) => x.empresa_ficticia.nome === 'Lumora Pay'), 'one practice company for every theme');
    assert.equal(sc.nivel, 'A1-A2');
  });

  await test('temas: seed na 1ª subida, contrato do LocalStorage (golden do prompt incluído) e fallback para os YAML', async () => {
    const seeded = /conteúdo inicial gravado: (\d+) tema\(s\) \(([^)]*)\)/.exec(main.log());
    assert.ok(seeded && seeded[2].split(', ').includes('screening-call'), main.log());
    assert.equal(Number(seeded[1]), readdirSync(path.join(root, 'content', 'roteiros')).filter((f) => f.endsWith('.yaml')).length, 'one theme per roteiro file');
    assert.ok(existsSync(path.join(dataDir, 'content.json')));
    const mod = await buildThemeContract();
    const contentDir = path.join(root, 'content');
    // A mesma pasta de dados do servidor: o seed da subida já está lá.
    const r = await mod.themeStorageContract(new mod.LocalStorage(dataDir), { contentDir, userId: 'dev', tag: randomBytes(3).toString('hex'), scratch: false });
    assert.equal(r.seededNow, false, 'o servidor já tinha gravado o conteúdo na subida');
    // Uma pasta vazia: o seed grava, e sem seed vale o fallback dos YAML.
    const fresh = new mod.LocalStorage(mkdtempSync(path.join(os.tmpdir(), 'il-themes-')));
    await mod.yamlFallbackCheck(fresh, contentDir);
    assert.equal((await mod.themeStorageContract(fresh, { contentDir, userId: 'dev', tag: 'b', scratch: true })).seededNow, true);
  });

  await test('temas: seed incremental numa instalação antiga (só screening-call, sem registro), segunda subida, tema apagado não volta', async () => {
    const mod = await buildThemeContract();
    const dir = mkdtempSync(path.join(os.tmpdir(), 'il-seed-'));
    await mod.themeSeedUpgradeContract(new mod.LocalStorage(dir), { contentDir: path.join(root, 'content'), userId: 'dev' });
    // The record is in content.json, apart from the themes.
    const file = JSON.parse(readFileSync(path.join(dir, 'content.json'), 'utf8'));
    assert.ok(file.offeredThemeIds.includes('screening-call') && file.offeredThemeIds.includes('contract-new-builtin'));
  });

  // ---------------------------------------------------------------------------
  const ev = openEvents();
  await ev.ready;

  await test('conector: status, token e troca invalidando o anterior (inclusive a chamada pendurada)', async () => {
    const s0 = await api('GET', '/api/connector');
    assert.equal(s0.json.hasToken, false);
    assert.equal(s0.json.state, 'disconnected');
    assert.equal(s0.json.phase, 'none');
    // Servidor em localhost: o conector se chama interview-lab-local (convive com o do site publicado).
    assert.equal(s0.json.serverName, 'interview-lab-local');
    assert.equal(s0.json.slashCommand, '/mcp__interview-lab-local__entrevista');
    const t1 = await newToken();
    assert.equal(t1.mcpUrl, s0.json.mcpUrl);
    assert.equal(
      t1.command,
      'claude mcp remove interview-lab-local -s local 2>/dev/null; claude mcp remove interview-lab-local -s project 2>/dev/null; claude mcp remove interview-lab-local -s user 2>/dev/null; ' +
        `claude mcp add -s user --transport http interview-lab-local "${s0.json.mcpUrl}" --header "Authorization: Bearer ${t1.token}"`,
    );
    assert.equal(t1.status.hasToken, true);
    assert.equal(t1.status.phase, 'pending');
    const a = new FakeAgent({ url: MCP, token: t1.token });
    await a.connect();
    const ready = (await api('GET', '/api/connector')).json;
    assert.equal(ready.phase, 'ready', 'o Claude Code se conectou com o token, mas não está na chamada');
    assert.ok(ready.lastAuthAt);
    const pending = a.turn(); // sem entrevista: fica pendurada
    await sleep(300);
    const st = await api('GET', '/api/connector');
    assert.equal(st.json.state, 'waiting');
    assert.equal(st.json.phase, 'live');
    const t2 = await newToken();
    assert.equal(t2.status.phase, 'pending', 'token novo: volta a esperar o Claude Code');
    assert.match(await pending, /token was replaced/);
    await assert.rejects(a.turn(), (e) => e.status === 401);
    const b = new FakeAgent({ url: MCP, token: t2.token });
    await b.connect();
    // guarda para os próximos testes
    globalThis.TOKEN = t2.token;
    await ev.waitFor((e) => e.type === 'connector' && e.status.tokenCreatedAt === t2.status.tokenCreatedAt, 3000, 'status do conector');
  });

  await test('MCP: initialize, tools/list, prompts/get, ping, método desconhecido', async () => {
    const a = new FakeAgent({ url: MCP, token: globalThis.TOKEN });
    const c = await a.connect();
    assert.ok(a.session);
    assert.equal(c.init.serverInfo.name, 'interview-lab-local');
    assert.match(c.init.instructions, /interview_turn/);
    // As ferramentas do rascunho de conteúdo (S8a) aparecem sempre; a lista é estática.
    assert.deepEqual(c.tools.map((t) => t.name), ['interview_turn', 'content_next_import', 'content_submit_draft']);
    assert.deepEqual(c.prompts.map((p) => p.name), ['entrevista', 'draft-content']);
    assert.match(await a.prompt(), /interview_turn/);
    const ping = await a.rpc('ping');
    assert.deepEqual(ping.body.result, {});
    const disc = await a.rpc('server/discover');
    assert.equal(disc.body.error.code, -32601);
    const other = await a.rpc('tools/call', { name: 'Bash', arguments: {} });
    assert.equal(other.body.result.isError, true);
    const bad = await a.rpc('tools/call', { name: 'interview_turn', arguments: { reply: 42 } });
    assert.equal(bad.body.result.isError, true);
  });

  await test('conector: token antigo recusado vira o estado "rejected" (com aviso ao vivo), sem mudar a resposta do /mcp; token novo volta a "ready"', async () => {
    const mark = ev.events.length;
    const old = await newToken();
    const cur = await newToken();
    assert.equal(old.token.slice(0, 19), cur.token.slice(0, 19), 'a etiqueta (antes do ponto) é a mesma em todos os tokens do usuário');
    const post = (token) =>
      fetch(MCP, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' });
    const shape = async (r) => [r.status, r.headers.get('www-authenticate'), await r.text()];
    // Formato certo, etiqueta de ninguém; formato antigo (sem etiqueta); lixo: ninguém muda de estado.
    const strangers = [`il_${'A'.repeat(16)}.${'b'.repeat(43)}`, `il_${'c'.repeat(43)}`, 'il_xxx'];
    const refs = [];
    for (const t of strangers) refs.push(await shape(await post(t)));
    assert.equal((await api('GET', '/api/connector')).json.phase, 'pending');
    // O token antigo do próprio aluno: a resposta é igual à de qualquer token inválido (sem oráculo)...
    const got = await shape(await post(old.token));
    assert.deepEqual(got, refs[0]);
    // ...e o cartão dele passa a mostrar a recusa, ao vivo.
    const e = await ev.waitFor((x) => x.type === 'connector' && x.status.phase === 'rejected', 3000, 'status rejected', mark);
    assert.ok(e.status.rejectedAt);
    const st = (await api('GET', '/api/connector')).json;
    assert.equal(st.phase, 'rejected');
    assert.ok(Date.parse(st.rejectedAt) > Date.parse(st.tokenCreatedAt));
    // O Claude Code se conecta com o token atual: a recusa fica para trás.
    await new FakeAgent({ url: MCP, token: cur.token }).connect();
    await ev.waitFor((x) => x.type === 'connector' && x.status.phase === 'ready', 3000, 'status ready', mark);
    assert.equal((await api('GET', '/api/connector')).json.rejectedAt, null);
    // Gerar outro token depois da recusa também a apaga (a recusa é anterior ao token).
    await post(cur.token.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A')));
    await ev.waitFor((x) => x.type === 'connector' && x.status.phase === 'rejected', 3000, 'rejected de novo', mark);
    const fresh = await newToken();
    assert.equal(fresh.status.phase, 'pending');
    globalThis.TOKEN = fresh.token;
  });

  await test('agente antes da chamada: espera vazia ("not started") e recebe a abertura quando o aluno começa', async () => {
    const a = new FakeAgent({ url: MCP, token: globalThis.TOKEN });
    await a.connect();
    await a.prompt();
    const t0 = Date.now();
    const first = await a.turn();
    assert.match(first, /^The student has not started the call yet/);
    assert.ok(Date.now() - t0 >= T.poll - 100, 'long-poll segurou');
    const waiting = a.turn();
    await sleep(200);
    const s = await api('POST', '/api/interview/start', { roteiroId: 'mock-rapido-a1' });
    assert.equal(s.status, 200);
    const brief = await waiting;
    assert.match(brief, /^INTERVIEW LAB: YOUR INSTRUCTIONS/);
    assert.match(brief, /CALL_STARTED/);
    // O perfil salvo entrou na abertura como cartão do aluno, dado não confiável (S5).
    assert.match(brief, /The candidate card follows \(private/);
    assert.match(brief, /<student_data source="candidate-card">\nname: Teste\nheadline: Backend\n/);
    const final = a.turn(a.replyFor(brief));
    await waitState(ev, s.json.sessionId, 'student_turn');
    await api('POST', '/api/interview/end', { sessionId: s.json.sessionId });
    assert.match(await final, /^INTERVIEW OVER/);
    const ended = await ev.waitFor((e) => e.type === 'interview' && e.event.sessionId === s.json.sessionId && e.event.type === 'ended', 3000);
    assert.equal(ended.event.reason, 'user_ended');
  });

  await test('entrevista completa: começa → agente entra depois → 3 falas (com coach) → fim', async () => {
    const mark = ev.events.length;
    const s = await api('POST', '/api/interview/start', { roteiroId: 'mock-rapido-a1' });
    assert.equal(s.status, 200);
    const sid = s.json.sessionId;
    assert.match(main.log(), /conteúdo: tema screening-call v1 nível A1 \(armazenamento\)/, 'o alias abre o tema do armazenamento, não o YAML');
    assert.deepEqual(s.json.cast, { interviewer: 'ember', coach: 'nova' }, 'sem cast: o padrão');
    assert.ok(s.json.blocks.length >= 3);
    assert.equal(s.json.maxStudentTurns, 40);
    await waitState(ev, sid, 'starting');
    // aguardando o agente: o status do conector avisa a interface
    await ev.waitFor((e) => e.type === 'connector' && e.status.awaitingAgent === true, 3000, 'awaitingAgent', mark);
    const mark2 = ev.events.length;
    const snap0 = (await api('GET', '/api/interview/current')).json;
    assert.equal(snap0.state, 'starting');
    assert.equal(snap0.thinking, true);
    await sleep(800); // o aluno vai até o Claude Code e roda o comando

    const a = new FakeAgent({ url: MCP, token: globalThis.TOKEN });
    await a.connect();
    await a.prompt();
    const brief = await a.turn();
    assert.match(brief, /^INTERVIEW LAB: YOUR INSTRUCTIONS/);
    assert.match(brief, /# Message to answer now\n<context block="perfil">[\s\S]*<\/context>\n<app>CALL_STARTED/);
    // Persona do elenco padrão: Angela entrevista, Miguel é o coach.
    assert.match(brief, /^You are Angela Martin, Talent Acquisition Partner at Lumora Pay/m);
    assert.match(brief, /In coach mode you are Miguel, not Angela Martin/);
    assert.doesNotMatch(brief, /Sarah/);
    await ev.waitFor((e) => e.type === 'connector' && e.status.awaitingAgent === false, 3000, 'awaitingAgent=false', mark2);

    // Resposta da abertura; a mesma chamada fica esperando a 1ª fala. Deixa passar do long-poll.
    let call = a.turn(a.replyFor(brief));
    await waitState(ev, sid, 'student_turn');
    assert.equal(countTurns(ev, sid), 1);
    assert.match(await call, /^Still waiting for the student/);
    call = a.turn();
    await sleep(200);
    assert.equal((await api('GET', '/api/connector')).json.state, 'waiting');

    const says = [
      'Hi Angela! I am a backend developer. I work with Java and Spring.',
      'Desculpa, não entendi. Pode me ajudar?',
      'I am interested because I want to work in an international team.',
    ];
    let msg;
    for (let i = 0; i < says.length; i++) {
      const r = await api('POST', '/api/interview/send', { sessionId: sid, text: says[i] });
      assert.equal(r.status, 200);
      const again = await api('POST', '/api/interview/send', { sessionId: sid, text: 'de novo' });
      assert.equal(again.status, 409);
      assert.equal(again.json.error, 'Aguarde Angela terminar de responder.');
      msg = await call;
      assert.ok(msg.includes(`<student>${says[i]}</student>`), msg);
      call = a.turn(a.replyFor(msg));
      await waitTurns(ev, sid, 1 + (i + 1) * 2);
      await waitState(ev, sid, 'student_turn');
      if (i === 0) {
        const empty = await api('POST', '/api/interview/send', { sessionId: sid, text: '   ' });
        assert.equal(empty.status, 409);
        assert.equal(empty.json.error, 'Mensagem vazia.');
      }
    }
    const turns = ev.interview(sid).filter((e) => e.type === 'turn').map((e) => e.turn);
    const coach = turns.filter((t) => t.role === 'interviewer' && t.mode === 'coach');
    assert.equal(coach.length, 1, 'uma resposta no modo coach');
    assert.match(coach[0].text, /^Oi, eu sou Miguel/, 'o coach se apresenta (agente falso lê o nome do prompt)');
    assert.equal(turns.at(-1).mode, 'interview', 'voltou ao modo entrevista');
    const student = turns.filter((t) => t.role === 'student');
    assert.equal(student.length, 3);
    assert.equal(student[1].mode, 'interview');
    assert.equal(student[2].mode, 'coach', 'a fala depois da ajuda foi no modo coach');

    const end = await api('POST', '/api/interview/end', { sessionId: sid });
    assert.equal(end.status, 200);
    assert.match(await call, /^INTERVIEW OVER/);
    const ended = await ev.waitFor((e) => e.type === 'interview' && e.event.sessionId === sid && e.event.type === 'ended', 3000);
    assert.equal(ended.event.reason, 'user_ended');
    assert.ok(ended.event.sessionDir && !ended.event.sessionDir.includes('/'), 'sessionDir é só o nome da pasta');

    const snap = (await api('GET', '/api/interview/current')).json;
    assert.equal(snap.state, 'ended');
    assert.equal(snap.transcript.length, 7);
    assert.equal(snap.endReason, 'user_ended');
    assert.equal(snap.sessionDir, ended.event.sessionDir);
    assert.deepEqual(snap.cast, { interviewer: 'ember', coach: 'nova' });

    const file = path.join(dataDir, 'users', 'dev', 'sessions', ended.event.sessionDir, 'session.json');
    assert.ok(existsSync(file), 'session.json no disco');
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(saved.sessionId, sid);
    assert.equal(saved.endReason, 'user_ended');
    assert.equal(saved.transcript.length, 7);
    assert.equal(saved.profileProvided, true);
    assert.deepEqual(saved.cast, { interviewer: 'ember', coach: 'nova' });
    assert.deepEqual(saved.speakers, { interviewer: 'Angela Martin', coach: 'Miguel' });
    // O relatório devolve os nomes gravados; uma sessão antiga (sem `speakers`) continua "Sarah".
    const rep = await api('GET', `/api/sessions/${sid}`);
    assert.equal(rep.status, 200);
    assert.deepEqual(rep.json.speakers, { interviewer: 'Angela Martin', coach: 'Miguel' });
    const legacy = { ...saved };
    delete legacy.cast;
    delete legacy.speakers;
    writeFileSync(file, JSON.stringify(legacy));
    assert.deepEqual((await api('GET', `/api/sessions/${sid}`)).json.speakers, { interviewer: 'Sarah Mitchell', coach: 'Coach' });
    writeFileSync(file, JSON.stringify(saved));
    assert.ok(saved.notes.length >= 3, 'hidden_notes guardadas');
    assert.ok(saved.transcript.filter((t) => t.role === 'interviewer').every((t) => t.format === 'json'));
    // as hidden_notes nunca vão para a interface
    assert.ok(!JSON.stringify(ev.events).includes('Pediu ajuda em português'));
    assert.ok(!JSON.stringify(snap).includes('Pediu ajuda em português'));
    const seq = ev.interview(sid).filter((e) => e.type === 'state').map((e) => e.state);
    assert.deepEqual(seq.slice(0, 3), ['starting', 'student_turn', 'interviewer_turn']);
    assert.equal(seq.at(-1), 'ended');
  });

  await test('elenco escolhido: Nova entrevista (Michael Scott) e Ember é a coach (Bia)', async () => {
    const cast = { interviewer: 'nova', coach: 'ember' };
    const s = await api('POST', '/api/interview/start', { roteiroId: 'mock-rapido-a1', cast });
    assert.equal(s.status, 200);
    assert.deepEqual(s.json.cast, cast);
    const a = new FakeAgent({ url: MCP, token: globalThis.TOKEN });
    await a.connect();
    await a.prompt();
    const brief = await a.turn();
    assert.match(brief, /^You are Michael Scott, Talent Acquisition Partner/m);
    assert.match(brief, /In coach mode you are Bia, not Michael Scott/);
    const final = a.turn(a.replyFor(brief));
    await waitState(ev, s.json.sessionId, 'student_turn');
    const snap = (await api('GET', '/api/interview/current')).json;
    assert.deepEqual(snap.cast, cast);
    assert.match(snap.transcript[0].text, /^Hi, I am Michael from Lumora Pay/);
    await api('POST', '/api/interview/end', { sessionId: s.json.sessionId });
    assert.match(await final, /^INTERVIEW OVER/);
  });

  await test('nível da sessão: A1 (padrão) e B2 (pelas preferências e pelo `level` do pedido) mudam o prompt, o `level` do start e do snapshot; nível inválido é 400', async () => {
    /** Começa uma entrevista, pega a 1ª entrega do agente (as instruções) e encerra. */
    const briefOf = async (body) => {
      const s = await api('POST', '/api/interview/start', { roteiroId: 'mock-rapido-a1', ...body });
      assert.equal(s.status, 200, JSON.stringify(s.json));
      const a = new FakeAgent({ url: MCP, token: globalThis.TOKEN });
      await a.connect();
      await a.prompt();
      const brief = await a.turn();
      const final = a.turn(a.replyFor(brief));
      await waitState(ev, s.json.sessionId, 'student_turn');
      const snap = (await api('GET', '/api/interview/current')).json;
      await api('POST', '/api/interview/end', { sessionId: s.json.sessionId });
      assert.match(await final, /^INTERVIEW OVER/);
      return { start: s.json, snap, brief };
    };
    try {
      for (const bad of ['Z9', 'a1', 3, '']) {
        const r = await api('POST', '/api/interview/start', { roteiroId: 'mock-rapido-a1', level: bad });
        assert.equal(r.status, 400, JSON.stringify(bad));
        assert.equal(r.json.error, 'Nível inválido.');
      }
      const a1 = await briefOf({});
      assert.deepEqual(a1.start.level, { level: 'A1', ttsSpeed: 0.85, captionsDefault: true });
      assert.deepEqual(a1.snap.level, a1.start.level);
      assert.match(main.log(), /conteúdo: tema screening-call v1 nível A1 /);
      assert.match(a1.brief, /level A1/);

      assert.equal((await api('PUT', '/api/settings', { recordVideo: false, englishLevel: 'B2' })).status, 200);
      const b2 = await briefOf({});
      assert.equal(b2.start.level.level, 'B2');
      assert.equal(b2.start.level.ttsSpeed, 1);
      assert.deepEqual(b2.snap.level, b2.start.level);
      assert.match(main.log(), /conteúdo: tema screening-call v1 nível B2 /);
      assert.match(b2.brief, /level B2/);
      assert.doesNotMatch(b2.brief, /A1/, 'o prompt do B2 não cita o A1');
      assert.notEqual(a1.brief, b2.brief);

      // O `level` do pedido vale só para esta sessão, acima do nível salvo (de volta ao A1).
      assert.equal((await api('PUT', '/api/settings', { recordVideo: false, englishLevel: 'A1' })).status, 200);
      const over = await briefOf({ level: 'B2' });
      assert.deepEqual(over.start.level, b2.start.level);
      assert.deepEqual(over.snap.level, b2.start.level);
      assert.equal(over.brief, b2.brief, 'mesmo nível, mesmo prompt');
      assert.equal((await api('GET', '/api/settings')).json.englishLevel, 'A1', 'o pedido não muda o nível salvo');
    } finally {
      rmSync(devSettingsFile, { force: true });
    }
  });

  await test('fim por quem entrevista (end_session): a chamada com a última resposta já devolve "INTERVIEW OVER"', async () => {
    const s = await api('POST', '/api/interview/start', { roteiroId: 'mock-rapido-a1' });
    const sid = s.json.sessionId;
    const a = new FakeAgent({ url: MCP, token: globalThis.TOKEN });
    a.endAfter = 1;
    await a.connect();
    await a.prompt();
    const brief = await a.turn();
    let call = a.turn(a.replyFor(brief));
    await waitState(ev, sid, 'student_turn');
    await api('POST', '/api/interview/send', { sessionId: sid, text: 'Thank you, Angela.' });
    const msg = await call;
    const last = a.replyFor(msg);
    assert.equal(JSON.parse(last).end_session, true);
    assert.match(await a.turn(last), /^INTERVIEW OVER/);
    const ended = await ev.waitFor((e) => e.type === 'interview' && e.event.sessionId === sid && e.event.type === 'ended', 3000);
    assert.equal(ended.event.reason, 'completed');
  });

  await test('reply sem nada pendente é ignorado; chamada sem reply com resposta devida reentrega a mensagem', async () => {
    const a = new FakeAgent({ url: MCP, token: globalThis.TOKEN });
    await a.connect();
    const t0 = Date.now();
    const ign = await a.turn('{"mode":"interview","speech":"hello","block_id":"perfil","hidden_notes":"","end_session":false}');
    assert.match(ign, /^Note: your reply was ignored/);
    assert.match(ign, /The student has not started the call yet/);
    assert.ok(Date.now() - t0 >= T.poll - 100);

    const s = await api('POST', '/api/interview/start', { roteiroId: 'mock-rapido-a1' });
    const sid = s.json.sessionId;
    const brief = await a.turn();
    assert.match(brief, /CALL_STARTED/);
    const re = await a.turn(); // "esqueceu" o reply
    assert.match(re, /^You have not answered this message yet/);
    assert.match(re, /CALL_STARTED/);
    const call = a.turn({ mode: 'interview', speech: 'Hi! Tell me about you.', block_id: 'perfil', hidden_notes: '', end_session: false }); // objeto em vez de string
    await waitState(ev, sid, 'student_turn');
    const t = ev.interview(sid).find((e) => e.type === 'turn');
    assert.equal(t.turn.text, 'Hi! Tell me about you.');
    await api('POST', '/api/interview/end', { sessionId: sid });
    assert.match(await call, /^INTERVIEW OVER/);
  });

  await test('long-poll abortado pelo cliente: a fala não se perde', async () => {
    const s = await api('POST', '/api/interview/start', { roteiroId: 'mock-rapido-a1' });
    const sid = s.json.sessionId;
    const a = new FakeAgent({ url: MCP, token: globalThis.TOKEN });
    await a.connect();
    const brief = await a.turn();
    const ctrl = new AbortController();
    const call = a.turn(a.replyFor(brief), { signal: ctrl.signal });
    await waitState(ev, sid, 'student_turn');
    await sleep(100);
    ctrl.abort();
    await assert.rejects(call);
    await sleep(100);
    assert.notEqual((await api('GET', '/api/connector')).json.state, 'waiting');
    await api('POST', '/api/interview/send', { sessionId: sid, text: 'Are you there?' });
    await sleep(100);
    const msg = await a.turn();
    assert.equal(msg, '<student>Are you there?</student>');
    const fin = a.turn(a.replyFor(msg));
    await waitTurns(ev, sid, 3);
    await api('POST', '/api/interview/end', { sessionId: sid });
    assert.match(await fin, /^INTERVIEW OVER/);
  });

  await test('chamadas concorrentes: a nova substitui a pendurada; outra sessão do Claude Code assume com a conversa até aqui', async () => {
    const s = await api('POST', '/api/interview/start', { roteiroId: 'mock-rapido-a1' });
    const sid = s.json.sessionId;
    const a = new FakeAgent({ url: MCP, token: globalThis.TOKEN });
    await a.connect();
    const brief = await a.turn();
    const p1 = a.turn(a.replyFor(brief));
    await waitState(ev, sid, 'student_turn');
    const p2 = a.turn();
    assert.match(await p1, /^This call was replaced/);
    await api('POST', '/api/interview/send', { sessionId: sid, text: 'I like Java.' });
    const msg = await p2;
    assert.equal(msg, '<student>I like Java.</student>');
    // Antes de a responder, o aluno abre outra sessão do Claude Code e roda o comando.
    const b = new FakeAgent({ url: MCP, token: globalThis.TOKEN });
    await b.connect();
    await b.prompt();
    const resume = await b.turn();
    assert.match(resume, /# The call is already in progress/);
    assert.match(resume, /\[your reply\]/);
    assert.match(resume, /# Message to answer now\n<student>I like Java.<\/student>/);
    assert.match(await a.turn(a.replyFor(msg)), /took over this interview/);
    const call = b.turn(b.replyFor(resume));
    await waitTurns(ev, sid, 3);
    await api('POST', '/api/interview/end', { sessionId: sid });
    assert.match(await call, /^INTERVIEW OVER/);
    assert.match(await a.turn(), /took over this interview/, 'a sessão aposentada continua de fora');
  });

  await test('contexto da sessão (S5): o pacote do bloco chega depois de mudar o block_id; a retomada manda só o pacote atual, uma vez', async () => {
    const s = await api('POST', '/api/interview/start', { roteiroId: 'mock-rapido-a1' });
    assert.equal(s.status, 200);
    const sid = s.json.sessionId;
    const R = (block_id, speech = 'Okay. Next question?') => JSON.stringify({ mode: 'interview', speech, block_id, hidden_notes: '', end_session: false });
    const packs = (text) => [...text.matchAll(/<context block="([\w/-]+)">/g)].map((m) => m[1]);
    let turns = 1;
    /** Responde, espera o turno de quem entrevista aparecer e manda a fala do aluno; devolve a próxima entrega. */
    const step = async (agent, reply, says) => {
      const p = agent.turn(reply);
      await waitTurns(ev, sid, turns);
      assert.equal((await api('POST', '/api/interview/send', { sessionId: sid, text: says })).status, 200);
      turns += 2;
      return p;
    };

    const a = new FakeAgent({ url: MCP, token: globalThis.TOKEN });
    await a.connect();
    const brief = await a.turn();
    // A 1ª entrega: o início não tem o apoio; o pacote do 1º bloco vem junto da abertura.
    assert.deepEqual(packs(brief), ['perfil']);
    assert.match(brief, /# Message to answer now\n<context block="perfil">[\s\S]*<\/context>\n<app>CALL_STARTED/);
    assert.match(brief, /# Support packs/);
    assert.doesNotMatch(brief, /vocabulario|chunks_followup/);
    assert.match(main.log(), /contexto: início ~\d+ tokens, pacotes \d+\/\d+\/\d+\/\d+ \(estimativa\)/);

    // Mesmo bloco: nenhum pacote.
    let msg = await step(a, R('perfil', 'Hi, I am Angela. Tell me about yourself.'), 'I am a developer.');
    assert.equal(msg, '<student>I am a developer.</student>');
    // O agente passa ao bloco "motivacao": a próxima mensagem leva o pacote dele, uma vez.
    msg = await step(a, R('motivacao', 'Why are you interested in this role?'), 'I like fintech.');
    assert.deepEqual(packs(msg), ['motivacao']);
    assert.match(msg, /^<context block="motivacao">[\s\S]*<\/context>\n<student>I like fintech\.<\/student>$/);
    assert.match(main.log(), /pacote de contexto do bloco motivacao vai com a próxima mensagem/);
    // Reentrega (chamada sem reply): o pacote continua junto.
    const re = await a.turn();
    assert.match(re, /^You have not answered this message yet/);
    assert.deepEqual(packs(re), ['motivacao']);

    // Outra sessão do Claude Code assume com a mensagem pendente (que leva o pacote): ele aparece uma vez,
    // e o histórico não tem o pacote do 1º bloco.
    const b = new FakeAgent({ url: MCP, token: globalThis.TOKEN });
    await b.connect();
    await b.prompt();
    const resume = await b.turn();
    assert.match(resume, /# The call is already in progress/);
    assert.deepEqual(packs(resume.split('# The call is already in progress')[1]), ['motivacao']);
    assert.ok(!packs(resume).includes('perfil'), 'o pacote antigo não volta');
    assert.match(resume, /\[message\]\n<app>CALL_STARTED/);
    assert.match(resume, /# Support pack of the current block\n<context block="motivacao">[\s\S]*<\/context>\n\n# Message to answer now\n<student>I like fintech\.<\/student>/);
    assert.match(await a.turn(R('motivacao')), /took over this interview/);

    // Continua no mesmo bloco: nada de pacote repetido.
    msg = await step(b, R('motivacao', 'Can you give me an example?'), 'Payments are cool.');
    assert.equal(msg, '<student>Payments are cool.</student>');

    // Muda de bloco e, antes da fala do aluno, uma 3ª sessão assume: a retomada leva o pacote novo,
    // e a fala seguinte não o repete.
    const pb = b.turn(R('projeto', "What's a project you're proud of?"));
    await waitTurns(ev, sid, turns);
    const c = new FakeAgent({ url: MCP, token: globalThis.TOKEN });
    await c.connect();
    const resume2 = await c.turn();
    assert.match(await pb, /took over this interview/);
    assert.deepEqual(packs(resume2.split('# The call is already in progress')[1]), ['projeto']);
    assert.match(resume2, /# Now\nThe student is answering/);
    const pc = c.turn();
    await api('POST', '/api/interview/send', { sessionId: sid, text: 'I built an app.' });
    turns += 2;
    assert.equal(await pc, '<student>I built an app.</student>');

    const fin = c.turn(R('projeto', 'Thanks!'));
    await waitTurns(ev, sid, turns);
    await api('POST', '/api/interview/end', { sessionId: sid });
    assert.match(await fin, /^INTERVIEW OVER/);
    const ended = await ev.waitFor((e) => e.type === 'interview' && e.event.sessionId === sid && e.event.type === 'ended', 5000, 'ended');
    // O snapshot do contexto fica no session.json (e na coluna context_snapshot no Postgres): só ids e hashes.
    const saved = JSON.parse(readFileSync(path.join(dataDir, 'users', 'dev', 'sessions', ended.event.sessionDir, 'session.json'), 'utf8'));
    const cs = saved.contextSnapshot;
    assert.equal(cs.version, 1);
    assert.deepEqual(cs.themes, [{ id: 'screening-call', version: 1, packLevel: 'A1' }]);
    assert.equal(cs.level, 'A1');
    assert.deepEqual(cs.plan, [{ themeId: 'screening-call', blockIds: ['perfil', 'motivacao', 'projeto', 'logistica'] }]);
    assert.match(cs.levelProfileHash, /^[0-9a-f]{8}$/);
    for (const n of Object.values(cs.tokens.packs)) assert.ok(n > 0 && n <= 800, `pacote de ${n} tokens`);
  });

  // ---------------------------------------------------------------------------
  // S7: several themes in one call (synthetic behavioral theme, original text, made only for this test).
  const BT = 'e2e-behavioral';
  const MARK = 'MARKER-BEHAVIORAL-PACK';
  await test('vários temas (S7): GET /api/lobby separa empresa e temas; o início recusa temas repetidos, demais e inválidos', async () => {
    const block = (id, title, q) => ({
      id,
      title,
      purpose: 'A short real story.',
      answerFramework: 'star',
      grammarPointIds: [],
      questions: [{ id: `${id}-q`, text: q, variations: [], followUps: ['What did you learn?'], checks: [] }],
    });
    const theme = {
      id: BT,
      title: 'E2E behavioral',
      summary: 'Synthetic behavioral theme for the e2e.',
      kind: 'behavioral',
      durationHintMin: 5,
      interviewer: { role: 'Engineering Manager' },
      blocks: [block('story-1', 'A hard bug', 'Tell me about a hard bug you fixed.'), block('story-2', 'A disagreement', 'Tell me about a time you disagreed with a teammate.')],
      selfCheck: ['I told a real story.'],
    };
    assert.equal((await api('POST', '/api/themes', theme)).status, 200);
    assert.equal((await api('POST', `/api/themes/${BT}/publish`)).status, 200);
    const pack = {
      themeId: BT,
      level: 'A1',
      hintTiming: 'after-attempt',
      frames: [{ blockId: 'story-1', step: 'A', template: `${MARK}: I fixed the bug in [system].`, slots: { system: ['the API'] } }],
      vocabulary: [{ term: 'deadline', category: 'work', blockId: 'story-2' }],
      commonMistakes: [],
      explanationsPt: [],
      modelAnswers: [],
    };
    assert.equal((await api('PUT', `/api/themes/${BT}/packs/A1`, pack)).status, 200);

    const lobby = await api('GET', '/api/lobby');
    assert.equal(lobby.status, 200);
    // Canonical order: screening before behavioral, whatever the creation order.
    const ids = lobby.json.themes.map((t) => t.id);
    assert.ok(ids.indexOf('screening-call') >= 0 && ids.indexOf('screening-call') < ids.indexOf(BT), ids.join());
    assert.deepEqual(lobby.json.themes.find((t) => t.id === BT), {
      id: BT, title: 'E2E behavioral', summary: 'Synthetic behavioral theme for the e2e.', kind: 'behavioral', durationHintMin: 5, interviewerRole: 'Engineering Manager',
    });
    assert.equal(lobby.json.maxThemes, 3);
    assert.ok(lobby.json.company && lobby.json.company.name && Array.isArray(lobby.json.company.stack), 'a empresa vem à parte');
    assert.equal((await api('GET', '/api/lobby', undefined, 'outro')).status, 401);

    for (const [body, status, msg] of [
      [{ themeIds: [] }, 400, /pelo menos um tema/],
      [{ themeIds: ['screening-call', BT, 'a', 'b'] }, 400, /no máximo 3 temas/],
      [{ themeIds: ['screening-call', 'mock-rapido-a1'] }, 400, /duas vezes/],
      [{ themeIds: 'screening-call' }, 400, /Temas inválidos/],
      [{ themeIds: ['../x'] }, 400, /Temas inválidos/],
      [{ themeIds: ['screening-call', 'nao-existe'] }, 404, /Roteiro não encontrado/],
    ]) {
      const r = await api('POST', '/api/interview/start', body);
      assert.equal(r.status, status, JSON.stringify(body));
      assert.match(r.json.error, msg);
    }
  });

  await test('vários temas (S7): ordem real da entrevista, ids compostos, aviso de troca de tema e o pacote certo; o encerramento uma vez no fim; a retomada não perde o aviso', async () => {
    // Asked in the "wrong" order and with the alias: the server runs screening first.
    const s = await api('POST', '/api/interview/start', { themeIds: [BT, 'mock-rapido-a1'], level: 'A1' });
    assert.equal(s.status, 200, JSON.stringify(s.json));
    const sid = s.json.sessionId;
    assert.deepEqual(s.json.themeIds, ['screening-call', BT]);
    assert.deepEqual(s.json.themes.map((t) => [t.key, t.themeId]), [['screening-call', 'screening-call'], [BT, BT], ['closing', null]]);
    assert.deepEqual(s.json.themes.map((t) => t.minutes), [6, 5, 2]);
    assert.ok(s.json.themes.reduce((n, t) => n + t.turnBudget, 0) <= s.json.maxStudentTurns);
    assert.deepEqual(s.json.blocks.map((b) => `${b.theme}:${b.id}`), [
      'screening-call:screening-call/perfil',
      'screening-call:screening-call/motivacao',
      'screening-call:screening-call/projeto',
      `${BT}:${BT}/story-1`,
      `${BT}:${BT}/story-2`,
      'closing:screening-call/logistica',
    ]);
    const cur = await api('GET', '/api/interview/current');
    assert.equal(cur.json.roteiroId, `screening-call+${BT}`);
    assert.deepEqual(cur.json.themeIds, ['screening-call', BT]);

    const R = (block_id, speech = 'Okay. Next question?', end = false) => JSON.stringify({ mode: 'interview', speech, block_id, hidden_notes: '', end_session: end });
    const packs = (text) => [...text.matchAll(/<context block="([\w/-]+)">/g)].map((m) => m[1]);
    const notices = (text) => [...text.matchAll(/<app>(THEME_\w+)/g)].map((m) => m[1]);
    let turns = 1;
    const step = async (agent, reply, says) => {
      const p = agent.turn(reply);
      await waitTurns(ev, sid, turns);
      assert.equal((await api('POST', '/api/interview/send', { sessionId: sid, text: says })).status, 200);
      turns += 2;
      return p;
    };

    const a = new FakeAgent({ url: MCP, token: globalThis.TOKEN });
    await a.connect();
    const brief = await a.turn();
    assert.deepEqual(packs(brief), ['screening-call/perfil']);
    const at = (re) => brief.search(re);
    assert.ok(at(/Theme "screening-call"/) > 0 && at(/Theme "screening-call"/) < at(new RegExp(`Theme "${BT}"`)), 'screening antes do behavioral');
    assert.ok(at(new RegExp(`Theme "${BT}"`)) < at(/Closing \(once/), 'o encerramento no fim');
    assert.match(brief, new RegExp(`one of: "screening-call/perfil", .*"${BT}/story-1", "${BT}/story-2", "screening-call/logistica"\\.`));
    assert.match(brief, /Greet the candidate only once/);
    assert.ok(!brief.includes(MARK), 'o apoio do 2º tema não vai no início');
    assert.match(main.log(), new RegExp(`temas: screening-call 6 min/\\d+ turnos → ${BT} 5 min/\\d+ turnos → closing 2 min/\\d+ turnos`));

    let msg = await step(a, R('screening-call/perfil', 'Hi, I am Angela. Tell me about yourself.'), 'I am a developer.');
    assert.equal(msg, '<student>I am a developer.</student>');
    msg = await step(a, R('screening-call/projeto', 'Tell me about a project.'), 'I built an app.');
    assert.deepEqual(packs(msg), ['screening-call/projeto']);
    assert.deepEqual(notices(msg), []);

    // The agent moves to the 2nd theme: the next message has the theme-change notice and that theme's pack.
    msg = await step(a, R(`${BT}/story-1`, 'Thanks. Now, tell me about a hard bug you fixed.'), 'I fixed a bug in the API.');
    assert.deepEqual(packs(msg), [`${BT}/story-1`]);
    assert.ok(msg.includes(MARK), 'o pacote é o do tema novo');
    assert.match(
      msg,
      new RegExp(`^<context block="${BT}/story-1">[\\s\\S]*</context>\\n<app>THEME_CHANGED: you are now in theme "${BT}" \\(E2E behavioral\\), part 2 of 3, about 5 min / \\d+ candidate turns\\.[^<]*</app>\\n<student>I fixed a bug in the API\\.</student>$`),
    );
    assert.match(main.log(), new RegExp(`aviso de troca de tema: ${BT}`));
    msg = await step(a, R(`${BT}/story-2`, 'Tell me about a disagreement.'), 'We talked about it.');
    assert.deepEqual(packs(msg), [`${BT}/story-2`]);
    assert.deepEqual(notices(msg), [], 'mesmo tema: sem aviso');

    // The agent moves to the closing and, before the student speaks, another Claude Code session takes
    // over: the resume carries the closing pack, and the theme notice still goes with the next message.
    const pa = a.turn(R('screening-call/logistica', 'Do you have any questions for me?'));
    await waitTurns(ev, sid, turns);
    const b = new FakeAgent({ url: MCP, token: globalThis.TOKEN });
    await b.connect();
    const resume = await b.turn();
    assert.match(await pa, /took over this interview/);
    assert.deepEqual(packs(resume.split('# The call is already in progress')[1]), ['screening-call/logistica']);
    assert.ok(!resume.split('# The call is already in progress')[1].includes(MARK), 'a retomada não reenvia pacotes antigos');
    const pb = b.turn();
    await api('POST', '/api/interview/send', { sessionId: sid, text: 'No questions, thank you.' });
    turns += 2;
    const last = await pb;
    assert.deepEqual(packs(last), [], 'o pacote já foi na retomada');
    assert.match(last, /^<app>THEME_CHANGED: you are now in the closing of the interview \(part 3 of 3\)[^<]*<\/app>\n<student>No questions, thank you\.<\/student>$/);

    const fin = b.turn(R('screening-call/logistica', 'Thank you! Goodbye.', true));
    const ended = await ev.waitFor((e) => e.type === 'interview' && e.event.sessionId === sid && e.event.type === 'ended', 5000, 'ended');
    assert.equal(ended.event.reason, 'completed');
    assert.match(await fin, /^INTERVIEW OVER/);
    const saved = JSON.parse(readFileSync(path.join(dataDir, 'users', 'dev', 'sessions', ended.event.sessionDir, 'session.json'), 'utf8'));
    assert.equal(saved.roteiroId, `screening-call+${BT}`);
    assert.match(saved.roteiroTitle, / \+ E2E behavioral$/);
    assert.deepEqual(saved.themeIds, ['screening-call', BT]);
    assert.deepEqual(saved.contextSnapshot.themes.map((t) => t.id), ['screening-call', BT]);
    assert.deepEqual(saved.contextSnapshot.plan, [
      { themeId: 'screening-call', blockIds: ['screening-call/perfil', 'screening-call/motivacao', 'screening-call/projeto'] },
      { themeId: BT, blockIds: [`${BT}/story-1`, `${BT}/story-2`] },
      { themeId: 'screening-call', blockIds: ['screening-call/logistica'] },
    ]);
    // The transcript keeps the composite block ids.
    assert.deepEqual([...new Set(saved.transcript.filter((t) => t.role === 'interviewer').map((t) => t.blockId))], [
      'screening-call/perfil', 'screening-call/projeto', `${BT}/story-1`, `${BT}/story-2`, 'screening-call/logistica',
    ]);
  });

  await test('vários temas (S7): THEME_TIME_UP pelo motor quando o 1º tema gasta os turnos, uma vez só, com o 1º bloco do tema seguinte', async () => {
    const s = await api('POST', '/api/interview/start', { themeIds: ['screening-call', BT] });
    assert.equal(s.status, 200);
    const sid = s.json.sessionId;
    const budget = s.json.themes[0].turnBudget;
    assert.ok(budget > 2 && budget < 35, `orçamento ${budget}`);
    const R = (speech) => JSON.stringify({ mode: 'interview', speech, block_id: 'screening-call/perfil', hidden_notes: '', end_session: false });
    const a = new FakeAgent({ url: MCP, token: globalThis.TOKEN });
    await a.connect();
    await a.turn();
    let turns = 1;
    const seen = [];
    for (let i = 1; i <= budget + 1; i++) {
      const p = a.turn(R(`Question ${i}?`));
      await waitTurns(ev, sid, turns);
      assert.equal((await api('POST', '/api/interview/send', { sessionId: sid, text: `Answer ${i}.` })).status, 200);
      turns += 2;
      const msg = await p;
      if (/THEME_TIME_UP/.test(msg)) seen.push({ i, msg });
    }
    assert.equal(seen.length, 1, 'uma vez só');
    assert.equal(seen[0].i, budget, 'no turno em que o orçamento acaba');
    assert.match(seen[0].msg, new RegExp(`^<app>THEME_TIME_UP: the time for theme "screening-call" is over\\. [^<]*move to theme "${BT}": ask the main question of block "${BT}/story-1"\\.</app>\\n<student>Answer ${budget}\\.</student>$`));
    assert.match(main.log(), /tempo do tema screening-call acabou: aviso enviado/);
    const fin = a.turn(R('Bye'));
    await waitTurns(ev, sid, turns);
    await api('POST', '/api/interview/end', { sessionId: sid });
    assert.match(await fin, /^INTERVIEW OVER/);
  });

  await test('vários temas (S7): o agente falso segue o aviso de tempo e o tema sai da lista ao ser apagado', async () => {
    // The fake agent jumps to the block named by THEME_TIME_UP (the budget itself is covered by themePlan.test.ts).
    const fa = new FakeAgent({ url: MCP, token: 'x' });
    fa.blocks = ['screening-call/perfil', 'screening-call/motivacao', `${BT}/story-1`, 'screening-call/logistica'];
    fa.blockIdx = 0;
    const r = JSON.parse(fa.replyFor(`<app>THEME_TIME_UP: the time for theme "screening-call" is over. Finish this point in one short sentence and move to theme "${BT}": ask the main question of block "${BT}/story-1".</app>\n<student>ok</student>`));
    assert.equal(r.block_id, `${BT}/story-1`);
    assert.deepEqual(fa.themeNotices.map((n) => n.split(':')[0]), ['THEME_TIME_UP']);
    assert.equal((await api('DELETE', `/api/themes/${BT}`)).status, 200);
    assert.ok(!(await api('GET', '/api/lobby')).json.themes.some((t) => t.id === BT));
  });

  await test('nova chamada com o agente esperando: ele recebe "INTERVIEW OVER" e depois a abertura da nova', async () => {
    const s1 = await api('POST', '/api/interview/start', { roteiroId: 'mock-rapido-a1' });
    const a = new FakeAgent({ url: MCP, token: globalThis.TOKEN });
    await a.connect();
    await a.prompt();
    const brief = await a.turn();
    const call = a.turn(a.replyFor(brief));
    await waitState(ev, s1.json.sessionId, 'student_turn');
    const s2 = await api('POST', '/api/interview/start', { roteiroId: 'mock-rapido-a1' });
    assert.match(await call, /^INTERVIEW OVER/);
    const ended = await ev.waitFor((e) => e.type === 'interview' && e.event.sessionId === s1.json.sessionId && e.event.type === 'ended', 3000);
    assert.equal(ended.event.reason, 'aborted');
    const brief2 = await a.turn(); // o aluno rodou o comando de novo
    assert.match(brief2, /^INTERVIEW LAB: YOUR INSTRUCTIONS/);
    const c2 = a.turn(a.replyFor(brief2));
    await waitState(ev, s2.json.sessionId, 'student_turn');
    await api('POST', '/api/interview/end', { sessionId: s2.json.sessionId });
    assert.match(await c2, /^INTERVIEW OVER/);
  });

  await test('o agente some no meio de um turno: erro pt-BR e fim com reason "error"', async () => {
    const s = await api('POST', '/api/interview/start', { roteiroId: 'mock-rapido-a1' });
    const sid = s.json.sessionId;
    const a = new FakeAgent({ url: MCP, token: globalThis.TOKEN });
    await a.connect();
    const brief = await a.turn();
    const call = a.turn(a.replyFor(brief));
    await waitState(ev, sid, 'student_turn');
    await api('POST', '/api/interview/send', { sessionId: sid, text: 'Hello?' });
    assert.equal(await call, '<student>Hello?</student>');
    // ...e o agente nunca mais chama.
    const err = await ev.waitFor((e) => e.type === 'interview' && e.event.sessionId === sid && e.event.type === 'error', T.gone + 3000, 'erro de agente sumido');
    assert.equal(err.event.message, 'Seu agente de IA desconectou. Use o prompt entrevista de novo (no Claude Code: /mcp__interview-lab-local__entrevista).');
    const ended = await ev.waitFor((e) => e.type === 'interview' && e.event.sessionId === sid && e.event.type === 'ended', 2000);
    assert.equal(ended.event.reason, 'error');
    // Se ele voltar, recebe o aviso de fim (para parar o loop).
    assert.match(await a.turn(a.replyFor('<student>Hello?</student>')), /^INTERVIEW OVER/);
  });

  await test('o agente não entra a tempo: erro pt-BR depois de IL_MCP_JOIN_MS', async () => {
    const s = await api('POST', '/api/interview/start', { roteiroId: 'mock-rapido-a1' });
    const sid = s.json.sessionId;
    const err = await ev.waitFor((e) => e.type === 'interview' && e.event.sessionId === sid && e.event.type === 'error', T.join + 3000, 'erro de entrada');
    assert.match(err.event.message, /^Seu agente de IA não entrou na chamada em 1 minuto\. Logo depois de começar a chamada, use o prompt entrevista no seu agente \(no Claude Code: \/mcp__interview-lab-local__entrevista\)/);
    const c = await api('GET', '/api/connector');
    assert.equal(c.json.awaitingAgent, false);
  });

  await test('health: turno do agente que estoura o prazo ou é desligado conta à parte', async () => {
    const before = (await api('GET', '/api/health', undefined, null)).json.agentTurn;
    // Prazo: o agente recebe a fala do aluno e nunca responde.
    let s = await api('POST', '/api/interview/start', { roteiroId: 'mock-rapido-a1' });
    let sid = s.json.sessionId;
    let a = new FakeAgent({ url: MCP, token: globalThis.TOKEN });
    await a.connect();
    let brief = await a.turn();
    let call = a.turn(a.replyFor(brief));
    await waitState(ev, sid, 'student_turn');
    await api('POST', '/api/interview/send', { sessionId: sid, text: 'Hello?' });
    assert.equal(await call, '<student>Hello?</student>');
    // Continua chamando sem responder (para não cair como agente sumido) até o prazo do turno.
    const ended = ev.waitFor((e) => e.type === 'interview' && e.event.sessionId === sid && e.event.type === 'ended', T.turn + 3000, 'fim por prazo');
    let over = false;
    void ended.then(() => (over = true), () => (over = true));
    while (!over) {
      await a.turn();
      await sleep(500);
    }
    assert.equal((await ended).event.reason, 'error');
    const mid = (await api('GET', '/api/health', undefined, null)).json.agentTurn;
    assert.equal(mid.timeout, before.timeout + 1, JSON.stringify(mid));
    assert.equal(mid.failed, before.failed);
    // Desligada: o aluno sai enquanto a entrevistadora pensa.
    s = await api('POST', '/api/interview/start', { roteiroId: 'mock-rapido-a1' });
    sid = s.json.sessionId;
    a = new FakeAgent({ url: MCP, token: globalThis.TOKEN });
    await a.connect();
    brief = await a.turn();
    call = a.turn(a.replyFor(brief));
    await waitState(ev, sid, 'student_turn');
    await api('POST', '/api/interview/send', { sessionId: sid, text: 'Hi again.' });
    assert.equal(await call, '<student>Hi again.</student>');
    await api('POST', '/api/interview/end', { sessionId: sid });
    const after = (await api('GET', '/api/health', undefined, null)).json.agentTurn;
    assert.equal(after.abandoned, mid.abandoned + 1, JSON.stringify(after));
    assert.equal(after.timeout, mid.timeout);
    assert.equal(after.all.count, mid.all.count + 1, 'só a abertura entra na média; o turno desligado, não');
    assert.match(await a.turn(a.replyFor('<student>Hi again.</student>')), /^INTERVIEW OVER/);
  });

  await test('health: agregados de tempo do agente (só números) depois de turnos reais', async () => {
    const h = (await api('GET', '/api/health', undefined, null)).json;
    assert.ok(h.agentTurn.all.count >= 1, JSON.stringify(h.agentTurn));
    assert.ok(h.agentTurn.first.count >= 1 && h.agentTurn.first.count <= h.agentTurn.all.count);
    assert.equal(typeof h.agentTurn.all.avgMs, 'number');
    assert.ok(h.agentTurn.all.maxMs >= h.agentTurn.all.avgMs);
    // Turnos sem resposta contam à parte: os dois testes acima (agente sumido, agente não entrou).
    for (const k of ['timeout', 'failed', 'abandoned']) assert.equal(typeof h.agentTurn[k], 'number', k);
    assert.ok(h.agentTurn.timeout + h.agentTurn.failed >= 2, JSON.stringify(h.agentTurn));
    for (const k of ['transcriptions', 'secondPass', 'audioS', 'processingMs']) assert.equal(typeof h.stt.total[k], 'number', k);
    assert.equal(typeof h.stt.total.queueWait.count, 'number');
    for (const k of ['syntheses', 'audioS', 'synthMs']) assert.equal(typeof h.tts[k], 'number', k);
    assert.equal(typeof h.tts.queueWait.count, 'number');
  });

  await test('o token do MCP não autentica a API', async () => {
    const r = await api('GET', '/api/interview/current', undefined, globalThis.TOKEN);
    assert.equal(r.status, 401);
    const sessions = readdirSync(path.join(dataDir, 'users', 'dev', 'sessions'));
    assert.ok(sessions.length >= 7);
  });

  // Vaga-alvo (S9): seção da vaga no início, tema virtual "Requisitos da vaga", pacotes com a história ligada, minutos por tema.
  await jobSessionTests({ test, base, dataDir, mcpToken: async () => globalThis.TOKEN });

  // Rascunho de conteúdo pelo Claude do aluno (S8a): prompt draft-content, copiar e colar, recusa durante a chamada.
  await contentDraftingTests({ test, FakeAgent, mcpUrl: MCP, mcpToken: async () => globalThis.TOKEN, call: (m, p, b, who = 'dev') => api(m, p, b, who) });

  ev.close();

  // ---------------------------------------------------------------------------
  // Etapa 2: voz e gravação (com o stream da Etapa 1 já fechado).
  const ctx = { base, api, openEvents, test, sleep, FakeAgent, startServer, stopServer, root, dataDir, T, models, newToken, results };
  await etapa2Tests(ctx);
  await voiceStatsTests(ctx);
  await voiceAssetsTests(ctx);
  await voiceCapabilitiesTests(ctx);
  await voicePhonemesTests(ctx);
  globalThis.METRICS = ctx.metrics;

  // ---------------------------------------------------------------------------
  // Login central da BMJ Tech (falso, local): cookie, sem acesso, origem, sair, reconferência e limites.
  await loginTests(ctx);

  // Editor de temas (só admin), com o armazenamento em disco.
  await themeEditorTests(ctx);

  // Vagas-alvo (S9): API, contrato do armazenamento em disco e rascunho do cruzamento com o CV (MCP e copiar e colar).
  await jobsTests(ctx);
  await cvStoriesTests(ctx); // Histórias do cartão a partir do CV (destino `cv`): MCP, copiar e colar, aplicar com substituição.

  // Seletor do elenco no lobby, no Chrome sem janela (pulado sem out/web ou sem o Chrome).
  await lobbyTests(ctx);

  // Tela de importação (S8b): fonte → texto → rascunho (agente falso) → revisão → salvar, no Chrome sem janela.
  await importReviewTests(ctx);

  // Tela de vagas e Lobby com vaga, tema virtual e minutos (S9), no Chrome sem janela.
  await jobsUiTests(ctx);

  // Histórias do cartão a partir do CV (destino `cv`) no Cartão de "Seu perfil", no Chrome sem janela.
  await cvStoriesUiTests(ctx);
} finally {
  await stopServer(main);
}

const failed = results.filter((r) => !r.ok);
const skipped = results.filter((r) => r.skipped).length;
if (globalThis.METRICS) console.log(`\nMedidas: ${JSON.stringify(globalThis.METRICS, null, 1)}`);
console.log(`\n${results.length - failed.length}/${results.length} testes passaram${skipped ? ` (${skipped} pulados)` : ''}. Dados em ${dataDir}`);
if (failed.length) {
  console.log('\nLog do servidor:\n' + main.log().split('\n').slice(-40).join('\n'));
  process.exit(1);
}
