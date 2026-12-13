// Configuração do servidor web, toda vinda do ambiente.
//
// Em produção (NODE_ENV=production) o servidor se recusa a subir sem o login central (LOGIN_URL), sem o
// endereço público (IL_PUBLIC_URL), sem o IL_SECRET e sem o banco e o S3 (DATABASE_URL e S3_*): o login
// de desenvolvimento (IL_DEV_AUTH=1) nunca vale lá, e os dados nunca ficam só em disco.
//
// Onde os dados ficam (`storage`): no Postgres próprio, com os arquivos das sessões no S3, sempre que
// DATABASE_URL e as variáveis S3_* estão definidas (ou seja, sempre em produção); em disco
// (IL_DATA_DIR) sem elas, no desenvolvimento e nos testes. O servidor nunca lê `.env.local` sozinho:
// quem carrega é o `npm run dev` (scripts/web-dev.mjs).

import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

export interface ServerConfig {
  port: number;
  host: string;
  production: boolean;
  /** Dados por usuário em disco (perfis, sessões, tokens do conector) ou, com o Postgres e o S3, só a pasta de trabalho das sessões. */
  dataDir: string;
  /** Roteiros, kit de sobrevivência e regras gramaticais. */
  contentDir: string;
  /** Arquivos versionados do app (assets/avatar). */
  assetsDir: string;
  /** SPA já construída (out/web). Se a pasta existir, o servidor a serve. */
  webDir: string;
  /** Pasta de /voice-assets (modelos e runtime que o navegador baixa; IL_VOICE_ASSETS_DIR). */
  voiceAssetsDir: string;
  /** Endereço público do site, sem barra no fim (ex.: https://interview-lab.exemplo.com). */
  publicUrl: string;
  /**
   * Login central da BMJ Tech (shared-login). `url` é o endereço público, para onde o navegador é
   * mandado (LOGIN_URL); `internalUrl` é por onde o servidor confere a sessão (LOGIN_INTERNAL_URL;
   * sem ele, o próprio LOGIN_URL). null = só o login de desenvolvimento.
   */
  login: { url: string; internalUrl: string } | null;
  /** Postgres próprio (DATABASE_URL): usuários, perfis, sessões e tokens do conector. null = dados em disco. */
  database: { url: string } | null;
  /** Servidor S3 dos arquivos das sessões (S3_ENDPOINT, S3_REGION, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, S3_BUCKET). null = arquivos em disco. */
  s3: { endpoint: string; region: string; accessKeyId: string; secretAccessKey: string; bucket: string } | null;
  /** Primeiro usuário liberado, cadastrado na subida só pelo e-mail (SEED_ADMIN_EMAIL, SEED_ADMIN_NAME). */
  seedAdmin: { email: string; name: string } | null;
  /** Login de desenvolvimento: aceita `Bearer dev` como o usuário `dev`. Nunca em produção. */
  devAuth: boolean;
  /**
   * Só para os testes (IL_TEST_USER_EMAILS, e-mails separados por vírgula, só com NODE_ENV=test):
   * usuários a mais na lista em memória, além do SEED_ADMIN_EMAIL.
   */
  testUsers: string[];
  /** Onde ficam perfis, sessões, gravações e tokens do conector. */
  storage: 'postgres' | 'local';
  /** Reconferência do login (access.ts). */
  access: {
    /** De quanto em quanto tempo um stream de eventos aberto reconfere a sessão e o usuário (IL_AUTH_RECHECK_MS). */
    recheckMs: number;
  };
  /** Limites de requisições (ratelimit.ts). */
  rate: {
    /** Credenciais inválidas por IP na janela (IL_RATE_AUTH_FAILS, padrão 40 em 5 min). */
    authFails: number;
    authFailsWindowMs: number;
    /** Tokens do conector gerados por usuário na janela (IL_RATE_TOKENS, padrão 6 em 10 min). */
    tokens: number;
    tokensWindowMs: number;
  };
  /** Confiar no X-Forwarded-For para o IP do cliente (IL_TRUST_PROXY; padrão: sim em produção, atrás do proxy reverso). */
  trustProxy: boolean;
  /** Chave das URLs assinadas das gravações (IL_SECRET; obrigatória em produção, aleatória em dev se faltar). */
  secret: Buffer;
  /** O IL_SECRET veio do ambiente (sem ele, as URLs assinadas não sobrevivem a um reinício). */
  secretFromEnv: boolean;
  /** Validade das URLs assinadas (IL_MEDIA_URL_TTL_MS, padrão 2 h). */
  mediaUrlTtlMs: number;
  voice: {
    /** whisper-server: caminho ou nome no PATH (IL_WHISPER_BIN). */
    whisperBin: string;
    /** Modelo ggml do Whisper (IL_WHISPER_MODEL). */
    whisperModel: string;
    whisperThreads: number;
    /** Janela do encoder do Whisper em quadros (IL_WHISPER_AUDIO_CTX; 0 = 30 s inteiros). */
    whisperAudioCtx: number;
    /** Pasta do Kokoro, no layout do cache do Hugging Face (IL_KOKORO_DIR). */
    kokoroDir: string;
    /** Pedidos esperando o Whisper / o Kokoro além dos quais o servidor responde "ocupado" (503). */
    maxSttQueue: number;
    maxTtsQueue: number;
  };
  /**
   * Prazos da gravação da chamada. Se a chamada é gravada em vídeo não é configuração do servidor: é
   * a opção de cada aluno (`UserSettings.recordVideo`, desligada por padrão), lida no começo da chamada.
   * O limite de duração do vídeo também não fica aqui: é a configuração do sistema, guardada no
   * armazenamento e mudada pelo admin (`SystemSettings.recordingMaxMinutes`).
   */
  recording: {
    /** Depois do fim da entrevista, prazo para a interface mandar o `stop` (IL_REC_END_MS). */
    endGraceMs: number;
    /** Sem nenhum stream de eventos do usuário e sem pedaços por este tempo, a gravação fecha (IL_REC_GONE_MS). */
    goneMs: number;
    /**
     * Folga do limite de duração do vídeo (IL_REC_LIMIT_GRACE_MS, padrão 60 s): a interface para o
     * vídeo no limite; o servidor só recusa os pedaços que chegam depois do limite mais esta folga,
     * contados da chegada do primeiro pedaço (os pedaços de uma conexão lenta chegam atrasados).
     */
    limitGraceMs: number;
    /**
     * Quantos ms vale um "minuto" do limite de duração do vídeo. Sempre 60 000, menos nos testes
     * (IL_TEST_REC_MINUTE_MS, só com NODE_ENV=test), que encurtam o minuto para exercitar o corte em
     * poucos segundos.
     */
    minuteMs: number;
  };
  mcp: {
    /** Quanto uma chamada do agente fica pendurada esperando a próxima fala. */
    pollMs: number;
    /** Quanto a abertura espera o agente entrar. */
    joinMs: number;
    /** Sem chamada aberta e sem chamada nova por este tempo, com uma fala esperando: o agente sumiu. */
    goneMs: number;
    /** Prazo de cada turno da entrevistadora depois que o agente entrou (reserva do motor). */
    turnMs: number;
  };
}

