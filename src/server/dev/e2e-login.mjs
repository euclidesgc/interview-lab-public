// Testes do login central (shared-login da BMJ Tech), chamados pelo e2e.mjs. Sem login de verdade: um
// login central falso em memória (fake-login.mjs) responde `/api/auth/get-session` e
// `/api/auth/sign-out`. Os dados ficam em disco e os usuários na lista em memória (SEED_ADMIN_EMAIL
// e, só nos testes, IL_TEST_USER_EMAILS).
//
// Sozinho (depois de `npm run web:build:server`):  node src/server/dev/e2e-login.mjs

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { bigWebm, client, recordedCall, recordingEnd, refuseServer, sha, sleep, startServer as startBuilt, stopServer, until } from './e2e-helpers.mjs';
import { FakeAgent } from './fake-agent.mjs';
import { createFakeLogin } from './fake-login.mjs';

/** Endereços públicos de teste (nunca são acessados: o servidor fala com o login pelo endereço interno). */
const PUBLIC_URL = 'https://interview-lab.bmjtech.test';
const LOGIN_URL = 'https://login.bmjtech.test';

const DONO = 'dono@example.test';
const ALUNA = 'aluna@example.test';
const VISITA = 'visita@example.test'; // tem conta no login central, mas não é usuária do Interview Lab

