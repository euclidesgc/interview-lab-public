// Onde ficam os dados de cada usuário.
//
// A interface `Storage` tem duas versões: `LocalStorage` (aqui; desenvolvimento e testes sem banco) e
// `PostgresStorage` (postgres/storage.ts: Postgres + S3; produção e sempre que DATABASE_URL e as
// variáveis S3_* estão definidas). A versão em disco guarda em IL_DATA_DIR:
//   users/<userId>/profile.json             perfil do aluno
//   users/<userId>/settings.json            preferências do aluno (gravar a chamada em vídeo)
//   users/<userId>/documents/<kind>.json     CV e LinkedIn em Markdown (kind: cv | linkedin)
//   users/<userId>/sessions/<data>/...       session.json (motor), gravacao.webm, legendas.vtt,
//                                            transcricao.md e gravacao.json (gravação)
//   connector-tokens.json                    hash sha256 do token do conector → usuário
//   system-settings.json                     configuração do sistema (limite de duração do vídeo)
//   level-profiles.json                      perfis de nível de inglês que o admin ajustou (A1..C2)
//   content.json                             temas, pacotes de nível, bibliotecas e empresas de prática
// O userId vem sempre do login (nunca da URL ou do corpo) e passa por uma regex estrita; nenhum
// caminho vem do cliente.
//
// Sessões: "finaliza localmente, depois persiste". O motor e a gravação escrevem numa pasta de
// trabalho local (`sessionsDir`); quando os arquivos ficam prontos, `persistSession` os entrega ao
// armazenamento final. No disco a pasta de trabalho já é o lugar final (persistir não faz nada); no
// Postgres + S3 os arquivos sobem para o bucket, a pasta local é apagada e as leituras (`listSessions`,
// `openSessionFile`, `readSessionFile`) passam a vir de lá.

import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { DEFAULT_SYSTEM_SETTINGS, RECORDING_MAX_MINUTES, validRecordingMaxMinutes } from '../shared/systemSettings';
import { CEFR_LEVELS, DEFAULT_ENGLISH_LEVEL, isCefrLevel, validateLevelProfile, type CefrLevel, type EnglishLevelProfile } from '../shared/levelProfiles';
import type { ProfileGetResult, StudentDocument, StudentDocumentKind, StudentProfile, SystemSettings, UserSettings } from '../shared/types';
import { readStoredDocument, STUDENT_DOCUMENT_KINDS, validateStudentDocument } from '../shared/studentDocuments';
import {
  THEME_ID_RE,
  validateCompany,
  validateGrammarPoint,
  validateLevelPack,
  validateSurvivalPhrase,
  validateTheme,
  type GrammarPoint,
  type PracticeCompany,
  type SurvivalPhrase,
  type Theme,
  type ThemeBundle,
  type ThemeLevelPack,
  type ThemeLibraries,
} from '../shared/themes';
import { validateProfile } from '../core/profile';
import { USER_ID_RE } from './auth';
import { LocalContentImports, type ContentImportStore } from './contentImportStore';
import { LocalJobTargets, type JobTargetStore } from './jobTargetStore';
import { planThemeSeed, planWrites } from './themeSeedPlan';

/**
 * O armazenamento (banco ou servidor de arquivos) não respondeu ou recusou o pedido. As rotas
 * respondem 503 com um aviso genérico; a mensagem fica só no log.
 */
export class StorageError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'StorageError';
  }
}

export interface TokenInfo {
  createdAt: string;
}

/** Preferências de quem nunca mexeu nelas: a gravação em vídeo vem desligada e o nível é o padrão (A1). */
export const DEFAULT_SETTINGS: Readonly<UserSettings> = Object.freeze({ recordVideo: false, englishLevel: DEFAULT_ENGLISH_LEVEL });

/**
 * Confere as preferências mandadas pela interface: um objeto com `recordVideo` booleano e, se vier,
 * `englishLevel` (A1..C2); nada além disso é guardado. Sem `englishLevel` vale o de `current` (o
 * guardado: a tela antiga só manda `recordVideo`; um settings.json antigo lê o padrão). Lança com
 * mensagem pt-BR se o formato for outro.
 */