function num(name: string, def: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return def;
  const v = Number(raw);
  if (!Number.isFinite(v) || v < min || v > max) throw new Error(`${name} inválido: use um número entre ${min} e ${max}.`);
  return v;
}

/** URL http(s) sem barra no fim, ou '' se a variável não foi definida. */
function httpUrl(name: string): string {
  const raw = (process.env[name] ?? '').trim().replace(/\/+$/, '');
  if (raw && !/^https?:\/\/[^/]+/.test(raw)) throw new Error(`${name} deve ser uma URL http(s).`);
  return raw;
}

export function loadConfig(): ServerConfig {
  const production = process.env.NODE_ENV === 'production';
  const port = num('PORT', 8787, 0, 65535);
  const devAuth = process.env.IL_DEV_AUTH === '1' && !production;

  const loginUrl = httpUrl('LOGIN_URL');
  const loginInternalUrl = httpUrl('LOGIN_INTERNAL_URL');
  const publicUrlEnv = httpUrl('IL_PUBLIC_URL');
  const testUsersRaw = (process.env.IL_TEST_USER_EMAILS ?? '').trim();

  if (production) {
    if (!loginUrl) {
      throw new Error('Em produção, defina LOGIN_URL (o endereço do login central da BMJ Tech).');
    }
    if (!publicUrlEnv) {
      throw new Error('Em produção, defina IL_PUBLIC_URL (o endereço público do site): o login central devolve o aluno para ele.');
    }
    if (process.env.IL_DEV_AUTH === '1') {
      throw new Error('IL_DEV_AUTH=1 não é permitido em produção.');
    }
    if (!(process.env.IL_SECRET ?? '').trim()) {
      throw new Error('Em produção, defina IL_SECRET (pelo menos 32 caracteres; gere com: openssl rand -hex 32).');
    }
  }
  if (testUsersRaw && process.env.NODE_ENV !== 'test') {
    throw new Error('IL_TEST_USER_EMAILS só vale nos testes (NODE_ENV=test).');
  }
  if ((process.env.IL_TEST_REC_MINUTE_MS ?? '') !== '' && process.env.NODE_ENV !== 'test') {
    throw new Error('IL_TEST_REC_MINUTE_MS só vale nos testes (NODE_ENV=test).');
  }
  if (!devAuth && !loginUrl) {
    throw new Error('Configure o login central (LOGIN_URL) ou, só em desenvolvimento, IL_DEV_AUTH=1.');
  }
  const testUsers = testUsersRaw
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  if (testUsers.some((e) => !/^[^\s@]+@[^\s@]+$/.test(e))) throw new Error('IL_TEST_USER_EMAILS tem um e-mail inválido.');
  const databaseUrl = (process.env.DATABASE_URL ?? '').trim();
  if (databaseUrl && !/^postgres(ql)?:\/\//.test(databaseUrl)) throw new Error('DATABASE_URL deve ser uma URL postgres://.');
  const s3 = {
    endpoint: httpUrl('S3_ENDPOINT'),
    region: (process.env.S3_REGION ?? '').trim() || 'us-east-1',
    accessKeyId: (process.env.S3_ACCESS_KEY_ID ?? '').trim(),
    secretAccessKey: (process.env.S3_SECRET_ACCESS_KEY ?? '').trim(),
    bucket: (process.env.S3_BUCKET ?? '').trim(),
  };
  const s3Set = [s3.endpoint, s3.accessKeyId, s3.secretAccessKey, s3.bucket].filter(Boolean).length;
  if (s3Set !== 0 && s3Set !== 4) {
    throw new Error('Configuração do S3 incompleta: defina S3_ENDPOINT, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY e S3_BUCKET (ou nenhuma delas).');
  }
  // Dados no Postgres e arquivos no S3 andam juntos: um sem o outro deixaria as sessões pela metade.
  if (Boolean(databaseUrl) !== (s3Set === 4)) {
    throw new Error(
      databaseUrl
        ? 'DATABASE_URL está definida, mas falta o S3: defina também S3_ENDPOINT, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY e S3_BUCKET.'
        : 'O S3 está configurado, mas falta o banco: defina também DATABASE_URL.',
    );
  }
  // Em produção os dados nunca ficam só em disco (a pasta de dados é apenas a área de trabalho).
  if (production && !databaseUrl) {
    throw new Error('Em produção, defina DATABASE_URL e o S3 (S3_ENDPOINT, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY e S3_BUCKET): os dados ficam no Postgres e os arquivos das sessões no S3.');
  }
  const seedEmail = (process.env.SEED_ADMIN_EMAIL ?? '').trim().toLowerCase();
  if (seedEmail && !/^[^\s@]+@[^\s@]+$/.test(seedEmail)) throw new Error('SEED_ADMIN_EMAIL não parece um e-mail.');

  const cwd = process.cwd();
  const publicUrl = publicUrlEnv || `http://localhost:${port}`;
  // O cliente MCP do Claude Code desistiu de uma chamada de ferramenta em 60 s no teste da Etapa 4 ("The operation timed out"),
  // então a espera vazia precisa terminar antes disso; 40 s também passa pelos proxies que cortam em 60 s.
  const pollMs = num('IL_MCP_POLL_MS', 40_000, 200, 110_000);
  const joinMs = num('IL_MCP_JOIN_MS', 300_000, 500, 30 * 60_000);
  const goneMs = num('IL_MCP_GONE_MS', 60_000, 500, 30 * 60_000);
  const turnMs = num('IL_TURN_TIMEOUT_MS', 120_000, 1000, 30 * 60_000);

  const rawSecret = (process.env.IL_SECRET ?? '').trim();
  if (rawSecret && rawSecret.length < 32) throw new Error('IL_SECRET deve ter pelo menos 32 caracteres.');

  return {
    port,
    host: process.env.HOST ?? (production ? '0.0.0.0' : '127.0.0.1'),
    production,
    dataDir: path.resolve(cwd, process.env.IL_DATA_DIR ?? 'data'),
    contentDir: path.resolve(cwd, process.env.IL_CONTENT_DIR ?? 'content'),
    assetsDir: path.resolve(cwd, process.env.IL_ASSETS_DIR ?? 'assets'),
    webDir: path.resolve(cwd, process.env.IL_WEB_DIR ?? 'out/web'),
    voiceAssetsDir: path.resolve(cwd, process.env.IL_VOICE_ASSETS_DIR ?? 'models/voice-assets'),
    publicUrl,
    login: loginUrl ? { url: loginUrl, internalUrl: loginInternalUrl || loginUrl } : null,
    database: databaseUrl ? { url: databaseUrl } : null,
    s3: s3Set === 4 ? s3 : null,
    seedAdmin: seedEmail ? { email: seedEmail, name: (process.env.SEED_ADMIN_NAME ?? '').trim() || seedEmail } : null,
    devAuth,
    testUsers,
    // Postgres + S3 configurados: é lá que os dados ficam, também com o login de desenvolvimento.
    storage: databaseUrl && s3Set === 4 ? 'postgres' : 'local',
    access: {
      recheckMs: num('IL_AUTH_RECHECK_MS', 120_000, 200, 60 * 60_000),
    },
    rate: {
      authFails: num('IL_RATE_AUTH_FAILS', 40, 1, 1_000_000),
      authFailsWindowMs: num('IL_RATE_AUTH_WINDOW_MS', 5 * 60_000, 100, 24 * 60 * 60_000),
      tokens: num('IL_RATE_TOKENS', 6, 1, 1_000_000),
      tokensWindowMs: num('IL_RATE_TOKENS_WINDOW_MS', 10 * 60_000, 100, 24 * 60 * 60_000),
    },
    trustProxy: process.env.IL_TRUST_PROXY === undefined || process.env.IL_TRUST_PROXY === '' ? production : process.env.IL_TRUST_PROXY === '1',
    secret: rawSecret ? Buffer.from(rawSecret, 'utf8') : randomBytes(32),
    secretFromEnv: Boolean(rawSecret),
    mediaUrlTtlMs: num('IL_MEDIA_URL_TTL_MS', 2 * 60 * 60_000, 1000, 24 * 60 * 60_000),
    voice: {
      whisperBin: (process.env.IL_WHISPER_BIN ?? '').trim() || 'whisper-server',
      whisperModel: path.resolve(cwd, process.env.IL_WHISPER_MODEL ?? 'models/whisper/ggml-large-v3-turbo-q5_0.bin'),
      whisperThreads: num('IL_WHISPER_THREADS', Math.min(4, os.availableParallelism()), 1, 64),
      whisperAudioCtx: num('IL_WHISPER_AUDIO_CTX', 768, 0, 1500),
      kokoroDir: path.resolve(cwd, process.env.IL_KOKORO_DIR ?? 'models/kokoro'),
      maxSttQueue: num('IL_STT_MAX_QUEUE', 8, 1, 100),
      maxTtsQueue: num('IL_TTS_MAX_QUEUE', 24, 1, 500),
    },
    recording: {
      endGraceMs: num('IL_REC_END_MS', 45_000, 500, 10 * 60_000),
      goneMs: num('IL_REC_GONE_MS', 90_000, 500, 60 * 60_000),
      limitGraceMs: num('IL_REC_LIMIT_GRACE_MS', 60_000, 0, 10 * 60_000),
      minuteMs: num('IL_TEST_REC_MINUTE_MS', 60_000, 10, 60_000),
    },
    mcp: { pollMs, joinMs, goneMs, turnMs },
  };
}