export async function loginTests(ctx) {
  const { test, root, dataDir, T } = ctx;
  const fake = createFakeLogin();
  const loginInternal = await fake.start();
  const hits = (route) => fake.state.hits[route] ?? 0;
  const sessionHits = () => hits('GET /api/auth/get-session');

  /** Ambiente de um servidor com o login central (falso), dados em disco e a lista de usuários de teste. */
  const env = (dir, extra = {}) => ({
    NODE_ENV: 'test',
    LOGIN_URL,
    LOGIN_INTERNAL_URL: loginInternal,
    IL_PUBLIC_URL: PUBLIC_URL,
    SEED_ADMIN_EMAIL: DONO,
    SEED_ADMIN_NAME: 'Dona do Site',
    IL_TEST_USER_EMAILS: ALUNA,
    IL_SECRET: randomBytes(32).toString('hex'),
    IL_DATA_DIR: dir,
    IL_WEB_DIR: path.join(dataDir, 'no-web'),
    IL_MCP_POLL_MS: String(T.poll),
    IL_MCP_JOIN_MS: String(T.join),
    IL_MCP_GONE_MS: String(T.gone),
    IL_TURN_TIMEOUT_MS: String(T.turn),
    IL_TRUST_PROXY: '0',
    ...extra,
  });
  const start = (dir, extra) => startBuilt(root, env(dir, extra));

  const mainDir = path.join(dataDir, 'login');
  // Limite baixo de tentativas inválidas: os 401 sem cookie não podem contar (teste abaixo).
  const srv = await start(mainDir, { IL_AUTH_RECHECK_MS: '300', IL_RATE_AUTH_FAILS: '5', IL_RATE_AUTH_WINDOW_MS: '600000' });
  const c = client(srv.base);
  const MCP = `${srv.base}/mcp`;
  const dono = fake.addSession({ email: DONO, name: 'Nome no login central' });
  const aluna = fake.addSession({ email: ALUNA, name: 'Aluna' });
  const visita = fake.addSession({ email: VISITA, name: 'Visita' });

  try {
    await test('login central: /api/config; sem cookie, com cookie de outro sistema ou de sessão encerrada é 401, sem contar no limite por IP', async () => {
      const cfg = await c.call('GET', '/api/config');
      assert.deepEqual(cfg.json, { login: 'central', devAuth: false });

      const before = sessionHits();
      // Bem mais pedidos do que o limite de tentativas inválidas (5).
      for (let i = 0; i < 8; i++) {
        const r = await c.call('GET', i % 2 ? '/api/me' : '/api/profile');
        assert.equal(r.status, 401, `sem cookie ${i}`);
        assert.equal(r.json.error, 'Faça login para continuar.');
      }
      // As configurações do aluno (gravar em vídeo) também pedem login, para ler e para gravar.
      for (const [m, body] of [['GET', undefined], ['PUT', { recordVideo: true }]]) {
        const r = await c.call(m, '/api/settings', undefined, body);
        assert.equal(r.status, 401, `${m} /api/settings sem cookie`);
        assert.equal(r.json.error, 'Faça login para continuar.');
      }
      assert.equal(sessionHits(), before, 'sem cookie o login central nem é consultado');
      for (let i = 0; i < 8; i++) {
        const r = await c.call('GET', '/api/me', { cookie: `outro-sistema=${randomBytes(6).toString('hex')}` });
        assert.equal(r.status, 401, `cookie de outro sistema ${i}`);
      }
      const gone = fake.addSession({ email: DONO });
      fake.endSession(gone.cookie);
      assert.equal((await c.call('GET', '/api/me', gone)).status, 401, 'sessão encerrada');
      assert.equal(sessionHits(), before + 9);
      // O login de desenvolvimento não existe aqui, e o Bearer é ignorado (não conta nem bloqueia).
      for (let i = 0; i < 8; i++) assert.equal((await c.call('GET', '/api/me', i % 2 ? 'dev' : `x${i}`)).status, 401);
      // Nada disso contou: um token inválido no /mcp ainda leva 401, e não 429.
      const bad = await fetch(MCP, { method: 'POST', headers: { Authorization: `Bearer il_${'x'.repeat(43)}`, 'Content-Type': 'application/json' }, body: '{}' });
      assert.equal(bad.status, 401);
    });

    let donoId;
    let alunaId;
    await test('login central: cookie de usuário cadastrado entra (o servidor repassa o cookie, com cache curto); o usuário é o da lista deste sistema', async () => {
      const before = sessionHits();
      const me = await c.call('GET', '/api/me', dono);
      assert.equal(me.status, 200, JSON.stringify(me.json));
      assert.match(me.json.userId, /^u-[0-9a-f]{24}$/);
      // O e-mail e o nome são os da lista deste sistema, não os da conta do login central.
      assert.deepEqual(me.json, { userId: me.json.userId, email: DONO, name: 'Dona do Site', admin: true });
      donoId = me.json.userId;
      assert.equal(sessionHits(), before + 1);
      assert.equal(fake.state.lastGetSession.cookie, dono.cookie, 'o cabeçalho Cookie foi repassado como veio');
      assert.equal(fake.state.lastGetSession.query.disableRefresh, 'true', 'a consulta não renova a sessão');
      assert.equal((await c.call('GET', '/api/me', dono)).status, 200);
      assert.equal((await c.call('GET', '/api/profile', dono)).status, 200);
      assert.equal(sessionHits(), before + 1, 'os pedidos seguintes vieram do cache');
      // Maiúsculas no e-mail da conta: é o mesmo usuário.
      const upper = fake.addSession({ email: 'DONO@Example.TEST' });
      assert.equal((await c.call('GET', '/api/me', upper)).json.userId, donoId);
      // Outro cookie junto (de outro sistema do domínio) não atrapalha.
      const me2 = await c.call('GET', '/api/me', { cookie: `outro=1; ${aluna.cookie}` });
      assert.equal(me2.status, 200);
      assert.equal(me2.json.email, ALUNA);
      alunaId = me2.json.userId;
      assert.notEqual(alunaId, donoId);
    });

    await test('login central: conta sem cadastro no Interview Lab leva 403 `sem_acesso` em toda rota e não gera token', async () => {
      for (const [m, p, body] of [
        ['GET', '/api/me'],
        ['GET', '/api/profile'],
        ['POST', '/api/connector/token'],
        ['GET', '/api/events'],
        ['GET', '/api/sessions'],
        ['PUT', '/api/profile', { nome: 'Visita' }],
        ['GET', '/api/settings'],
        ['PUT', '/api/settings', { recordVideo: true }],
      ]) {
        const r = await c.call(m, p, visita, body);
        assert.equal(r.status, 403, `${m} ${p}`);
        assert.equal(r.json.code, 'sem_acesso');
        assert.match(r.json.error, /não tem acesso ao Interview Lab/);
        assert.ok(r.json.error.includes(VISITA), 'a mensagem diz qual conta entrou');
      }
      // Nada foi criado em disco para essa conta (o id seria o da lista em memória).
      const visitaId = `u-${sha(VISITA).slice(0, 24)}`;
      assert.ok(!existsSync(path.join(mainDir, 'users', visitaId)), 'sem pasta de dados para quem não tem acesso');
    });

    await test('/api/auth/login: redireciona ao login central com a volta para este site e recusa `redirectTo` externo', async () => {
      const go = async (redirectTo) => {
        const r = await c.call('GET', `/api/auth/login${redirectTo === undefined ? '' : `?redirectTo=${encodeURIComponent(redirectTo)}`}`);
        assert.equal(r.status, 302, String(redirectTo));
        const to = new URL(r.headers.get('location'));
        assert.equal(to.origin, LOGIN_URL, 'vai para o endereço público do login, não o interno');
        assert.equal(to.pathname, '/');
        return to.searchParams.get('redirect');
      };
      assert.equal(await go('/?screen=sessions#topo'), `${PUBLIC_URL}/?screen=sessions#topo`);
      assert.equal(await go('/lobby'), `${PUBLIC_URL}/lobby`);
      for (const bad of [undefined, '', 'https://evil.example/x', '//evil.example/x', '/\\evil.example', '\\\\evil.example', 'lobby', 'javascript:alert(1)', `/${'a'.repeat(3000)}`]) {
        assert.equal(await go(bad), `${PUBLIC_URL}/`, `redirectTo ${String(bad).slice(0, 30)}`);
      }
      assert.equal(hits('GET /'), 0, 'o servidor só redireciona; quem abre a tela de login é o navegador');
    });

    await test('origem: com o cookie, pedido que altera dados vindo de outro site é 403; do próprio site ou sem Origin passa; GET não confere', async () => {
      const put = (origin) => c.call('PUT', '/api/profile', dono, { nome: 'Dona', cargo: 'Backend' }, origin ? { Origin: origin } : {});
      for (const origin of ['https://outro.bmjtech.test', 'https://evil.example', 'null', PUBLIC_URL.replace('https:', 'http:'), `${PUBLIC_URL}:8443`]) {
        const r = await put(origin);
        assert.equal(r.status, 403, origin);
        assert.equal(r.json.code, 'origem_invalida');
      }
      assert.deepEqual((await c.call('GET', '/api/profile', dono)).json, { exists: false, profile: null }, 'nada foi gravado');
      assert.equal((await put(PUBLIC_URL)).status, 200);
      assert.equal((await put(undefined)).status, 200, 'sem Origin (não é um navegador)');
      assert.equal((await c.call('POST', '/api/connector/token', dono, undefined, { Origin: 'https://outro.bmjtech.test' })).status, 403);
      assert.equal((await c.call('GET', '/api/profile', dono, undefined, { Origin: 'https://outro.bmjtech.test' })).status, 200);
      // A opção de gravar em vídeo segue a mesma regra: outro site não a liga pelo aluno.
      const settings = async () => (await c.call('GET', '/api/settings', dono)).json;
      const putSettings = (recordVideo, origin) => c.call('PUT', '/api/settings', dono, { recordVideo }, origin ? { Origin: origin } : {});
      assert.deepEqual(await settings(), { recordVideo: false, englishLevel: 'A1' }, 'vem desligada');
      for (const origin of ['https://outro.bmjtech.test', 'https://evil.example', 'null']) {
        const r = await putSettings(true, origin);
        assert.equal(r.status, 403, `PUT /api/settings de ${origin}`);
        assert.equal(r.json.code, 'origem_invalida');
      }
      assert.deepEqual(await settings(), { recordVideo: false, englishLevel: 'A1' }, 'nada foi gravado');
      assert.ok(!existsSync(path.join(mainDir, 'users', donoId, 'settings.json')), 'nenhum settings.json foi criado');
      const own = await putSettings(true, PUBLIC_URL);
      assert.equal(own.status, 200);
      assert.deepEqual(own.json, { recordVideo: true, englishLevel: 'A1' });
      assert.deepEqual(await settings(), { recordVideo: true, englishLevel: 'A1' }, 'do próprio site vale');
      assert.equal((await c.call('GET', '/api/settings', dono, undefined, { Origin: 'https://outro.bmjtech.test' })).status, 200, 'ler não confere a origem');
      // Sem Origin (não é um navegador) também vale; a opção volta a ficar desligada, como veio.
      assert.equal((await putSettings(false, undefined)).status, 200);
      assert.deepEqual(await settings(), { recordVideo: false, englishLevel: 'A1' });
      // Sair também confere a origem (senão outro site do domínio derrubaria a sessão do aluno).
      const outs = fake.state.signOuts.length;
      assert.equal((await c.call('POST', '/api/auth/sign-out', dono, undefined, { Origin: 'https://outro.bmjtech.test' })).status, 403);
      assert.equal(fake.state.signOuts.length, outs);
      assert.equal((await c.call('GET', '/api/me', dono)).status, 200);
    });

    await test('dois usuários: perfil, opção de gravar em vídeo, entrevista, eventos, sessões e mídia não se misturam', async () => {
      assert.equal((await c.call('PUT', '/api/profile', aluna, { nome: 'Aluna', cargo: 'Frontend' })).status, 200);
      assert.equal((await c.call('GET', '/api/profile', dono)).json.profile.nome, 'Dona');
      assert.equal((await c.call('GET', '/api/profile', aluna)).json.profile.nome, 'Aluna');
      assert.ok(existsSync(path.join(mainDir, 'users', donoId, 'profile.json')), 'perfil na pasta do usuário deste sistema');
      assert.ok(existsSync(path.join(mainDir, 'users', alunaId, 'profile.json')));

      const tokD = (await c.call('POST', '/api/connector/token', dono)).json.token;
      const tokA = (await c.call('POST', '/api/connector/token', aluna)).json.token;
      const evA = c.events(aluna);
      await evA.ready;
      // A dona faz uma chamada com gravação; a aluna não vê nada dela.
      const startD = await c.call('POST', '/api/interview/start', dono, { roteiroId: 'mock-rapido-a1' });
      assert.equal(startD.status, 200);
      const sidD = startD.json.sessionId;
      const agentA = new FakeAgent({ url: MCP, token: tokA });
      await agentA.connect();
      assert.match(await agentA.turn(), /^The student has not started the call yet/, 'o agente da aluna não recebe a entrevista da dona');
      assert.equal((await c.call('GET', '/api/interview/current', aluna)).json, null);
      assert.equal((await c.call('POST', '/api/interview/send', aluna, { sessionId: sidD, text: 'oi' })).status, 404);
      assert.equal((await c.call('POST', '/api/interview/end', aluna, { sessionId: sidD })).status, 404);
      assert.equal((await c.call('GET', '/api/connector', aluna)).json.awaitingAgent, false);
      assert.equal((await c.call('GET', '/api/connector', dono)).json.awaitingAgent, true);
      assert.equal((await c.call('POST', '/api/recording/begin', aluna, { sessionId: sidD, record: true, mimeType: 'video/webm' })).json.ok, false);
      assert.equal((await c.call('POST', '/api/interview/end', dono, { sessionId: sidD })).status, 200);

      // A dona liga a opção de gravar em vídeo; a aluna não mexe na dela, que segue desligada (o padrão).
      const settingsOf = async (who) => (await c.call('GET', '/api/settings', who)).json;
      assert.deepEqual(await settingsOf(dono), { recordVideo: false, englishLevel: 'A1' });
      assert.deepEqual(await settingsOf(aluna), { recordVideo: false, englishLevel: 'A1' });
      assert.deepEqual((await c.call('PUT', '/api/settings', dono, { recordVideo: true })).json, { recordVideo: true, englishLevel: 'A1' });
      assert.deepEqual(await settingsOf(dono), { recordVideo: true, englishLevel: 'A1' });
      assert.deepEqual(await settingsOf(aluna), { recordVideo: false, englishLevel: 'A1' }, 'a opção da dona não vale para a aluna');
      assert.deepEqual(JSON.parse(readFileSync(path.join(mainDir, 'users', donoId, 'settings.json'), 'utf8')), { recordVideo: true, englishLevel: 'A1' });
      assert.ok(!existsSync(path.join(mainDir, 'users', alunaId, 'settings.json')), 'a aluna não tem settings.json');

      const webm = bigWebm(root, 100_000);
      const call = await recordedCall({ c, token: dono, FakeAgent, pieces: webm.pieces, mcpToken: tokD });
      assert.equal(call.record, true);
      assert.equal(call.info.state, 'ready');
      assert.equal(call.info.video, true);
      assert.equal((await c.call('GET', '/api/recording/info', aluna)).json, null, 'a aluna não vê a gravação da dona');
      // Mídia: com o cookie da dona (200), com o da aluna (404), pela URL assinada (206) e adulterada (403).
      assert.equal((await c.call('GET', `/api/recordings/${call.sid}/vtt`, dono)).status, 200);
      assert.equal((await c.call('GET', `/api/recordings/${call.sid}/vtt`, aluna)).status, 404);
      assert.equal((await c.call('GET', `/api/recordings/${call.sid}/video`, aluna)).status, 404);
      assert.equal((await c.call('GET', `/api/recordings/${call.sid}/vtt`)).status, 401);
      assert.equal((await c.media(call.info.videoUrl, { range: 'bytes=0-9' })).status, 206);
      const u = new URL(call.info.videoUrl, srv.base);
      u.searchParams.set('u', alunaId);
      assert.equal((await fetch(u)).status, 403, 'a assinatura da dona com o usuário trocado');
      // Listas e relatórios privados.
      assert.ok((await c.call('GET', '/api/sessions', dono)).json.some((x) => x.sessionId === call.sid));
      assert.equal((await c.call('GET', '/api/sessions', aluna)).json.length, 0);
      assert.equal((await c.call('GET', `/api/sessions/${call.sid}`, aluna)).status, 404);
      assert.equal((await c.call('GET', `/api/sessions/${call.sid}`, dono)).status, 200);
      assert.ok(existsSync(path.join(mainDir, 'users', donoId, 'sessions')));
      const alunaSessions = path.join(mainDir, 'users', alunaId, 'sessions');
      assert.ok(!existsSync(alunaSessions) || readdirSync(alunaSessions).length === 0, 'nada de sessão na pasta da aluna');
      await sleep(200);
      evA.close();
      assert.equal(evA.list.filter((e) => e.type === 'interview' || e.type === 'recording').length, 0, 'a aluna não recebeu eventos da dona');
      assert.ok(evA.list.some((e) => e.type === 'connector'), 'a aluna recebeu o próprio status');

      // Agora a chamada da aluna, com a opção dela ainda no padrão: pede vídeo e manda pedaços, mas o
      // servidor responde `record: false`, recusa os pedaços (403) e guarda só a transcrição.
      const callA = await recordedCall({ c, token: aluna, FakeAgent, pieces: webm.pieces, mcpToken: tokA, video: false });
      assert.equal(callA.record, false);
      assert.equal(callA.info.state, 'off');
      assert.equal(callA.info.video, false);
      assert.equal(callA.info.videoUrl, null);
      assert.equal((await c.call('GET', `/api/recordings/${callA.sid}/video`, aluna)).status, 404);
      const listA = (await c.call('GET', '/api/sessions', aluna)).json;
      assert.deepEqual(listA.map((x) => [x.sessionId, x.hasVideo]), [[callA.sid, false]]);
      const foldersA = readdirSync(alunaSessions);
      assert.equal(foldersA.length, 1);
      assert.deepEqual(readdirSync(path.join(alunaSessions, foldersA[0])).sort(), ['gravacao.json', 'legendas.vtt', 'session.json', 'transcricao.md'], 'nenhum gravacao.webm na pasta da aluna');
      // A chamada da dona continua com o vídeo; cada uma só vê e só muda a própria opção.
      const itemD = (await c.call('GET', '/api/sessions', dono)).json.find((x) => x.sessionId === call.sid);
      assert.equal(itemD.hasVideo, true);
      assert.deepEqual((await c.call('PUT', '/api/settings', aluna, { recordVideo: false })).json, { recordVideo: false, englishLevel: 'A1' });
      assert.deepEqual(await settingsOf(dono), { recordVideo: true, englishLevel: 'A1' }, 'a aluna gravou a opção dela, não a da dona');
      assert.deepEqual((await c.call('PUT', '/api/settings', aluna, { recordVideo: true })).json, { recordVideo: true, englishLevel: 'A1' });
      assert.deepEqual((await c.call('PUT', '/api/settings', dono, { recordVideo: false })).json, { recordVideo: false, englishLevel: 'A1' });
      assert.deepEqual(await settingsOf(aluna), { recordVideo: true, englishLevel: 'A1' }, 'a dona desligou a dela, não a da aluna');
      assert.deepEqual(await settingsOf(dono), { recordVideo: false, englishLevel: 'A1' });
    });

    await test('/mcp: ignora o cookie (só o token do conector vale) e o token do conector não abre a API', async () => {
      const init = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
      const withCookie = await fetch(MCP, { method: 'POST', headers: { Cookie: dono.cookie, 'Content-Type': 'application/json' }, body: init });
      assert.equal(withCookie.status, 401, 'cookie de sessão válido, sem token');
      const tok = (await c.call('POST', '/api/connector/token', dono)).json.token;
      const agent = new FakeAgent({ url: MCP, token: tok });
      await agent.connect();
      assert.equal((await agent.rpc('ping')).status, 200, 'com o token, sem cookie');
      assert.equal((await c.call('GET', '/api/me', tok)).status, 401);
    });

    await test('login central fora do ar: 503 (erro 500, sem resposta em 5 s, conexão recusada), nunca 401; quem está no cache segue', async () => {
      assert.equal((await c.call('GET', '/api/me', dono)).status, 200);
      const check = async (what) => {
        // Um cookie que o servidor ainda não viu (o do cache responderia sem consultar).
        const r = await c.call('GET', '/api/me', fake.addSession({ email: DONO }));
        assert.equal(r.status, 503, what);
        assert.equal(r.json.code, 'login_indisponivel');
        assert.match(r.json.error, /Não foi possível confirmar o login agora/);
      };
      try {
        fake.state.fail = 500;
        await check('erro 500');
        assert.equal((await c.call('GET', '/api/me', dono)).status, 200, 'sessão no cache');
        const out = await c.call('POST', '/api/auth/sign-out', fake.addSession({ email: DONO }), undefined, { Origin: PUBLIC_URL });
        assert.equal(out.status, 503, 'sair com o login central fora do ar');
        fake.state.fail = 0;
        fake.state.hang = true;
        const t0 = Date.now();
        await check('sem resposta');
        assert.ok(Date.now() - t0 >= 4500 && Date.now() - t0 < 9000, `o tempo limite é de 5 s (levou ${Date.now() - t0} ms)`);
        fake.state.hang = false;
        const port = fake.port;
        await fake.stop();
        await check('conexão recusada');
        await fake.start(port);
      } finally {
        fake.state.fail = 0;
        fake.state.hang = false;
      }
      assert.equal((await c.call('GET', '/api/me', fake.addSession({ email: ALUNA }))).status, 200, 'voltou');
    });

    await test('stream de eventos: a reconferência derruba quando a sessão é encerrada no login central (`sessao_encerrada`) ou a conta deixa de ter acesso (`sem_acesso`); login central fora do ar não derruba', async () => {
      const s1 = fake.addSession({ email: ALUNA });
      const ev = c.events(s1);
      await ev.ready;
      const before = sessionHits();
      await sleep(1000);
      assert.ok(sessionHits() >= before + 2, 'a reconferência pergunta ao login central a cada vez, sem o cache');
      assert.equal(ev.list.some((e) => e.type === 'auth'), false, 'com a sessão viva o stream segue aberto');
      fake.state.fail = 500;
      await sleep(800);
      fake.state.fail = 0;
      assert.equal(ev.isClosed(), false, 'login central fora do ar: deixa passar');
      assert.equal(ev.list.some((e) => e.type === 'auth'), false);
      // Sair em outro sistema do domínio encerra a sessão no login central.
      fake.endSession(s1.cookie);
      const out = await until(() => ev.list.find((e) => e.type === 'auth'), 5000, 'o aviso de sessão encerrada');
      assert.equal(out.code, 'sessao_encerrada');
      assert.match(out.message, /Sua sessão expirou/);
      await until(() => ev.isClosed(), 3000, 'o stream fechado pelo servidor');
      assert.equal((await c.call('GET', '/api/me', s1)).status, 401, 'o cache dessa sessão foi esquecido');

      // A conta da sessão passa a ser outra (e-mail trocado no login central), sem cadastro aqui.
      const s2 = fake.addSession({ email: ALUNA });
      const ev2 = c.events(s2);
      await ev2.ready;
      fake.state.sessions.get(s2.token).email = VISITA;
      const kicked = await until(() => ev2.list.find((e) => e.type === 'auth'), 5000, 'o aviso de sem acesso');
      assert.equal(kicked.code, 'sem_acesso');
      await until(() => ev2.isClosed(), 3000, 'o stream fechado pelo servidor (2)');
      assert.equal((await c.call('GET', '/api/me', s2)).status, 403);
    });

    await test('sair: o servidor encerra a sessão no login central (cookie + origem do site), repassa os Set-Cookie e a sessão deixa de valer', async () => {
      const s = fake.addSession({ email: ALUNA });
      assert.equal((await c.call('GET', '/api/me', s)).status, 200);
      const outs = fake.state.signOuts.length;
      const r = await c.call('POST', '/api/auth/sign-out', s, undefined, { Origin: PUBLIC_URL });
      assert.equal(r.status, 204);
      const sent = fake.state.signOuts.at(-1);
      assert.equal(fake.state.signOuts.length, outs + 1);
      assert.equal(sent.token, s.token);
      assert.equal(sent.origin, PUBLIC_URL, 'a origem informada ao login central é a do site');
      assert.equal(sent.body, '{}');
      const cookies = r.headers.getSetCookie();
      assert.equal(cookies.length, 2, 'os Set-Cookie do login central foram repassados');
      assert.ok(cookies.every((x) => /better-auth\.session_token=;/.test(x) && /Max-Age=0/.test(x)));
      assert.equal((await c.call('GET', '/api/me', s)).status, 401, 'a sessão não vale mais (nem pelo cache)');
      // Sem cookie não há o que encerrar: 204 sem falar com o login central.
      assert.equal((await c.call('POST', '/api/auth/sign-out')).status, 204);
      assert.equal(fake.state.signOuts.length, outs + 1);
    });
  } finally {
    await stopServer(srv);
  }

  // ---------------------------------------------------------------------------
  await test('conector com dois alunos: nome do site publicado; a recusa do token antigo de um aparece só para ele, nunca para o outro', async () => {
    const s = await start(path.join(dataDir, 'login-recusa'), { IL_RATE_AUTH_FAILS: '1000' });
    try {
      const cc = client(s.base);
      const mcp = `${s.base}/mcp`;
      const A = fake.addSession({ email: DONO });
      const B = fake.addSession({ email: ALUNA });
      const st = async (who) => (await cc.call('GET', '/api/connector', who)).json;
      const tok = async (who) => (await cc.call('POST', '/api/connector/token', who)).json;
      const s0 = await st(A);
      assert.equal(s0.serverName, 'interview-lab');
      assert.equal(s0.slashCommand, '/mcp__interview-lab__entrevista');
      const a1 = await tok(A);
      assert.equal(
        a1.command,
        'claude mcp remove interview-lab -s local 2>/dev/null; claude mcp remove interview-lab -s project 2>/dev/null; claude mcp remove interview-lab -s user 2>/dev/null; ' +
          `claude mcp add -s user --transport http interview-lab "${PUBLIC_URL}/mcp" --header "Authorization: Bearer ${a1.token}"`,
      );
      assert.equal(a1.mcpUrl, `${PUBLIC_URL}/mcp`);
      const a2 = await tok(A);
      const b1 = await tok(B);
      assert.notEqual(a1.token.slice(0, 19), b1.token.slice(0, 19), 'cada aluno tem a sua etiqueta');
      const bad = await fetch(mcp, { method: 'POST', headers: { Authorization: `Bearer ${a1.token}`, 'Content-Type': 'application/json' }, body: '{}' });
      assert.equal(bad.status, 401);
      const sa = await st(A);
      assert.equal(sa.phase, 'rejected');
      assert.ok(sa.rejectedAt);
      const sb = await st(B);
      assert.equal(sb.phase, 'pending', 'a recusa do token do dono não aparece para a aluna');
      assert.equal(sb.rejectedAt, null);
      // A aluna conecta; o dono segue com a recusa até conectar com o token atual.
      await new FakeAgent({ url: mcp, token: b1.token }).connect();
      assert.equal((await st(B)).phase, 'ready');
      assert.equal((await st(A)).phase, 'rejected');
      await new FakeAgent({ url: mcp, token: a2.token }).connect();
      assert.equal((await st(A)).phase, 'ready');
    } finally {
      await stopServer(s);
    }
  });

  // ---------------------------------------------------------------------------
  await test('usuário tirado da lista: o cookie leva 403, e o /mcp e o link assinado dele deixam de valer', async () => {
    const dir = path.join(dataDir, 'login-removido');
    const secret = randomBytes(32).toString('hex');
    const s = fake.addSession({ email: ALUNA });
    const d = fake.addSession({ email: DONO });
    let s1 = await start(dir, { IL_SECRET: secret });
    let call;
    try {
      const c1 = client(s1.base);
      // A aluna liga a opção de gravar em vídeo (vem desligada): o teste precisa do link assinado do vídeo.
      assert.deepEqual((await c1.call('PUT', '/api/settings', s, { recordVideo: true })).json, { recordVideo: true, englishLevel: 'A1' });
      call = await recordedCall({ c: c1, token: s, FakeAgent, pieces: bigWebm(root, 100_000).pieces });
      assert.equal((await c1.media(call.info.videoUrl, { range: 'bytes=0-9' })).status, 206);
    } finally {
      await stopServer(s1);
    }
    // Mesmos dados e a mesma chave, agora sem a aluna na lista de usuários.
    s1 = await start(dir, { IL_SECRET: secret, IL_TEST_USER_EMAILS: '' });
    try {
      const c1 = client(s1.base);
      const me = await c1.call('GET', '/api/me', s);
      assert.equal(me.status, 403);
      assert.equal(me.json.code, 'sem_acesso');
      assert.equal((await c1.media(call.info.videoUrl, { range: 'bytes=0-9' })).status, 403, 'o link assinado deixa de valer');
      await assert.rejects(new FakeAgent({ url: `${s1.base}/mcp`, token: call.mcpToken }).connect(), /HTTP 403/);
      assert.equal((await c1.call('GET', '/api/me', d)).status, 200, 'quem continua na lista segue entrando');
    } finally {
      await stopServer(s1);
    }
  });

  // ---------------------------------------------------------------------------
  await test('limites: Bearer inválido (login de desenvolvimento) e token inválido no /mcp contam por IP; o cookie não conta nem é bloqueado; tokens por usuário', async () => {
    const s = await start(path.join(dataDir, 'login-limites'), {
      IL_DEV_AUTH: '1',
      IL_RATE_AUTH_FAILS: '5',
      IL_RATE_AUTH_WINDOW_MS: '2500',
      IL_RATE_TOKENS: '3',
      IL_RATE_TOKENS_WINDOW_MS: '60000',
    });
    try {
      const cc = client(s.base);
      const cfg = (await cc.call('GET', '/api/config')).json;
      assert.deepEqual([cfg.login, cfg.devAuth], ['dev', true]);
      const V = fake.addSession({ email: DONO });
      const W = fake.addSession({ email: ALUNA });
      assert.equal((await cc.call('GET', '/api/me', V)).status, 200);
      assert.equal((await cc.call('GET', '/api/me', 'dev')).json.userId, 'dev');
      const tok = (await cc.call('POST', '/api/connector/token', V)).json.token;
      const agent = new FakeAgent({ url: `${cc.base}/mcp`, token: tok });
      await agent.connect();
      // O usuário `dev` não está na lista, mas o /mcp dele funciona (login de desenvolvimento).
      const devTok = (await cc.call('POST', '/api/connector/token', 'dev')).json.token;
      await new FakeAgent({ url: `${cc.base}/mcp`, token: devTok }).connect();

      for (let i = 0; i < 5; i++) assert.equal((await cc.call('GET', '/api/me', `invalido-${i}`)).status, 401, `inválido ${i}`);
      const blocked = await cc.call('GET', '/api/me', 'invalido-6');
      assert.equal(blocked.status, 429);
      assert.equal(blocked.json.code, 'muitas_tentativas');
      assert.ok(Number(blocked.headers.get('retry-after')) >= 1);
      // Quem entra de verdade segue: o `dev`, o cookie já visto e um cookie novo.
      assert.equal((await cc.call('GET', '/api/me', 'dev')).status, 200);
      assert.equal((await cc.call('GET', '/api/me', V)).status, 200);
      assert.equal((await cc.call('GET', '/api/me', W)).status, 200);
      assert.equal((await cc.call('GET', '/api/me')).status, 401, 'sem login continua 401, não 429');
      // /mcp: token inválido bloqueado; o token que já estava em uso segue.
      const bad = await fetch(`${cc.base}/mcp`, { method: 'POST', headers: { Authorization: `Bearer il_${'x'.repeat(43)}`, 'Content-Type': 'application/json' }, body: '{}' });
      assert.equal(bad.status, 429);
      assert.equal((await agent.rpc('ping')).status, 200);
      // A janela passa.
      await sleep(2700);
      assert.equal((await cc.call('GET', '/api/me', 'invalido-7')).status, 401);

      // Tokens: 3 por janela por usuário (um já foi).
      assert.equal((await cc.call('POST', '/api/connector/token', V)).status, 200);
      assert.equal((await cc.call('POST', '/api/connector/token', V)).status, 200);
      const over = await cc.call('POST', '/api/connector/token', V);
      assert.equal(over.status, 429);
      assert.match(over.json.error, /tokens demais/);
      assert.equal((await cc.call('POST', '/api/connector/token', W)).status, 200, 'o limite é por usuário');
    } finally {
      await stopServer(s);
    }
  });

  // ---------------------------------------------------------------------------
  await test('produção: recusa de subida sem LOGIN_URL, sem IL_PUBLIC_URL, sem IL_SECRET, com IL_TEST_USER_EMAILS ou sem o banco e o S3', async () => {
    // Banco e S3 só de fachada: a recusa acontece ao ler a configuração, antes de qualquer conexão.
    // (A subida de verdade em modo de produção está em e2e-postgres.mjs, que precisa dos serviços.)
    const storageEnv = {
      DATABASE_URL: 'postgres://127.0.0.1:9/interview_lab',
      S3_ENDPOINT: 'http://127.0.0.1:9',
      S3_ACCESS_KEY_ID: randomBytes(8).toString('hex'),
      S3_SECRET_ACCESS_KEY: randomBytes(16).toString('hex'),
      S3_BUCKET: 'interview-lab',
    };
    const prodEnv = { NODE_ENV: 'production', HOST: '127.0.0.1', LOGIN_URL, LOGIN_INTERNAL_URL: loginInternal, IL_PUBLIC_URL: PUBLIC_URL, IL_SECRET: randomBytes(32).toString('hex'), SEED_ADMIN_EMAIL: DONO, IL_DATA_DIR: path.join(dataDir, 'login-prod'), IL_TRUST_PROXY: '0', ...storageEnv };
    const without = (keys, extra = {}) => {
      const e = { ...prodEnv, ...extra };
      for (const k of [keys].flat()) delete e[k];
      return refuseServer(root, e);
    };
    let r = await without('LOGIN_URL');
    assert.equal(r.code, 1);
    assert.match(r.out, /LOGIN_URL/);
    r = await without('IL_PUBLIC_URL');
    assert.equal(r.code, 1);
    assert.match(r.out, /IL_PUBLIC_URL/);
    r = await without('IL_SECRET');
    assert.equal(r.code, 1);
    assert.match(r.out, /IL_SECRET/);
    r = await without([], { IL_TEST_USER_EMAILS: ALUNA });
    assert.equal(r.code, 1);
    assert.match(r.out, /IL_TEST_USER_EMAILS/);
    r = await without([], { LOGIN_URL: 'login.bmjtech.test' });
    assert.equal(r.code, 1);
    assert.match(r.out, /LOGIN_URL deve ser uma URL/);
    // Sem o banco e o S3 os dados ficariam só em disco: em produção isso não sobe.
    r = await without(Object.keys(storageEnv));
    assert.equal(r.code, 1);
    assert.match(r.out, /Em produção, defina DATABASE_URL e o S3/);
    r = await without('DATABASE_URL');
    assert.equal(r.code, 1);
    assert.match(r.out, /falta o banco: defina também DATABASE_URL/);
    r = await without('S3_BUCKET');
    assert.equal(r.code, 1);
    assert.match(r.out, /Configuração do S3 incompleta/);
  });

  // -------------------------------------------------------------------------
  // Administrador do sistema e limite de duração do vídeo, com o login central (falso). Servidor e
  // pasta de dados próprios, com o "minuto" de 1 s e folga de 400 ms (só valem com NODE_ENV=test).
  // O dono (SEED_ADMIN_EMAIL) é o admin; a aluna (IL_TEST_USER_EMAILS) é aluna comum. Os dois testes
  // seguem em sequência no mesmo servidor.
  {
    const dir = path.join(dataDir, 'login-sistema');
    const sysFile = path.join(dir, 'system-settings.json');
    const extra = { IL_TEST_REC_MINUTE_MS: '1000', IL_REC_LIMIT_GRACE_MS: '400', IL_REC_END_MS: '600000' };
    let s2 = await start(dir, extra);
    let c2 = client(s2.base);
    const getSys = (who) => c2.call('GET', '/api/system-settings', who);
    const putSys = (who, body, origin) => c2.call('PUT', '/api/system-settings', who, body, origin ? { Origin: origin } : {});
    const small = bigWebm(root, 0, 150_000).pieces;
    const sysOnDisk = () => JSON.parse(readFileSync(sysFile, 'utf8'));
    try {
      await test('administrador e configuração do sistema: `/api/me` traz `admin` (o dono sim, a aluna não); o padrão é 40 para os dois e 401 sem login; aluna leva 403 `somente_admin` (mesmo com corpo inválido) e nada muda; origem de outro site é 403; o admin salva, a aluna lê o novo valor, vale depois de reiniciar e inválido é 400; arquivo corrompido vale 40', async () => {
        const meDono = (await c2.call('GET', '/api/me', dono)).json;
        const meAluna = (await c2.call('GET', '/api/me', aluna)).json;
        assert.deepEqual(meDono, { userId: meDono.userId, email: DONO, name: 'Dona do Site', admin: true });
        assert.deepEqual(meAluna, { userId: meAluna.userId, email: ALUNA, name: meAluna.name, admin: false });
        assert.equal(typeof meAluna.name, 'string');

        for (const who of [dono, aluna]) assert.deepEqual((await getSys(who)).json, { recordingMaxMinutes: 40 });
        for (const m of ['GET', 'PUT']) {
          const r = await c2.call(m, '/api/system-settings', undefined, m === 'PUT' ? { recordingMaxMinutes: 5 } : undefined);
          assert.equal(r.status, 401, `${m} sem login`);
          assert.equal(r.json.error, 'Faça login para continuar.');
        }
        // Conta do login central sem cadastro aqui: 403 `sem_acesso`, como nas outras rotas.
        assert.equal((await getSys(visita)).json.code, 'sem_acesso');
        assert.equal((await putSys(visita, { recordingMaxMinutes: 5 })).json.code, 'sem_acesso');

        // Aluna comum: 403 `somente_admin`, decidido antes de ler o corpo (corpo inválido também leva 403).
        for (const body of [{ recordingMaxMinutes: 5 }, { recordingMaxMinutes: 0 }, {}, undefined]) {
          const r = await putSys(aluna, body);
          assert.equal(r.status, 403, JSON.stringify(body));
          assert.equal(r.json.code, 'somente_admin');
          assert.equal(r.json.error, 'Só o administrador do sistema pode mudar esta configuração.');
        }
        for (const who of [dono, aluna]) assert.deepEqual((await getSys(who)).json, { recordingMaxMinutes: 40 }, 'o valor não mudou');
        assert.ok(!existsSync(sysFile), 'nenhum system-settings.json foi criado');

        // Outro site com o cookie do admin: 403 `origem_invalida`, e nada é gravado. Ler não confere a origem.
        for (const origin of ['https://outro.bmjtech.test', 'https://evil.example', 'null']) {
          const r = await putSys(dono, { recordingMaxMinutes: 5 }, origin);
          assert.equal(r.status, 403, origin);
          assert.equal(r.json.code, 'origem_invalida');
        }
        assert.equal((await c2.call('GET', '/api/system-settings', dono, undefined, { Origin: 'https://outro.bmjtech.test' })).status, 200);
        assert.deepEqual((await getSys(dono)).json, { recordingMaxMinutes: 40 });
        assert.ok(!existsSync(sysFile));

        // Valores inválidos pelo admin: 400 e nada muda.
        for (const body of [{ recordingMaxMinutes: 0 }, { recordingMaxMinutes: 181 }, { recordingMaxMinutes: 1.5 }, { recordingMaxMinutes: 'abc' }, { recordingMaxMinutes: '30' }, {}, { recordingMaxMinutes: null }]) {
          assert.equal((await putSys(dono, body, PUBLIC_URL)).status, 400, JSON.stringify(body));
        }
        assert.deepEqual((await getSys(aluna)).json, { recordingMaxMinutes: 40 });
        assert.ok(!existsSync(sysFile));

        // O admin salva (do próprio site e sem Origin); a aluna passa a ler o valor novo.
        const ok = await putSys(dono, { recordingMaxMinutes: 3 }, PUBLIC_URL);
        assert.equal(ok.status, 200);
        assert.deepEqual(ok.json, { recordingMaxMinutes: 3 });
        assert.deepEqual((await getSys(aluna)).json, { recordingMaxMinutes: 3 });
        assert.equal(sysOnDisk().recordingMaxMinutes, 3);
        assert.equal(sysOnDisk().updatedBy, meDono.userId, 'guarda quem mudou');
        assert.deepEqual((await putSys(dono, { recordingMaxMinutes: 4 })).json, { recordingMaxMinutes: 4 });
        assert.deepEqual((await getSys(aluna)).json, { recordingMaxMinutes: 4 });
        // A aluna segue sem poder mudar, agora com um valor guardado.
        assert.equal((await putSys(aluna, { recordingMaxMinutes: 9 })).status, 403);
        assert.deepEqual((await getSys(dono)).json, { recordingMaxMinutes: 4 });

        // Reiniciar o servidor não perde o valor.
        await stopServer(s2);
        s2 = await start(dir, extra);
        c2 = client(s2.base);
        assert.deepEqual((await getSys(aluna)).json, { recordingMaxMinutes: 4 });
        assert.equal((await c2.call('GET', '/api/me', dono)).json.admin, true, 'o papel de admin também vem depois de reiniciar');
        assert.equal((await c2.call('GET', '/api/me', aluna)).json.admin, false);

        // Arquivo corrompido: vale 40, para qualquer um.
        writeFileSync(sysFile, '{recordingMaxMinutes');
        for (const who of [dono, aluna]) assert.deepEqual((await getSys(who)).json, { recordingMaxMinutes: 40 });
        assert.deepEqual((await putSys(dono, { recordingMaxMinutes: 2 })).json, { recordingMaxMinutes: 2 });
        assert.deepEqual((await getSys(aluna)).json, { recordingMaxMinutes: 2 });
      });

      await test('perfis de nível com o login central: os dois leem os 6; a aluna leva 403 `somente_admin` no PUT e no DELETE (mesmo com corpo inválido) e nada muda; o ajuste do admin vale para a aluna; origem de outro site é 403', async () => {
        const lpFile = path.join(dir, 'level-profiles.json');
        const list = async (who) => (await c2.call('GET', '/api/level-profiles', who)).json;
        const l0 = await list(aluna);
        assert.deepEqual(l0.map((e) => [e.profile.level, e.isDefault]), ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'].map((l) => [l, true]));
        assert.deepEqual(await list(dono), l0);
        const edited = { ...l0[1].profile, client: { ...l0[1].profile.client, ttsSpeed: 0.95 } };
        for (const [m, body] of [['PUT', edited], ['PUT', {}], ['PUT', undefined], ['DELETE', undefined]]) {
          const r = await c2.call(m, '/api/level-profiles/A2', aluna, body);
          assert.equal(r.status, 403, `${m} ${JSON.stringify(body)}`);
          assert.equal(r.json.code, 'somente_admin');
        }
        assert.ok(!existsSync(lpFile), 'nada foi gravado');
        const evil = await c2.call('PUT', '/api/level-profiles/A2', dono, edited, { Origin: 'https://evil.example' });
        assert.equal(evil.status, 403);
        assert.equal(evil.json.code, 'origem_invalida');
        assert.ok(!existsSync(lpFile));
        const ok = await c2.call('PUT', '/api/level-profiles/A2', dono, edited, { Origin: PUBLIC_URL });
        assert.equal(ok.status, 200);
        assert.deepEqual(ok.json, { profile: edited, isDefault: false });
        assert.deepEqual((await list(aluna))[1], { profile: edited, isDefault: false });
        assert.equal((await c2.call('DELETE', '/api/level-profiles/A2', aluna)).status, 403);
        assert.deepEqual((await c2.call('DELETE', '/api/level-profiles/A2', dono)).json, l0[1]);
        assert.deepEqual(await list(aluna), l0);
      });

      await test('limite do vídeo, aviso da interface com dois alunos: o limite do admin chega no `begin` da aluna (e não no do dono, com a opção desligada); outro aluno não fecha o vídeo dela (404 no aviso e no pedaço); o aviso dela fecha (409 `limite_video`) e a chamada termina `ready` com `videoLimitMinutes`', async () => {
        assert.deepEqual((await getSys(aluna)).json, { recordingMaxMinutes: 2 });
        assert.deepEqual((await c2.call('PUT', '/api/settings', aluna, { recordVideo: true })).json, { recordVideo: true, englishLevel: 'A1' });
        const begin = (who) => c2.call('POST', '/api/recording/begin', who, { sessionId: null, record: true, mimeType: 'video/webm;codecs=vp9,opus' });
        // O dono nunca ligou a opção: só transcrição, sem limite no resultado.
        const d = await begin(dono);
        assert.equal(d.json.ok, true);
        assert.equal(d.json.record, false);
        assert.ok(!('maxVideoMs' in d.json) && !('maxVideoMinutes' in d.json));
        assert.equal((await c2.call('POST', '/api/recording/stop', dono, { recId: d.json.recId, measuredMs: 1000, chunks: 0 })).status, 200);

        const b = (await begin(aluna)).json;
        assert.equal(b.record, true);
        assert.equal(b.maxVideoMs, 2000);
        assert.equal(b.maxVideoMinutes, 2);
        const recId = b.recId;
        assert.equal((await c2.chunk(recId, 0, small[0], aluna)).status, 200);
        // O dono não mexe na gravação dela.
        assert.equal((await c2.call('POST', '/api/recording/video-limit', dono, { recId, videoMs: 1000 })).status, 404);
        assert.equal((await c2.chunk(recId, 1, small[1], dono)).status, 404);
        assert.equal((await c2.chunk(recId, 1, small[1], aluna)).status, 200, 'o vídeo dela segue aberto');
        assert.equal((await c2.call('GET', '/api/recording/info', aluna)).json.videoLimitMinutes, null);

        // Ela avisa que parou no limite: o vídeo fecha.
        assert.deepEqual((await c2.call('POST', '/api/recording/video-limit', aluna, { recId, videoMs: 1400 })).json, { ok: true });
        const refused = await c2.chunk(recId, 2, small[2], aluna);
        assert.equal(refused.status, 409);
        assert.equal((await refused.json()).code, 'limite_video');
        assert.equal((await c2.call('GET', '/api/recording/info', aluna)).json.videoLimitMinutes, 2);
        assert.equal((await c2.call('POST', '/api/recording/stop', aluna, { recId, measuredMs: 9999, chunks: 3 })).status, 200);
        const info = await recordingEnd(c2, aluna, recId, 5000);
        assert.equal(info.state, 'ready', info.error);
        assert.equal(info.error, null);
        assert.equal(info.videoLimitMinutes, 2);
        assert.equal((await c2.media(info.videoUrl, { range: 'bytes=0-9' })).status, 206);
        const rep = (await c2.call('GET', `/api/sessions/${recId}`, aluna)).json;
        assert.equal(rep.recording.videoLimitMinutes, 2);
        assert.equal((await c2.call('GET', `/api/sessions/${recId}`, dono)).status, 404, 'a gravação não aparece para o dono');
      });
    } finally {
      await stopServer(s2);
    }
  }

  await fake.stop();
}

// Sozinho: sobe o que precisa e roda só estes testes.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  const dataDir = process.argv[2] ? path.resolve(process.argv[2]) : mkdtempSync(path.join(os.tmpdir(), 'il-e2e-login-'));
  const results = [];
  const test = async (name, fn) => {
    const t0 = Date.now();
    try {
      await fn();
      results.push({ name, ok: true });
      console.log(`ok   ${name} (${Date.now() - t0} ms)`);
    } catch (e) {
      results.push({ name, ok: false });
      console.log(`FAIL ${name}\n     ${String(e.stack ?? e).split('\n').slice(0, 8).join('\n     ')}`);
    }
  };
  await loginTests({ test, root, dataDir, T: { poll: 1500, join: 4000, gone: 2500, turn: 8000 }, results });
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} testes passaram. Dados em ${dataDir}`);
  process.exit(failed ? 1 : 0);
}