export function validateSettings(data: unknown, current: Readonly<UserSettings> = DEFAULT_SETTINGS): UserSettings {
  const d = data as { recordVideo?: unknown; englishLevel?: unknown } | null;
  if (!d || typeof d !== 'object' || Array.isArray(d) || typeof d.recordVideo !== 'boolean') {
    throw new Error('Configurações inválidas: "recordVideo" deve ser true ou false.');
  }
  if (d.englishLevel !== undefined && !isCefrLevel(d.englishLevel)) {
    throw new Error(`Configurações inválidas: "englishLevel" deve ser um de: ${CEFR_LEVELS.join(', ')}.`);
  }
  return { recordVideo: d.recordVideo, englishLevel: d.englishLevel ?? current.englishLevel };
}

/** Level profiles sorted A1..C2. */
export function sortLevelProfiles(list: EnglishLevelProfile[]): EnglishLevelProfile[] {
  return [...list].sort((a, b) => CEFR_LEVELS.indexOf(a.level) - CEFR_LEVELS.indexOf(b.level));
}

/**
 * Confere a configuração do sistema mandada pela interface: um objeto com `recordingMaxMinutes`
 * inteiro dentro da faixa aceita, e nada além disso é guardado. Lança com mensagem pt-BR se o formato
 * for outro.
 */
export function validateSystemSettings(data: unknown): SystemSettings {
  const d = data as { recordingMaxMinutes?: unknown } | null;
  if (!d || typeof d !== 'object' || Array.isArray(d) || !validRecordingMaxMinutes(d.recordingMaxMinutes)) {
    throw new Error(
      `Configuração inválida: "recordingMaxMinutes" deve ser um número inteiro de ${RECORDING_MAX_MINUTES.min} a ${RECORDING_MAX_MINUTES.max}.`,
    );
  }
  return { recordingMaxMinutes: d.recordingMaxMinutes };
}

/** Únicos arquivos de uma sessão que o servidor lê de volta. */
export const SESSION_FILES = ['session.json', 'gravacao.webm', 'legendas.vtt', 'transcricao.md', 'gravacao.json'] as const;
export type SessionFileName = (typeof SESSION_FILES)[number];
/** Nome da pasta de uma sessão (carimbo de data, às vezes com sufixo). */
export const SESSION_FOLDER_RE = /^[0-9A-Za-z-]{1,100}$/;

/**
 * Uma sessão guardada, em resumo: a pasta e os campos que a lista "Minhas entrevistas" usa (nunca as
 * anotações do motor). O conteúdo inteiro de session.json e gravacao.json sai por `readSessionFile`.
 */
export interface StoredSession {
  folder: string;
  /**
   * Do session.json: sessionId, roteiroId, roteiroTitle, startedAt, endedAt, endReason, studentTurns
   * (null se ele não existe, ex.: gravação de teste sem entrevista).
   */
  session: Record<string, unknown> | null;
  /** Do gravacao.json: sessionId, hasVideo (só se o vídeo ainda pode ser lido), durationMs, title, startedAt (null sem gravação). */
  recording: Record<string, unknown> | null;
  /** Aviso pt-BR sobre o armazenamento desta sessão (ex.: o vídeo ainda não foi enviado), ou null. */
  note?: string | null;
}

/** Resultado de `persistSession`. */
export interface PersistResult {
  /** Aviso pt-BR para o aluno (ex.: o vídeo ainda não foi enviado ao armazenamento), ou null. */
  note: string | null;
}

/** Arquivo aberto para leitura em pedaços (o vídeo, com Range). */
export interface SessionFileHandle {
  size: number;
  /** Bytes [start, end] (inclusive). */
  stream(start: number, end: number): Readable;
}

/** The built-in content the boot seed offers: the YAML files, converted (src/server/themeContent.ts). */
export interface ThemeSeed {
  bundles: ThemeBundle[];
  libraries: ThemeLibraries;
}

/** What one boot seed wrote (src/server/themeSeedPlan.ts). */
export interface ThemeSeedResult {
  /** The storage had no theme and no offered record: the whole seed was written. */
  firstBoot: boolean;
  /** Ids of the themes inserted, in seed order. */
  themeIds: string[];
  grammarPoints: number;
  survivalPhrases: number;
  companies: number;
}

