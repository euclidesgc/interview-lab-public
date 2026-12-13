// Login central falso (em memória), para os testes e para conferir a interface no navegador sem o
// shared-login de verdade. Imita o que o Interview Lab usa do Better Auth:
//
//   GET  /api/auth/get-session   200 com `{ session, user }` conforme o cookie, ou 200 com `null`
//   POST /api/auth/sign-out      encerra a sessão do cookie e devolve os Set-Cookie que o apagam
//   GET  /                       (só para o navegador) página com um botão por conta; entrar grava o
//                                cookie e volta para `?redirect=`
//   GET  /sair                   (só para o navegador) encerra a sessão como se fosse em outro sistema
//
// Nos testes: `const fake = createFakeLogin(); const url = await fake.start();` e
// `fake.addSession({ email, name })` devolve o cabeçalho `Cookie` de uma sessão nova. `fake.state`
// tem os contadores (`hits`), o último pedido de sessão e as saídas, e os modos de falha (`fail`,
// `hang`). Nenhum segredo fixo: os tokens das sessões são sorteados a cada execução.
//
// Na linha de comando (para o navegador): `node src/server/dev/login-demo.mjs` sobe este login falso
// e o servidor do Interview Lab apontando para ele. Só o login falso:
//   FAKE_LOGIN_PORT=8799 FAKE_LOGIN_EMAILS=dono@example.test,visita@example.test node src/server/dev/fake-login.mjs
// No navegador use sempre `localhost` (o cookie do login falso é do nome da máquina, sem a porta).

import { randomBytes, randomUUID } from 'node:crypto';
import http from 'node:http';
import { pathToFileURL } from 'node:url';

