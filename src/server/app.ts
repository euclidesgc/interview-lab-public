// Rotas HTTP do servidor web: API da interface (espelho do InterviewLabApi), stream de eventos, MCP,
// robots.txt e a SPA construída. Tudo fica atrás do login, menos /api/config, /api/health, as rotas
// /api/auth/login e /api/auth/sign-out (ida ao login central e saída), /robots.txt, os arquivos
// estáticos da SPA, o /mcp (que tem o token próprio e nunca aceita o cookie) e a mídia das gravações,
// que aceita também uma URL assinada curta.
//
// Se a chamada é gravada em vídeo é uma opção de cada aluno (GET e PUT /api/settings, desligada por
// padrão), e não uma configuração do servidor: ele lê a opção no começo de cada gravação.
//
// O limite de duração do vídeo por chamada é a configuração do sistema (GET /api/system-settings para
// qualquer aluno; PUT só para o admin, `WebUser.admin`, decidido aqui pelo usuário do login). Ele
// também é lido no começo de cada gravação e fica valendo nela até o fim.
//
// Perfis de nível de inglês (A1..C2): GET /api/level-profiles para qualquer aluno (os 6, o ajuste do
// admin ou o padrão do código); PUT e DELETE /api/level-profiles/:level só para o admin.
//
// O login é o cookie do login central (auth.ts). Esse cookie vale em todo o domínio do login; por isso
// um pedido que altera dados e entra pelo cookie só é aceito se partiu deste site (cabeçalho Origin).

import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { DEFAULT_SYSTEM_SETTINGS } from '../shared/systemSettings';
import type { LevelProfileEntry, WebUser } from '../shared/types';
import { CEFR_LEVELS, isCefrLevel, resolveLevelProfile, type CefrLevel, type EnglishLevelProfile } from '../shared/levelProfiles';
import { isStudentDocumentKind } from '../shared/studentDocuments';
import { AVATARS, castVoices, DEFAULT_AVATAR, isAvatarId, isGlb } from '../shared/avatars';
import { buildSttPrompt } from '../core/voice/sttPrompt';
import { VoiceCapabilityStats } from '../core/voiceCapabilityStats';
import { parseCapabilitiesReport } from '../shared/voiceCapabilities';
import { SttTelemetryStats } from '../core/sttTelemetryStats';
import { parseSttTurnReport } from '../shared/sttTelemetry';
import { AccessControl, noAccess } from './access';
import { CentralLogin, DEV_USER, LoginUnavailableError, withDevUser, type AuthResult } from './auth';
import type { ServerConfig } from './config';
import { Connector } from './connector';
import { buildCsp, originOf } from './csp';
import { EventHub } from './events';
import { baseHeaders, bearer, clientIp, cookieHeader, HttpError, readBody, readJson, safeRedirectPath, sendError, sendJson, sendRedirect } from './http';
import { Interviews } from './interviews';
import { createMcpHandler } from './mcp/server';
import { ContentDrafting, handleContentImportsApi } from './contentDrafting';
import { handleJobTargetsApi } from './jobTargetsApi';
import { MAX_CHUNK_BYTES, Recordings } from './recording';
import { UrlSigner } from './signing';
import { createStatic } from './static';
import { createVoiceAssets } from './voiceAssets';
import { RateLimiter } from './ratelimit';
import { LocalStorage, StorageError, type Storage } from './storage';
import { listThemeSummaries, lobbyOptions } from './themeContent';
import { createThemeAdmin } from './themeAdmin';
import { MemoryUsers, type UserDirectory } from './users';
import { bodyToFloat32, floatToS16le, MAX_STT_BYTES, VoiceService } from './voice';

const JSON_LIMIT = 64 * 1024;
/**
 * PUT of a student document: the Markdown has at most 30 KB in UTF-8, but JSON escaping can double it
 * (quotes, backslashes, line breaks) or worse (`\uXXXX`). Large enough that the 30 KB rule answers
 * with its own pt-BR message.
 */