/** Companies: the default one first, then by name. */
export function sortCompanies(list: PracticeCompany[]): PracticeCompany[] {
  return [...list].sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export interface Storage {
  /** Imported texts waiting for (or holding) the agent's JSON draft (src/server/contentImportStore.ts). */
  readonly contentImports: ContentImportStore;
  /** The student's job targets (S9). */
  readonly jobTargets: JobTargetStore;
  getProfile(userId: string): Promise<ProfileGetResult>;
  /** Valida e grava. Rejeita com mensagem pt-BR se o formato for inválido. */
  saveProfile(userId: string, data: unknown): Promise<StudentProfile>;
  // Student documents (CV and LinkedIn as Markdown). Personal data: never logged.
  /** The saved document of this kind, or null (none, an unknown kind, or an unreadable record). */
  getStudentDocument(userId: string, kind: StudentDocumentKind): Promise<StudentDocument | null>;
  /** Validates (`validateStudentDocument`) and saves (one per kind). Rejects with a pt-BR message if invalid. */
  saveStudentDocument(userId: string, kind: StudentDocumentKind, data: unknown): Promise<StudentDocument>;
  /** Deletes it. Resolves false if there was none. */
  deleteStudentDocument(userId: string, kind: StudentDocumentKind): Promise<boolean>;
  /** Preferências do aluno. Quem nunca gravou nenhuma (ou tem um registro ilegível) recebe o padrão: tudo desligado. */
  getSettings(userId: string): Promise<UserSettings>;
  /** Valida (`validateSettings`) e grava. Rejeita com mensagem pt-BR se o formato for inválido. */
  saveSettings(userId: string, data: unknown): Promise<UserSettings>;
  /**
   * Configuração do sistema (uma só, para todos). Sem registro, ou com um registro ilegível, vale o
   * padrão (`DEFAULT_SYSTEM_SETTINGS`).
   */
  getSystemSettings(): Promise<SystemSettings>;
  /**
   * Valida (`validateSystemSettings`) e grava, anotando quem mudou. Rejeita com mensagem pt-BR se o
   * formato for inválido. Quem pode chamar (só o admin) é a rota que decide.
   */
  saveSystemSettings(data: unknown, byUserId: string): Promise<SystemSettings>;
  /** Level profiles the admin changed (overrides only, by level A1..C2). A level absent here uses the default. */
  listLevelProfiles(): Promise<EnglishLevelProfile[]>;
  /** Validates (`validateLevelProfile`) and upserts the override of `data.level`, noting who changed it. */
  saveLevelProfile(data: unknown, byUserId: string): Promise<EnglishLevelProfile>;
  /** Removes the override of `level` (back to the default). Returns true if there was one. */
  deleteLevelProfile(level: CefrLevel): Promise<boolean>;
  /** Pasta local onde o motor grava as sessões deste usuário (criada se faltar). */
  sessionsDir(userId: string): string;
  /**
   * Arquivos prontos de uma sessão (nomes dentro de `sessionDir`, a pasta de trabalho): entrega ao
   * armazenamento final. Idempotente (pode vir mais de uma vez com o mesmo arquivo atualizado).
   * `final`: ninguém mais vai escrever nessa pasta (a entrevista e a gravação terminaram), então o
   * armazenamento pode apagar a cópia local do que guardou.
   */
  persistSession(userId: string, sessionDir: string, files: SessionFileName[], opts?: { final?: boolean }): Promise<PersistResult>;
  /** Sessões do usuário, as mais recentes primeiro. */
  listSessions(userId: string): Promise<StoredSession[]>;
  /** A sessão com esse id (do session.json ou, numa gravação de teste, do gravacao.json), só se for deste usuário. */
  findSession(userId: string, sessionId: string): Promise<StoredSession | null>;
  /** Conteúdo de um arquivo pequeno (texto/JSON) de uma sessão, ou null. */
  readSessionFile(userId: string, folder: string, name: SessionFileName): Promise<Buffer | null>;
  /** Abre um arquivo de uma sessão para leitura com Range, ou null. */
  openSessionFile(userId: string, folder: string, name: SessionFileName): Promise<SessionFileHandle | null>;
  getConnectorToken(userId: string): Promise<TokenInfo | null>;
  /** Troca o token do usuário (o anterior deixa de valer). Guarda só o hash. */
  setConnectorToken(userId: string, tokenHash: string): Promise<TokenInfo>;
  findUserByTokenHash(tokenHash: string): Promise<string | null>;

  // Interview themes and their content (global). Every write validates (src/shared/themes.ts) and
  // rejects with a pt-BR message; who may write (the admin, stage S4) is the route's call.
  /** All themes (drafts too), by id. */
  listThemes(): Promise<Theme[]>;
  /** The theme with this id (not an alias), or null. */
  getTheme(id: string): Promise<Theme | null>;
  /** The snapshot of a published version, or null. */
  getThemeVersion(id: string, version: number): Promise<Theme | null>;
  /** Creates or replaces the theme. A published theme also keeps a snapshot of its version (first write wins). */
  saveTheme(data: unknown, byUserId: string | null): Promise<Theme>;
  /** The theme's level packs, lowest level first. */
  listLevelPacks(themeId: string): Promise<ThemeLevelPack[]>;
  /** Creates or replaces the pack of (themeId, level); the theme must exist and the ids must match it. */
  saveLevelPack(data: unknown): Promise<ThemeLevelPack>;
  /** Deletes the theme with its published versions and level packs. Resolves false if there was none. */
  deleteTheme(id: string): Promise<boolean>;
  /** Deletes the pack of (themeId, level). Resolves false if there was none. */
  deleteLevelPack(themeId: string, level: string): Promise<boolean>;
  /** Grammar library, in its order (new entries go to the end). */
  listGrammarPoints(): Promise<GrammarPoint[]>;
  saveGrammarPoint(data: unknown): Promise<GrammarPoint>;
  /** Survival kit library, in its order (new entries go to the end). */
  listSurvivalPhrases(): Promise<SurvivalPhrase[]>;
  saveSurvivalPhrase(data: unknown): Promise<SurvivalPhrase>;
  /** Practice companies, the default first (`sortCompanies`). */
  listCompanies(): Promise<PracticeCompany[]>;
  /** Creates or replaces a company; a new default takes the place of the old one. */
  saveCompany(data: unknown): Promise<PracticeCompany>;
  /**
   * Adds the built-in content this storage does not have yet (`planThemeSeed`, the rule is in
   * src/server/themeContent.ts) and records the built-in theme ids as offered; never changes what
   * exists. All or nothing; safe when two servers boot at once.
   */
  seedThemeContent(seed: ThemeSeed): Promise<ThemeSeedResult>;
}

/** content.json of the disk version. */
interface ContentFile {
  version: 1;
  themes: { theme: Theme; updatedBy: string | null; updatedAt: string }[];
  versions: { themeId: string; version: number; snapshot: Theme; publishedAt: string }[];
  packs: ThemeLevelPack[];
  grammarPoints: GrammarPoint[];
  survivalPhrases: SurvivalPhrase[];
  companies: PracticeCompany[];
  /** Built-in theme ids already offered by the boot seed (absent in files written before it existed). */
  offeredThemeIds?: string[];
}

const emptyContent = (): ContentFile => ({ version: 1, themes: [], versions: [], packs: [], grammarPoints: [], survivalPhrases: [], companies: [] });

/** Upsert by id, keeping the position of an entry that exists (new ones go to the end). */
function upsertById<T extends { id: string }>(list: T[], item: T): T[] {
  const i = list.findIndex((x) => x.id === item.id);
  if (i < 0) return [...list, item];
  const out = [...list];
  out[i] = item;
  return out;
}

interface TokenFile {
  version: 1;
  /** hash → dono */
  tokens: Record<string, { userId: string; createdAt: string }>;
}

function writeAtomic(file: string, data: string) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, data, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, file);
}