/** Nome do cookie do Better Auth em https (em http ele sai sem o prefixo). */
export const COOKIE_NAME = '__Secure-better-auth.session_token';
const PLAIN_COOKIE_NAME = 'better-auth.session_token';
const COOKIE_RE = /(?:^|;\s*)(?:__Secure-)?better-auth\.session_token=([^;]+)/;

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function createFakeLogin() {
  const state = {
    /** token → { id, email, name } */
    sessions: new Map(),
    /** `MÉTODO caminho` → quantas vezes foi chamado */
    hits: {},
    /** Último pedido de sessão: { cookie, query } */
    lastGetSession: null,
    /** Saídas pedidas: { token, origin, body } */
    signOuts: [],
    /** Status com que toda a API responde (ex.: 500), ou 0 para funcionar. */
    fail: 0,
    /** true: a API recebe o pedido e nunca responde. */
    hang: false,
    /** Contas oferecidas na página do navegador. */
    accounts: new Set(),
  };
  let server = null;
  let port = 0;

  function addSession({ email, name = '' }) {
    const token = randomBytes(24).toString('base64url');
    state.sessions.set(token, { id: randomUUID(), email, name });
    return { token, cookie: `${COOKIE_NAME}=${token}` };
  }

  const tokenOf = (cookie) => {
    const m = COOKIE_RE.exec(cookie ?? '');
    return m ? decodeURIComponent(m[1]) : null;
  };

  /** Encerra a sessão de um cookie (ou token), como um "sair" feito em outro sistema. */
  function endSession(cookieOrToken) {
    return state.sessions.delete(tokenOf(cookieOrToken) ?? cookieOrToken);
  }

  function json(res, status, body, headers = {}) {
    const data = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), 'Cache-Control': 'no-store', ...headers });
    res.end(data);
  }

  async function readBody(req) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    return Buffer.concat(chunks).toString('utf8');
  }

  async function handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const route = `${req.method} ${url.pathname}`;
    state.hits[route] = (state.hits[route] ?? 0) + 1;
    const cookie = typeof req.headers.cookie === 'string' ? req.headers.cookie : '';

    if (url.pathname.startsWith('/api/auth/')) {
      if (state.hang) return; // nunca responde
      if (state.fail) return json(res, state.fail, { message: 'fora do ar (teste)' });
    }

    if (route === 'GET /api/auth/get-session') {
      state.lastGetSession = { cookie, query: Object.fromEntries(url.searchParams) };
      const token = tokenOf(cookie);
      const s = token ? state.sessions.get(token) : null;
      if (!s) return json(res, 200, null);
      const now = new Date();
      return json(res, 200, {
        session: { id: `sess-${s.id}`, userId: s.id, expiresAt: new Date(now.getTime() + 7 * 86_400_000).toISOString(), createdAt: now.toISOString(), updatedAt: now.toISOString() },
        user: { id: s.id, email: s.email, name: s.name, emailVerified: true, role: 'user' },
      });
    }

    if (route === 'POST /api/auth/sign-out') {
      const body = await readBody(req);
      // O Better Auth recusa pedidos que alteram dados sem a origem (proteção contra CSRF).
      if (!req.headers.origin) return json(res, 403, { message: 'Missing or null Origin' });
      const token = tokenOf(cookie);
      state.signOuts.push({ token, origin: req.headers.origin, body });
      if (token) state.sessions.delete(token);
      const gone = 'Max-Age=0; Path=/; HttpOnly; SameSite=Lax';
      // Um nome com o prefixo (https) e um sem (http://localhost, no navegador).
      res.setHeader('Set-Cookie', [`${COOKIE_NAME}=; ${gone}; Secure`, `${PLAIN_COOKIE_NAME}=; ${gone}`]);
      return json(res, 200, { success: true });
    }

    // --- só para o navegador -----------------------------------------------------
    if (route === 'GET /') {
      const redirect = url.searchParams.get('redirect') ?? '';
      const current = state.sessions.get(tokenOf(cookie) ?? '');
      // Já tem sessão: volta direto para o sistema que pediu o login (como o shared-login).
      if (current && redirect) {
        res.writeHead(302, { Location: redirect });
        return res.end();
      }
      const buttons = [...state.accounts]
        .map((e) => `<p><a href="/entrar?email=${encodeURIComponent(e)}&redirect=${encodeURIComponent(redirect)}">Entrar como ${esc(e)}</a></p>`)
        .join('');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(
        `<!doctype html><meta charset="utf-8"><title>Login central (falso)</title><h1>Login central (falso)</h1>` +
          `<p>${current ? `Sessão de ${esc(current.email)}.` : 'Sem sessão.'} Volta para: ${esc(redirect || '(nenhum)')}</p>${buttons}`,
      );
    }
    if (route === 'GET /entrar') {
      const email = url.searchParams.get('email') ?? '';
      const redirect = url.searchParams.get('redirect') || '/';
      const { token } = addSession({ email, name: email.split('@')[0] });
      res.writeHead(302, { Location: redirect, 'Set-Cookie': `${PLAIN_COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Lax` });
      return res.end();
    }

    // "Sair em outro sistema": encerra a sessão sem passar pelo Interview Lab (o stream de eventos
    // aberto lá deve cair na próxima reconferência).
    if (route === 'GET /sair') {
      endSession(cookie);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Set-Cookie': `${PLAIN_COOKIE_NAME}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax` });
      return res.end('<!doctype html><meta charset="utf-8"><title>Login central (falso)</title><p>Sessão encerrada no login central (falso).</p>');
    }

    json(res, 404, { message: 'not found' });
  }

  return {
    state,
    addSession,
    endSession,
    /** Sobe em 127.0.0.1 (porta livre, ou a pedida) e devolve o endereço. */
    start(wantPort = 0) {
      const host = '127.0.0.1';
      return new Promise((resolve, reject) => {
        server = http.createServer((req, res) => {
          handle(req, res).catch((e) => {
            if (!res.headersSent) json(res, 500, { message: String(e) });
            else res.end();
          });
        });
        server.once('error', reject);
        server.listen(wantPort, host, () => {
          port = server.address().port;
          resolve(`http://${host}:${port}`);
        });
      });
    },
    get port() {
      return port;
    },
    /** Derruba o servidor (as conexões penduradas também). */
    stop() {
      return new Promise((resolve) => {
        if (!server) return resolve();
        const s = server;
        server = null;
        s.close(() => resolve());
        s.closeAllConnections();
      });
    },
  };
}

// Linha de comando: login falso para conferir a interface no navegador.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const fake = createFakeLogin();
  for (const e of (process.env.FAKE_LOGIN_EMAILS ?? 'dono@example.test,visita@example.test').split(',')) {
    if (e.trim()) fake.state.accounts.add(e.trim());
  }
  await fake.start(Number(process.env.FAKE_LOGIN_PORT ?? 8799));
  console.log(`[login falso] em http://localhost:${fake.port} (contas: ${[...fake.state.accounts].join(', ')})`);
}