const DOCUMENT_JSON_LIMIT = 200 * 1024;
const DOCUMENT_RE = /^\/api\/documents\/([^/]*)$/;
/** Corpo do POST /api/voice/capabilities: alguns campos fechados, cabe folgado em 2 KB. */
const CAPABILITIES_LIMIT = 2 * 1024;
/** POST /api/voice/phonemes: uma frase da fala da coach (o corpo cabe 2000 caracteres com folga). */
const PHONEMES_LIMIT = 16 * 1024;
const PHONEMES_MAX_CHARS = 2000;
const MEDIA_RE = /^\/api\/recordings\/([0-9a-f-]{36})\/(video|vtt|transcript\.md)$/;
const SESSION_RE = /^\/api\/sessions\/([0-9a-f-]{36})$/;
/** Métodos que não alteram dados: não passam pela conferência de origem. */
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const LOGIN_REQUIRED = 'Faça login para continuar.';
const LOGIN_DOWN = 'Não foi possível confirmar o login agora. Tente de novo em instantes.';

export interface AppDeps {
  /** Armazenamento já pronto (o do Postgres + S3, criado na subida). Sem ele: disco. */
  storage?: Storage;
  /** Lista de usuários liberados (a do Postgres, criada na subida). Sem ela: a lista em memória. */
  users?: UserDirectory;
}

/** The profile of `level` as the admin screen sees it: the override (if any) or the default. */
function levelEntry(overrides: readonly EnglishLevelProfile[], level: CefrLevel): LevelProfileEntry {
  return { profile: resolveLevelProfile(overrides, level), isDefault: !overrides.some((p) => p.level === level) };
}

/** The 6 levels A1..C2, in order. */
function levelEntries(overrides: readonly EnglishLevelProfile[]): LevelProfileEntry[] {
  return CEFR_LEVELS.map((level) => levelEntry(overrides, level));
}