export class LocalStorage implements Storage {
  private readonly usersDir: string;
  private readonly tokensFile: string;
  private readonly systemFile: string;
  private readonly levelProfilesFile: string;
  private tokens: TokenFile | null = null;

  private readonly contentFile: string;
  readonly contentImports: ContentImportStore;
  readonly jobTargets: JobTargetStore;

  constructor(dataDir: string) {
    this.contentImports = new LocalContentImports(dataDir);
    this.jobTargets = new LocalJobTargets(dataDir, (u) => this.userDir(u));
    this.contentFile = path.join(dataDir, 'content.json');
    this.usersDir = path.join(dataDir, 'users');
    this.tokensFile = path.join(dataDir, 'connector-tokens.json');
    this.systemFile = path.join(dataDir, 'system-settings.json');
    this.levelProfilesFile = path.join(dataDir, 'level-profiles.json');
    mkdirSync(this.usersDir, { recursive: true });
  }

  /** Pasta do usuário. Lança se o id não passar na regex ou escapar da pasta de dados. */
  userDir(userId: string): string {
    if (typeof userId !== 'string' || !USER_ID_RE.test(userId) || userId === '.' || userId === '..') {
      throw new Error('Usuário inválido.');
    }
    const dir = path.resolve(this.usersDir, userId);
    if (path.dirname(dir) !== this.usersDir) throw new Error('Usuário inválido.');
    return dir;
  }

  async getProfile(userId: string): Promise<ProfileGetResult> {
    const file = path.join(this.userDir(userId), 'profile.json');
    if (!existsSync(file)) return { exists: false, profile: null };
    try {
      return { exists: true, profile: validateProfile(JSON.parse(readFileSync(file, 'utf8'))) };
    } catch (e) {
      const why = e instanceof SyntaxError ? 'arquivo corrompido.' : (e as Error).message;
      return { exists: true, profile: null, error: `Não foi possível ler o perfil: ${why}` };
    }
  }

  async saveProfile(userId: string, data: unknown): Promise<StudentProfile> {
    const profile = validateProfile(data);
    writeAtomic(path.join(this.userDir(userId), 'profile.json'), JSON.stringify(profile, null, 2));
    return profile;
  }

  /** File of a document. The name comes from the allowlist, never from the caller's string. */
  private documentFile(userId: string, kind: StudentDocumentKind): string | null {
    const known = STUDENT_DOCUMENT_KINDS.find((k) => k === kind);
    return known ? path.join(this.userDir(userId), 'documents', `${known}.json`) : null;
  }

  async getStudentDocument(userId: string, kind: StudentDocumentKind): Promise<StudentDocument | null> {
    const file = this.documentFile(userId, kind);
    if (!file || !existsSync(file)) return null;
    try {
      return readStoredDocument(kind, JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>);
    } catch {
      // Corrupted or in another format: treated as absent (the next save replaces it). No content in the log.
      console.log(`[dados] documento "${kind}" de ${userId} ilegível; tratado como ausente`);
      return null;
    }
  }

  async saveStudentDocument(userId: string, kind: StudentDocumentKind, data: unknown): Promise<StudentDocument> {
    const doc = validateStudentDocument(kind, data);
    writeAtomic(this.documentFile(userId, doc.kind)!, JSON.stringify(doc, null, 2));
    return doc;
  }

  async deleteStudentDocument(userId: string, kind: StudentDocumentKind): Promise<boolean> {
    const file = this.documentFile(userId, kind);
    if (!file || !existsSync(file)) return false;
    unlinkSync(file);
    return true;
  }

  async getSettings(userId: string): Promise<UserSettings> {
    const file = path.join(this.userDir(userId), 'settings.json');
    try {
      return validateSettings(JSON.parse(readFileSync(file, 'utf8')));
    } catch {
      // Sem arquivo, corrompido ou em outro formato: o padrão (nada é gravado em vídeo).
      return { ...DEFAULT_SETTINGS };
    }
  }

  async saveSettings(userId: string, data: unknown): Promise<UserSettings> {
    // Sem `englishLevel` no pedido, o nível guardado continua.
    const settings = validateSettings(data, await this.getSettings(userId));
    writeAtomic(path.join(this.userDir(userId), 'settings.json'), JSON.stringify(settings, null, 2));
    return settings;
  }

  async getSystemSettings(): Promise<SystemSettings> {
    try {
      return validateSystemSettings(JSON.parse(readFileSync(this.systemFile, 'utf8')));
    } catch {
      // Sem arquivo, corrompido ou fora da faixa: o padrão.
      return { ...DEFAULT_SYSTEM_SETTINGS };
    }
  }

  async saveSystemSettings(data: unknown, byUserId: string): Promise<SystemSettings> {
    const settings = validateSystemSettings(data);
    this.userDir(byUserId);
    writeAtomic(this.systemFile, JSON.stringify({ ...settings, updatedAt: new Date().toISOString(), updatedBy: byUserId }, null, 2));
    return settings;
  }

  // level-profiles.json: { version: 1, profiles: { <level>: { profile, updatedBy, updatedAt } } }.
  // Unreadable entries (or file) are ignored: the level falls back to its default.

  private readLevelProfiles(): Record<string, { profile: unknown; updatedBy: string; updatedAt: string }> {
    try {
      const f = JSON.parse(readFileSync(this.levelProfilesFile, 'utf8')) as { version?: unknown; profiles?: unknown } | null;
      if (!f || f.version !== 1 || !f.profiles || typeof f.profiles !== 'object' || Array.isArray(f.profiles)) return {};
      return f.profiles as Record<string, { profile: unknown; updatedBy: string; updatedAt: string }>;
    } catch {
      return {};
    }
  }