export function createApp(config: ServerConfig, deps: AppDeps = {}) {
  const devAuth = config.devAuth && !config.production;
  if (!config.login && !devAuth) throw new Error('Nenhum método de login configurado.');
  /** Origem deste site: a única de onde um pedido que altera dados pode partir com o cookie. */
  const siteOrigin = originOf(config.publicUrl);
  if (config.login && !siteOrigin) throw new Error('IL_PUBLIC_URL deve ser uma URL http(s).');
  const central = config.login ? new CentralLogin({ internalUrl: config.login.internalUrl, origin: siteOrigin! }) : null;
  // Quem pode entrar: a lista do Postgres (deps.users) ou, sem ela, a lista em memória com o primeiro
  // usuário (SEED_ADMIN_EMAIL, admin do sistema) e, nos testes, os de IL_TEST_USER_EMAILS (alunos comuns).
  const directory = deps.users ?? new MemoryUsers([...(config.seedAdmin ? [{ ...config.seedAdmin, admin: true }] : []), ...config.testUsers.map((email) => ({ email }))]);
  const users = devAuth ? withDevUser(directory) : directory;
  const access = new AccessControl(users, central, (m) => console.log(`[acesso] ${m}`), Math.min(60_000, config.access.recheckMs));
  const storage = deps.storage ?? new LocalStorage(config.dataDir);
  const themeAdmin = createThemeAdmin({ storage, contentDir: config.contentDir });
  const events = new EventHub();
  const connector = new Connector(config, storage, events);
  const interviews = new Interviews(config, storage, connector, events);
  const authFails = new RateLimiter(config.rate.authFails, config.rate.authFailsWindowMs);
  const tokenLimit = new RateLimiter(config.rate.tokens, config.rate.tokensWindowMs);
  const ipOf = (req: IncomingMessage) => clientIp(req, config.trustProxy);
  const drafting = new ContentDrafting(storage);
  const mcp = createMcpHandler(connector, {
    blockedFor: (req) => authFails.blockedFor(ipOf(req)),
    failed: (req) => authFails.hit(ipOf(req)),
    gate: (userId) => access.require(userId),
  }, drafting);
  const voice = new VoiceService(config);
  const voiceCaps = new VoiceCapabilityStats();
  // Um relato por carga da página; o limite só segura um cliente em laço.
  const capsLimit = new RateLimiter(20, 10 * 60_000);
  // Transcrição no navegador: teste do aquecimento (no relato acima) e uma linha por fala.
  const sttBrowser = new SttTelemetryStats();
  const sttTurnLimit = new RateLimiter(120, 10 * 60_000);
  // Um pedido de fonemas por frase da coach: folga para vários pedidos de ajuda seguidos.
  const phonemesLimit = new RateLimiter(120, 10 * 60_000);
  // Nome do arquivo do modelo (o link model.bin da imagem resolvido), para o /api/health.
  const whisperModelName = (() => {
    try {
      return path.basename(realpathSync(config.voice.whisperModel));
    } catch {
      return path.basename(config.voice.whisperModel);
    }
  })();
  const signer = new UrlSigner(config.secret, config.mediaUrlTtlMs);
  const recordings = new Recordings({
    config,
    storage,
    events,
    signer,
    findInterview: (userId, sessionId) => interviews.live(userId, sessionId),
  });
  interviews.onEnded((userId, session, sessionDir) => recordings.noteInterviewEnded(userId, session.id, sessionDir));
  const csp = buildCsp();
  const statics = createStatic(config.webDir, csp);
  const voiceAssets = createVoiceAssets(config.voiceAssetsDir);

  /**
   * Pedido que altera dados e se apoia no cookie: só vale se partiu deste site. O navegador sempre
   * informa a origem nesses pedidos; sem o cabeçalho (curl, testes) não há navegador a proteger.
   */
  function requireSameOrigin(req: IncomingMessage) {
    if (SAFE_METHODS.has(req.method ?? 'GET')) return;
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== siteOrigin) throw new HttpError(403, 'Origem não permitida.', 'origem_invalida');
  }

  /**
   * O login de toda rota autenticada.
   * - Desenvolvimento (IL_DEV_AUTH=1): `Authorization: Bearer dev` é o usuário `dev`. Outro token conta
   *   como tentativa inválida por IP (acima do limite, 429).
   * - Cookie do login central: 401 sem sessão, 403 `sem_acesso` se a conta não está na lista de usuários
   *   e 503 se o login central não respondeu. Cookie ausente ou vencido é tráfego normal (todo
   *   visitante sem sessão passa por aqui antes de ir ao login) e não conta como tentativa inválida.
   */
  async function requireLogin(req: IncomingMessage): Promise<AuthResult> {
    if (devAuth) {
      const token = bearer(req);
      if (token === 'dev') return { user: DEV_USER, cookie: null };
      if (token !== null) {
        const ip = ipOf(req);
        const wait = authFails.blockedFor(ip);
        if (wait) throw new HttpError(429, 'Muitas tentativas de login inválidas. Espere um pouco e tente de novo.', 'muitas_tentativas', { 'Retry-After': String(wait) });
        authFails.hit(ip);
        throw new HttpError(401, LOGIN_REQUIRED);
      }
    }
    const cookie = cookieHeader(req);
    if (!central || !cookie) throw new HttpError(401, LOGIN_REQUIRED);
    requireSameOrigin(req);
    let account;
    try {
      account = await central.session(cookie);
    } catch (e) {
      if (!(e instanceof LoginUnavailableError)) throw e;
      console.log(`[login] ${e.message}`);
      throw new HttpError(503, LOGIN_DOWN, 'login_indisponivel');
    }
    if (!account) throw new HttpError(401, LOGIN_REQUIRED);
    const user = await users.findByEmail(account.email);
    if (!user) throw noAccess(account.email);
    return { user, cookie };
  }

  async function requireUser(req: IncomingMessage): Promise<WebUser> {
    return (await requireLogin(req)).user;
  }

  async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
    const b = await readJson(req, JSON_LIMIT);
    if (b === null) return {};
    if (typeof b !== 'object' || Array.isArray(b)) throw new HttpError(400, 'Formato de requisição inválido.');
    return b as Record<string, unknown>;
  }

  /** CV and LinkedIn as Markdown (`/api/documents/cv|linkedin`), always of the logged-in user. */
  async function documents(req: IncomingMessage, res: ServerResponse, method: string, uid: string, kind: string) {
    if (!isStudentDocumentKind(kind)) {
      req.resume();
      throw new HttpError(400, 'Documento inválido: o tipo deve ser "cv" ou "linkedin".');
    }
    if (method === 'GET') return sendJson(res, 200, await storage.getStudentDocument(uid, kind));
    if (method === 'DELETE') {
      req.resume();
      await storage.deleteStudentDocument(uid, kind);
      return sendJson(res, 200, { ok: true });
    }
    const b = await readJson(req, DOCUMENT_JSON_LIMIT);
    try {
      return sendJson(res, 200, await storage.saveStudentDocument(uid, kind, b));
    } catch (e) {
      if (e instanceof StorageError) throw e; // armazenamento fora do ar: 503, não "documento inválido"
      throw new HttpError(400, (e as Error).message);
    }
  }

  async function avatar(res: ServerResponse, requested: string) {
    const id = requested === '' || requested === 'default' ? DEFAULT_AVATAR : requested;
    if (!/^[a-z0-9-]{1,40}$/.test(id) || !isAvatarId(id)) throw new HttpError(404, 'Avatar não encontrado.');
    const entry = AVATARS[id];
    let bytes: Buffer;
    try {
      bytes = await readFile(path.join(config.assetsDir, 'avatar', entry.file));
    } catch {
      throw new HttpError(404, 'Avatar não encontrado.');
    }
    if (!isGlb(bytes)) throw new HttpError(404, 'Avatar não encontrado.');
    res.writeHead(200, {
      'Content-Type': 'model/gltf-binary',
      'Content-Length': bytes.length,
      'Cache-Control': 'private, max-age=86400',
      'X-Avatar-Id': id,
      'X-Avatar-Rig': JSON.stringify(entry.rig ?? {}),
    });
    res.end(bytes);
  }

  /** Mídia de uma gravação: login ou URL assinada, sempre conferindo o dono. */
  async function media(req: IncomingMessage, res: ServerResponse, url: URL, sessionId: string, kind: string) {
    let userId: string | null;
    try {
      userId = signer.verify(url.searchParams, sessionId);
    } catch (e) {
      throw new HttpError(
        403,
        (e as Error).message === 'expired' ? 'Este link da gravação expirou. Abra o relatório de novo.' : 'Link da gravação inválido.',
      );
    }
    // O link assinado vale por horas: o dono ainda precisa estar na lista de usuários.
    if (userId) await access.require(userId);
    userId ??= (await requireUser(req)).userId;
    await recordings.serveMedia(userId, sessionId, kind, req, res, url.searchParams.get('download') === '1');
  }

  async function api(req: IncomingMessage, res: ServerResponse, url: URL) {
    const pathname = url.pathname;
    const method = req.method ?? 'GET';
    const route = `${method} ${pathname}`;

    const mm = MEDIA_RE.exec(pathname);
    if (mm && (method === 'GET' || method === 'HEAD')) return media(req, res, url, mm[1], mm[2]);

    // Healthcheck do container (Docker): barato, sem login e sem segredos. Não sobe a voz.
    if (route === 'GET /api/health' || route === 'HEAD /api/health') {
      return sendJson(res, 200, {
        ok: true,
        uptimeS: Math.round(process.uptime()),
        voice: voice.status(),
        whisperModel: whisperModelName,
        stt: voice.sttMetrics(),
        tts: voice.ttsMetrics(),
        agentTurn: interviews.turnMetrics(),
        voiceCapabilities: voiceCaps.summary(),
        sttBrowser: sttBrowser.summary(),
      });
    }

    if (route === 'GET /api/config') {
      return sendJson(res, 200, {
        // Como a interface entra: pelo login central (cookie) ou pelo login de desenvolvimento.
        login: devAuth ? 'dev' : 'central',
        devAuth,
      });
    }

    // Entrar: manda o navegador ao login central, que o devolve a este site (só a um caminho interno).
    if (route === 'GET /api/auth/login') {
      const target = `${config.publicUrl}${safeRedirectPath(url.searchParams.get('redirectTo'))}`;
      if (!config.login) return sendRedirect(res, target);
      const to = new URL(`${config.login.url}/`);
      to.searchParams.set('redirect', target);
      return sendRedirect(res, to.toString());
    }

    // Sair: encerra a sessão no login central e repassa os Set-Cookie que apagam o cookie do navegador.
    if (route === 'POST /api/auth/sign-out') {
      req.resume();
      const cookie = cookieHeader(req);
      const headers: Record<string, string | string[]> = { 'Cache-Control': 'no-store' };
      if (central && cookie) {
        // Outro site do domínio não pode derrubar a sessão do aluno.
        requireSameOrigin(req);
        try {
          const cookies = await central.signOut(cookie);
          if (cookies.length) headers['Set-Cookie'] = cookies;
        } catch (e) {
          if (!(e instanceof LoginUnavailableError)) throw e;
          console.log(`[login] ${e.message}`);
          throw new HttpError(503, 'Não foi possível sair agora. Tente de novo em instantes.', 'login_indisponivel');
        }
      }
      res.writeHead(204, headers);
      res.end();
      return;
    }

    const login = await requireLogin(req);
    const user = login.user;
    const uid = user.userId;

    if (await themeAdmin.handle(req, res, pathname, method, user)) return;
    // Content imports drafted by the user's Claude (MCP or copy and paste): src/server/contentDrafting.ts.
    if (await handleContentImportsApi(drafting, req, res, pathname, user)) return;
    // The student's job targets (S9): src/server/jobTargetsApi.ts.
    if (await handleJobTargetsApi(storage, req, res, pathname, uid)) return;

    switch (route) {
      case 'GET /api/me':
        return sendJson(res, 200, user);
      case 'GET /api/roteiros':
        return sendJson(res, 200, await listThemeSummaries(storage, config.contentDir));
      case 'GET /api/lobby':
        return sendJson(res, 200, await lobbyOptions(storage, config.contentDir, uid));
      case 'POST /api/interview/start': {
        const b = await body(req);
        return sendJson(res, 200, await interviews.start(uid, b));
      }
      case 'POST /api/interview/send': {
        const b = await body(req);
        interviews.send(uid, b.sessionId, b.text);
        return sendJson(res, 200, { ok: true });
      }
      case 'POST /api/interview/end': {
        const b = await body(req);
        interviews.end(uid, b.sessionId);
        return sendJson(res, 200, { ok: true });
      }
      case 'GET /api/interview/current':
        return sendJson(res, 200, interviews.current(uid));
      case 'GET /api/profile':
        return sendJson(res, 200, await storage.getProfile(uid));
      case 'PUT /api/profile': {
        const b = await body(req);
        try {
          return sendJson(res, 200, await storage.saveProfile(uid, b));
        } catch (e) {
          if (e instanceof StorageError) throw e; // armazenamento fora do ar: 503, não "perfil inválido"
          throw new HttpError(400, (e as Error).message);
        }
      }
      case 'GET /api/settings':
        return sendJson(res, 200, await storage.getSettings(uid));
      case 'PUT /api/settings': {
        const b = await body(req);
        try {
          return sendJson(res, 200, await storage.saveSettings(uid, b));
        } catch (e) {
          if (e instanceof StorageError) throw e; // armazenamento fora do ar: 503, não "configurações inválidas"
          throw new HttpError(400, (e as Error).message);
        }
      }
      case 'GET /api/system-settings':
        return sendJson(res, 200, await storage.getSystemSettings());
      case 'PUT /api/system-settings': {
        // Só o admin, e quem diz se é admin é o usuário que o login resolveu (nunca o pedido).
        if (user.admin !== true) {
          req.resume();
          throw new HttpError(403, 'Só o administrador do sistema pode mudar esta configuração.', 'somente_admin');
        }
        const b = await body(req);
        try {
          return sendJson(res, 200, await storage.saveSystemSettings(b, uid));
        } catch (e) {
          if (e instanceof StorageError) throw e; // armazenamento fora do ar: 503, não "configuração inválida"
          throw new HttpError(400, (e as Error).message);
        }
      }
      case 'GET /api/level-profiles':
        return sendJson(res, 200, levelEntries(await storage.listLevelProfiles()));
      case 'GET /api/voice/status':
        return sendJson(res, 200, voice.status());
      case 'POST /api/voice/warmup':
        return sendJson(res, 200, await voice.warmup());
      case 'POST /api/voice/capabilities': {
        // Telemetria do aquecimento: o que o navegador consegue rodar de voz. Só valores fechados.
        const wait = capsLimit.blockedFor(uid);
        if (wait) {
          req.resume();
          throw new HttpError(429, 'Muitos relatos seguidos. Tente de novo mais tarde.', 'muitas_tentativas', { 'Retry-After': String(wait) });
        }
        let report;
        try {
          report = parseCapabilitiesReport(await readJson(req, CAPABILITIES_LIMIT));
        } catch (e) {
          if (e instanceof HttpError) throw e;
          throw new HttpError(400, `Relato de capacidades inválido: ${(e as Error).message}.`);
        }
        capsLimit.hit(uid);
        voiceCaps.add(report);
        if (report.sttProbe) sttBrowser.addProbe(report.sttProbe);
        res.writeHead(204, { 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      case 'GET /api/voice/stt-prompt': {
        // Para a transcrição no navegador: o mesmo prompt (vocabulário da pergunta atual do aluno) e a
        // mesma janela do encoder que o servidor usaria nesta fala.
        const sid = url.searchParams.get('sessionId');
        const session = interviews.live(uid, sid || undefined);
        return sendJson(res, 200, { prompt: buildSttPrompt(session ? session.currentBlock() : null), audioCtx: config.voice.whisperAudioCtx });
      }
      case 'POST /api/voice/stt-turn': {
        // Telemetria de uma fala com a transcrição no navegador: só valores fechados e números.
        const wait = sttTurnLimit.blockedFor(uid);
        if (wait) {
          req.resume();
          throw new HttpError(429, 'Muitos relatos seguidos. Tente de novo mais tarde.', 'muitas_tentativas', { 'Retry-After': String(wait) });
        }
        let turn;
        try {
          turn = parseSttTurnReport(await readJson(req, CAPABILITIES_LIMIT));
        } catch (e) {
          if (e instanceof HttpError) throw e;
          throw new HttpError(400, `Relato de transcrição inválido: ${(e as Error).message}.`);
        }
        sttTurnLimit.hit(uid);
        sttBrowser.addTurn(turn);
        res.writeHead(204, { 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      case 'POST /api/voice/phonemes': {
        // Fala da coach sintetizada no navegador: o servidor só converte a frase em fonemas pt-BR.
        const wait = phonemesLimit.blockedFor(uid);
        if (wait) {
          req.resume();
          throw new HttpError(429, 'Muitos pedidos de voz seguidos. Tente de novo mais tarde.', 'muitas_tentativas', { 'Retry-After': String(wait) });
        }
        const text = ((await readJson(req, PHONEMES_LIMIT)) as { text?: unknown } | null)?.text;
        if (typeof text !== 'string') throw new HttpError(400, 'Texto inválido para a voz.');
        if (text.length > PHONEMES_MAX_CHARS) throw new HttpError(413, 'Frase longa demais para a voz.');
        phonemesLimit.hit(uid);
        return sendJson(res, 200, { chunks: await voice.phonemes(text) });
      }
      case 'POST /api/voice/transcribe': {
        // Corpo: PCM float32 little-endian, mono, 16 kHz (application/octet-stream).
        const pcm = bodyToFloat32(await readBody(req, MAX_STT_BYTES));
        const sid = url.searchParams.get('sessionId');
        const session = interviews.live(uid, sid || undefined);
        const prompt = buildSttPrompt(session ? session.currentBlock() : null);
        try {
          return sendJson(res, 200, await voice.transcribe(pcm, prompt));
        } catch (e) {
          if (e instanceof HttpError) throw e;
          throw new HttpError(503, (e as Error).message);
        }
      }
      case 'POST /api/voice/speak': {
        // Resposta: PCM Int16 little-endian, mono (X-Sample-Rate, X-Synth-Ms).
        const b = await body(req);
        if (typeof b.text !== 'string') throw new HttpError(400, 'Texto inválido para a voz.');
        if (b.mode !== 'interview' && b.mode !== 'coach') throw new HttpError(400, 'Modo de voz inválido.');
        // A voz segue o elenco da entrevista atual: quem entrevista em inglês, o coach em pt-BR.
        const voices = castVoices(interviews.castOf(uid));
        // A velocidade de quem entrevista vem do nível da sessão atual (nunca do pedido); o coach fica em 1.
        const speed = b.mode === 'interview' ? (interviews.levelOf(uid)?.ttsSpeed ?? 1) : 1;
        let r;
        try {
          r = await voice.speak(b.text, b.mode, voices, speed);
        } catch (e) {
          if (e instanceof HttpError) throw e;
          throw new HttpError(503, (e as Error).message);
        }
        const pcm = floatToS16le(r.pcm);
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': pcm.length,
          'Cache-Control': 'no-store',
          'X-Sample-Rate': String(r.sampleRate),
          'X-Sample-Format': 's16le',
          'X-Synth-Ms': String(r.ms),
          'X-Voice': b.mode === 'coach' ? voices.coach : voices.interview,
        });
        res.end(pcm);
        return;
      }
      case 'POST /api/recording/begin': {
        const b = await body(req);
        // A opção do aluno vale como está agora, no começo da chamada. Se o armazenamento não responde,
        // a chamada segue sem vídeo (a transcrição não depende dele).
        let allowVideo = false;
        try {
          allowVideo = (await storage.getSettings(uid)).recordVideo === true;
        } catch (e) {
          if (!(e instanceof StorageError)) throw e;
          console.log(`[gravação] [${uid}] não foi possível ler a opção de gravar em vídeo (${e.message}): esta chamada fica só com a transcrição`);
        }
        // O limite de duração do vídeo também vale como está agora e fica congelado nesta chamada. Se
        // a leitura falhar, vale o padrão: nunca "sem limite".
        let maxVideoMinutes = DEFAULT_SYSTEM_SETTINGS.recordingMaxMinutes;
        if (allowVideo) {
          try {
            maxVideoMinutes = (await storage.getSystemSettings()).recordingMaxMinutes;
          } catch (e) {
            console.log(
              `[gravação] [${uid}] não foi possível ler o limite de duração do vídeo (${(e as Error).message}): esta chamada usa o padrão de ${maxVideoMinutes} min`,
            );
          }
        }
        return sendJson(res, 200, recordings.begin(uid, b, allowVideo, maxVideoMinutes));
      }
      case 'POST /api/recording/started': {
        const b = await body(req);
        recordings.started(uid, b.recId, b.epochMs);
        return sendJson(res, 200, { ok: true });
      }
      case 'POST /api/recording/chunk': {
        // Chamada sem vídeo, gravação de outro aluno ou vídeo que já passou do limite de duração
        // (409 `limite_video`): recusa sem guardar o corpo, que é só descartado.
        const recId = url.searchParams.get('recId');
        try {
          recordings.requireVideo(uid, recId);
        } catch (e) {
          req.resume();
          throw e;
        }
        const buf = await readBody(req, MAX_CHUNK_BYTES);
        recordings.chunk(uid, recId, url.searchParams.get('seq'), buf);
        return sendJson(res, 200, { ok: true });
      }
      case 'POST /api/recording/video-limit': {
        const b = await body(req);
        recordings.videoLimitReached(uid, b.recId, b.videoMs);
        return sendJson(res, 200, { ok: true });
      }
      case 'POST /api/recording/cue': {
        const b = await body(req);
        recordings.cue(uid, b.recId, b.cue);
        return sendJson(res, 200, { ok: true });
      }
      case 'POST /api/recording/stop': {
        const b = await body(req);
        recordings.stop(uid, b.recId, b.measuredMs, b.chunks);
        return sendJson(res, 200, { ok: true });
      }
      case 'GET /api/recording/info':
        return sendJson(res, 200, recordings.info(uid));
      case 'GET /api/sessions':
        return sendJson(res, 200, await recordings.listSessions(uid));
      case 'GET /api/connector':
        return sendJson(res, 200, await connector.status(uid));
      case 'POST /api/connector/token': {
        const wait = tokenLimit.take(uid);
        if (wait) {
          throw new HttpError(429, 'Você gerou tokens demais em pouco tempo. Espere alguns minutos e tente de novo.', 'muitas_tentativas', {
            'Retry-After': String(wait),
          });
        }
        return sendJson(res, 200, await connector.createToken(uid));
      }
      case 'GET /api/events': {
        const initial = [
          { type: 'connector' as const, status: await connector.status(uid) },
        ];
        events.open(uid, res, initial);
        // O stream só é autenticado ao abrir: de tempos em tempos, confere no login central se a
        // sessão do cookie ainda vale (saiu aqui ou em outro sistema, trocou a senha) e se a conta
        // ainda é a deste usuário. No login de desenvolvimento não há sessão para conferir.
        const cookie = login.cookie;
        if (cookie) {
          let busy = false;
          const timer = setInterval(() => {
            if (busy) return;
            busy = true;
            void access
              .recheckStream(user, cookie)
              .then((a) => {
                if (a.ok || res.writableEnded || res.destroyed) return;
                console.log(`[acesso] stream de ${uid} encerrado: ${a.code}`);
                clearInterval(timer);
                // O próximo pedido com este cookie pergunta de novo ao login central.
                central?.forget(cookie);
                events.kick(res, { type: 'auth', code: a.code, message: a.message });
              })
              .finally(() => {
                busy = false;
              });
          }, config.access.recheckMs);
          timer.unref();
          res.on('close', () => clearInterval(timer));
        }
        return;
      }
    }
    const lp = /^\/api\/level-profiles\/([^/]*)$/.exec(pathname);
    if (lp && (method === 'PUT' || method === 'DELETE')) {
      // Só o admin, e quem diz se é admin é o usuário que o login resolveu (nunca o pedido).
      if (user.admin !== true) {
        req.resume();
        throw new HttpError(403, 'Só o administrador do sistema pode mudar esta configuração.', 'somente_admin');
      }
      const level = lp[1];
      if (!isCefrLevel(level)) {
        req.resume();
        throw new HttpError(400, 'Nível inválido.');
      }
      if (method === 'DELETE') {
        req.resume();
        await storage.deleteLevelProfile(level);
        return sendJson(res, 200, levelEntry([], level));
      }
      const b = await body(req);
      if (b.level !== level) throw new HttpError(400, `Perfil de nível inválido: "level" deve ser ${level}, o nível do endereço.`);
      try {
        const saved = await storage.saveLevelProfile(b, uid);
        return sendJson(res, 200, levelEntry([saved], level));
      } catch (e) {
        if (e instanceof StorageError) throw e; // armazenamento fora do ar: 503, não "perfil inválido"
        throw new HttpError(400, (e as Error).message);
      }
    }
    const dm = DOCUMENT_RE.exec(pathname);
    if (dm && (method === 'GET' || method === 'PUT' || method === 'DELETE')) return documents(req, res, method, uid, dm[1]);
    const av = /^\/api\/avatar(?:\/([^/]*))?$/.exec(pathname);
    if (av && method === 'GET') return avatar(res, av[1] ?? '');
    const sr = SESSION_RE.exec(pathname);
    if (sr && method === 'GET') return sendJson(res, 200, await recordings.report(uid, sr[1]));
    throw new HttpError(404, 'Rota não encontrada.');
  }

  async function handler(req: IncomingMessage, res: ServerResponse) {
    baseHeaders(res);
    let url: URL;
    let pathname: string;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
      pathname = url.pathname;
    } catch {
      sendError(res, 400, 'Endereço inválido.');
      return;
    }
    try {
      if (pathname === '/robots.txt') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=86400' });
        res.end('User-agent: *\nDisallow: /\n');
        return;
      }
      if (pathname === '/mcp') return await mcp(req, res);
      if (pathname === '/api' || pathname.startsWith('/api/')) return await api(req, res, url);
      if (pathname.startsWith('/.well-known/')) return void sendError(res, 404, 'Não encontrado.');
      if (voiceAssets.handle(req, res, pathname)) return;
      if (statics.handle(req, res, pathname)) return;
      sendError(res, 404, 'Não encontrado.');
    } catch (e) {
      if (e instanceof HttpError) {
        if (!res.headersSent) sendError(res, e.status, e.message, e.headers, e.code);
        else res.end();
        return;
      }
      console.log(`[http] erro em ${req.method} ${pathname}: ${(e as Error).message}`);
      if (e instanceof StorageError) {
        // A mensagem do armazenamento fica no log; o aluno só precisa saber que é passageiro.
        if (!res.headersSent) sendError(res, 503, 'O armazenamento do Interview Lab não respondeu agora. Tente de novo em instantes.');
        else res.destroy();
        return;
      }
      if (!res.headersSent) sendError(res, 500, 'Erro interno no servidor.');
      else res.end();
    }
  }

  function shutdown() {
    recordings.finalizeAll(); // antes do abort: a transcrição sai com a sessão ainda inteira
    interviews.abortAll();
    voice.kill();
    connector.shutdown();
    events.closeAll();
    authFails.stop();
    tokenLimit.stop();
  }

  return { handler, shutdown, staticEnabled: statics.enabled };
}