  async listLevelProfiles(): Promise<EnglishLevelProfile[]> {
    const out: EnglishLevelProfile[] = [];
    for (const [level, rec] of Object.entries(this.readLevelProfiles())) {
      try {
        const p = validateLevelProfile(rec?.profile);
        if (p.level === level) out.push(p);
      } catch {
        // ilegível: vale o padrão do nível
      }
    }
    return sortLevelProfiles(out);
  }

  async saveLevelProfile(data: unknown, byUserId: string): Promise<EnglishLevelProfile> {
    const profile = validateLevelProfile(data);
    this.userDir(byUserId);
    const profiles = this.readLevelProfiles();
    profiles[profile.level] = { profile, updatedBy: byUserId, updatedAt: new Date().toISOString() };
    writeAtomic(this.levelProfilesFile, JSON.stringify({ version: 1, profiles }, null, 2));
    return profile;
  }

  async deleteLevelProfile(level: CefrLevel): Promise<boolean> {
    if (!isCefrLevel(level)) return false;
    const profiles = this.readLevelProfiles();
    if (!Object.hasOwn(profiles, level)) return false;
    delete profiles[level];
    writeAtomic(this.levelProfilesFile, JSON.stringify({ version: 1, profiles }, null, 2));
    return true;
  }

  sessionsDir(userId: string): string {
    const dir = path.join(this.userDir(userId), 'sessions');
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  async persistSession(): Promise<PersistResult> {
    // No disco a pasta de trabalho já é o lugar final.
    return { note: null };
  }

  /** Caminho real de um arquivo de sessão, conferido: sem symlink nem nada fora de <sessões>/<pasta>/<nome>. */
  private sessionFile(userId: string, folder: string, name: SessionFileName): string | null {
    if (!SESSION_FOLDER_RE.test(folder) || !SESSION_FILES.includes(name)) return null;
    try {
      const root = realpathSync(this.sessionsDir(userId));
      const file = realpathSync(path.join(root, folder, name));
      if (path.relative(root, file) !== path.join(folder, name)) return null;
      return statSync(file).isFile() ? file : null;
    } catch {
      return null;
    }
  }

  private readJsonFile(userId: string, folder: string, name: SessionFileName): Record<string, unknown> | null {
    const file = this.sessionFile(userId, folder, name);
    if (!file) return null;
    try {
      const v = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }

  async listSessions(userId: string): Promise<StoredSession[]> {
    let names: string[];
    try {
      names = readdirSync(this.sessionsDir(userId)).filter((n) => SESSION_FOLDER_RE.test(n));
    } catch {
      return [];
    }
    const out: StoredSession[] = [];
    for (const folder of names.sort().reverse()) {
      const session = this.readJsonFile(userId, folder, 'session.json');
      const recording = this.readJsonFile(userId, folder, 'gravacao.json');
      if (session || recording) out.push({ folder, session, recording });
    }
    return out;
  }

  async findSession(userId: string, sessionId: string): Promise<StoredSession | null> {
    if (!/^[0-9a-f-]{36}$/.test(sessionId)) return null;
    for (const s of await this.listSessions(userId)) {
      if (s.session?.sessionId === sessionId || (!s.session && s.recording?.sessionId === sessionId)) return s;
    }
    return null;
  }

  async readSessionFile(userId: string, folder: string, name: SessionFileName): Promise<Buffer | null> {
    const file = this.sessionFile(userId, folder, name);
    return file ? readFile(file).catch(() => null) : null;
  }

  async openSessionFile(userId: string, folder: string, name: SessionFileName): Promise<SessionFileHandle | null> {
    const file = this.sessionFile(userId, folder, name);
    if (!file) return null;
    const size = statSync(file).size;
    return { size, stream: (start, end) => createReadStream(file, { start, end }) };
  }

  private loadTokens(): TokenFile {
    if (this.tokens) return this.tokens;
    try {
      const t = JSON.parse(readFileSync(this.tokensFile, 'utf8')) as TokenFile;
      this.tokens = t && t.version === 1 && t.tokens && typeof t.tokens === 'object' ? t : { version: 1, tokens: {} };
    } catch {
      this.tokens = { version: 1, tokens: {} };
    }
    return this.tokens;
  }

  async getConnectorToken(userId: string): Promise<TokenInfo | null> {
    this.userDir(userId);
    for (const v of Object.values(this.loadTokens().tokens)) if (v.userId === userId) return { createdAt: v.createdAt };
    return null;
  }

  async setConnectorToken(userId: string, tokenHash: string): Promise<TokenInfo> {
    this.userDir(userId);
    if (!/^[a-f0-9]{64}$/.test(tokenHash)) throw new Error('Hash de token inválido.');
    const t = this.loadTokens();
    for (const [h, v] of Object.entries(t.tokens)) if (v.userId === userId) delete t.tokens[h];
    const createdAt = new Date().toISOString();
    t.tokens[tokenHash] = { userId, createdAt };
    writeAtomic(this.tokensFile, JSON.stringify(t, null, 2));
    return { createdAt };
  }

  async findUserByTokenHash(tokenHash: string): Promise<string | null> {
    const v = Object.hasOwn(this.loadTokens().tokens, tokenHash) ? this.loadTokens().tokens[tokenHash] : undefined;
    return v && USER_ID_RE.test(v.userId) ? v.userId : null;
  }

  // ---------------------------------------------------------------------------
  // Themes (content.json). Each method reads, changes and writes with no await in between, so two
  // requests never interleave.

  private readContent(): ContentFile {
    let raw: string;
    try {
      raw = readFileSync(this.contentFile, 'utf8');
    } catch {
      return emptyContent();
    }
    try {
      const c = JSON.parse(raw) as Partial<ContentFile> | null;
      if (!c || c.version !== 1) throw new Error('versão desconhecida');
      return { ...emptyContent(), ...c } as ContentFile;
    } catch (e) {
      throw new StorageError(`O arquivo de conteúdo (temas) está ilegível: ${(e as Error).message}.`, { cause: e });
    }
  }

  private writeContent(c: ContentFile) {
    writeAtomic(this.contentFile, JSON.stringify(c, null, 2));
  }

  async listThemes(): Promise<Theme[]> {
    return this.readContent()
      .themes.map((t) => validateTheme(t.theme))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  async getTheme(id: string): Promise<Theme | null> {
    if (typeof id !== 'string' || !THEME_ID_RE.test(id)) return null;
    const t = this.readContent().themes.find((x) => x.theme.id === id);
    return t ? validateTheme(t.theme) : null;
  }

  async getThemeVersion(id: string, version: number): Promise<Theme | null> {
    if (typeof id !== 'string' || !THEME_ID_RE.test(id) || !Number.isInteger(version)) return null;
    const v = this.readContent().versions.find((x) => x.themeId === id && x.version === version);
    return v ? validateTheme(v.snapshot) : null;
  }

  async saveTheme(data: unknown, byUserId: string | null): Promise<Theme> {
    const theme = validateTheme(data);
    if (byUserId !== null) this.userDir(byUserId);
    const c = this.readContent();
    const now = new Date().toISOString();
    const i = c.themes.findIndex((x) => x.theme.id === theme.id);
    const rec = { theme, updatedBy: byUserId, updatedAt: now };
    if (i < 0) c.themes.push(rec);
    else c.themes[i] = rec;
    if (theme.status === 'published' && !c.versions.some((v) => v.themeId === theme.id && v.version === theme.version)) {
      c.versions.push({ themeId: theme.id, version: theme.version, snapshot: theme, publishedAt: now });
    }
    this.writeContent(c);
    return theme;
  }

  async listLevelPacks(themeId: string): Promise<ThemeLevelPack[]> {
    if (typeof themeId !== 'string' || !THEME_ID_RE.test(themeId)) return [];
    return this.readContent()
      .packs.filter((p) => p.themeId === themeId)
      .map((p) => validateLevelPack(p))
      .sort((a, b) => (a.level < b.level ? -1 : 1));
  }

  async saveLevelPack(data: unknown): Promise<ThemeLevelPack> {
    const themeId = (data as { themeId?: unknown } | null)?.themeId;
    const theme = typeof themeId === 'string' ? await this.getTheme(themeId) : null;
    if (!theme) throw new Error('Pacote de nível inválido: o tema não existe.');
    const pack = validateLevelPack(data, theme);
    const c = this.readContent();
    if (!c.themes.some((t) => t.theme.id === pack.themeId)) throw new Error('Pacote de nível inválido: o tema não existe.');
    const i = c.packs.findIndex((p) => p.themeId === pack.themeId && p.level === pack.level);
    if (i < 0) c.packs.push(pack);
    else c.packs[i] = pack;
    this.writeContent(c);
    return pack;
  }

  async deleteTheme(id: string): Promise<boolean> {
    if (typeof id !== 'string' || !THEME_ID_RE.test(id)) return false;
    const c = this.readContent();
    if (!c.themes.some((t) => t.theme.id === id)) return false;
    c.themes = c.themes.filter((t) => t.theme.id !== id);
    c.versions = c.versions.filter((v) => v.themeId !== id);
    c.packs = c.packs.filter((p) => p.themeId !== id);
    this.writeContent(c);
    return true;
  }

  async deleteLevelPack(themeId: string, level: string): Promise<boolean> {
    if (typeof themeId !== 'string' || !THEME_ID_RE.test(themeId)) return false;
    const c = this.readContent();
    const n = c.packs.length;
    c.packs = c.packs.filter((p) => !(p.themeId === themeId && p.level === level));
    if (c.packs.length === n) return false;
    this.writeContent(c);
    return true;
  }

  async listGrammarPoints(): Promise<GrammarPoint[]> {
    return this.readContent().grammarPoints.map((g) => validateGrammarPoint(g));
  }

  async saveGrammarPoint(data: unknown): Promise<GrammarPoint> {
    const g = validateGrammarPoint(data);
    const c = this.readContent();
    c.grammarPoints = upsertById(c.grammarPoints, g);
    this.writeContent(c);
    return g;
  }

  async listSurvivalPhrases(): Promise<SurvivalPhrase[]> {
    return this.readContent().survivalPhrases.map((x) => validateSurvivalPhrase(x));
  }

  async saveSurvivalPhrase(data: unknown): Promise<SurvivalPhrase> {
    const x = validateSurvivalPhrase(data);
    const c = this.readContent();
    c.survivalPhrases = upsertById(c.survivalPhrases, x);
    this.writeContent(c);
    return x;
  }

  async listCompanies(): Promise<PracticeCompany[]> {
    return sortCompanies(this.readContent().companies.map((x) => validateCompany(x)));
  }

  async saveCompany(data: unknown): Promise<PracticeCompany> {
    const company = validateCompany(data);
    const c = this.readContent();
    if (company.isDefault) c.companies = c.companies.map((x) => (x.isDefault && x.id !== company.id ? { ...x, isDefault: false } : x));
    c.companies = upsertById(c.companies, company);
    this.writeContent(c);
    return company;
  }

  async seedThemeContent(seed: ThemeSeed): Promise<ThemeSeedResult> {
    const c = this.readContent();
    const plan = planThemeSeed(seed, {
      themeIds: c.themes.map((t) => t.theme.id),
      grammarIds: c.grammarPoints.map((g) => g.id),
      phraseIds: c.survivalPhrases.map((x) => x.id),
      companyIds: c.companies.map((x) => x.id),
      hasDefaultCompany: c.companies.some((x) => x.isDefault),
      offeredThemeIds: c.offeredThemeIds ?? null,
    });
    const result: ThemeSeedResult = {
      firstBoot: plan.firstBoot,
      themeIds: plan.bundles.map((b) => b.theme.id),
      grammarPoints: plan.grammarPoints.length,
      survivalPhrases: plan.survivalPhrases.length,
      companies: plan.companies.length,
    };
    if (!planWrites(plan)) return result;
    // Validate everything first: all or nothing.
    const themes = plan.bundles.map((b) => validateTheme(b.theme));
    const packs = plan.bundles.flatMap((b, i) => b.packs.map((p) => validateLevelPack(p, themes[i])));
    const companies = plan.companies.map((x) => validateCompany(x));
    const grammar = plan.grammarPoints.map((g) => validateGrammarPoint(g));
    const phrases = plan.survivalPhrases.map((x) => validateSurvivalPhrase(x));
    const now = new Date().toISOString();
    this.writeContent({
      ...c,
      themes: [...c.themes, ...themes.map((theme) => ({ theme, updatedBy: null, updatedAt: now }))],
      versions: [
        ...c.versions,
        ...themes.filter((t) => t.status === 'published').map((t) => ({ themeId: t.id, version: t.version, snapshot: t, publishedAt: now })),
      ],
      packs: [...c.packs, ...packs],
      grammarPoints: [...c.grammarPoints, ...grammar],
      survivalPhrases: [...c.survivalPhrases, ...phrases],
      companies: [...c.companies, ...companies],
      offeredThemeIds: [...(c.offeredThemeIds ?? []), ...plan.newlyOffered],
    });
    return result;
  }
}
