// `Storage` no Postgres + S3: perfis, documentos do aluno (CV e LinkedIn em Markdown), preferências, a configuração do sistema, sessões e tokens do conector em tabelas; os arquivos das sessões
// num bucket privado (files.ts). Toda consulta filtra pelo usuário do login: nenhuma linha ou arquivo
// de outro usuário sai daqui, mesmo com um id de sessão ou uma pasta válidos de outro.
//
// Sessões: o motor e a gravação continuam escrevendo numa pasta de trabalho local
// (<IL_DATA_DIR>/work/users/<id>/sessions/<pasta>), como na versão em disco. Quando os arquivos ficam
// prontos, `persistSession` envia ao S3 o que mudou, grava a linha em `interview_sessions` e, se
// ninguém mais vai escrever na pasta (`final`), apaga a cópia local do que subiu.
// - As leituras olham primeiro a pasta local: enquanto o envio não termina, o relatório e o vídeo saem
//   dela; depois, do S3.
// - As chamadas de uma mesma pasta entram numa fila (o fim da entrevista e o fim da gravação chegam
//   separados, sem esperar um pelo outro).
// - Os arquivos pequenos sobem antes do vídeo, e o vídeo nunca derruba o resto: se o envio dele
//   falhar, a transcrição e a linha são gravadas mesmo assim (`video_status = local`) e o vídeo fica
//   na pasta local até a próxima subida.
// - Na subida, `sweep()` reenvia o que sobrou em disco (servidor desligado no meio de um envio).
// - Só existe vídeo numa pasta quando o aluno ligou a opção "Gravar a chamada em vídeo" (a decisão é
//   do servidor, no começo da chamada: recording.ts). Todo vídeo que existe é enviado.
// - Não há limite de tamanho por arquivo: o vídeo vai em stream, do tamanho que tiver. O que limita o
//   vídeo é a duração por chamada (configuração do sistema, aplicada em recording.ts).

import { existsSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { DEFAULT_SYSTEM_SETTINGS, validRecordingMaxMinutes } from '../../shared/systemSettings';
import type { ProfileGetResult, StudentDocument, StudentDocumentKind, StudentProfile, SystemSettings, UserSettings } from '../../shared/types';
import { isStudentDocumentKind, readStoredDocument, validateStudentDocument } from '../../shared/studentDocuments';
import { validateProfile } from '../../core/profile';
import { isCefrLevel, validateLevelProfile, type CefrLevel, type EnglishLevelProfile } from '../../shared/levelProfiles';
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
  type ThemeLevelPack,
} from '../../shared/themes';
import { USER_ID_RE } from '../auth';
import {
  DEFAULT_SETTINGS,
  LocalStorage,
  SESSION_FILES,
  SESSION_FOLDER_RE,
  sortCompanies,
  sortLevelProfiles,
  StorageError,
  type ThemeSeed,
  type ThemeSeedResult,
  type PersistResult,
  type SessionFileHandle,
  type SessionFileName,
  type Storage,
  type StoredSession,
  type TokenInfo,
  validateSettings,
  validateSystemSettings,
} from '../storage';
import { type Db, errorCode } from './db';
import { isTransient } from './errors';
import { describeS3Error, S3Files } from './files';
import type { ContentImportStore } from '../contentImportStore';
import { PgContentImports } from './contentImports';
import type { JobTargetStore } from '../jobTargetStore';
import { PgJobTargets } from './jobTargets';
import { planThemeSeed, planWrites } from '../themeSeedPlan';

const SESSION_ID_RE = /^[0-9a-f-]{36}$/;
const TOKEN_HASH_RE = /^[a-f0-9]{64}$/;
const MAX_SMALL_FILE = 32 * 1024 * 1024;
const MAX_LISTED = 1000;
const VIDEO: SessionFileName = 'gravacao.webm';
/** Lock key of the theme seed (any fixed integer of this system, not the migration one). */
const THEME_SEED_LOCK = 4_815_162_343;

const CONTENT_TYPE: Record<SessionFileName, string> = {
  'session.json': 'application/json',
  'gravacao.json': 'application/json',
  'legendas.vtt': 'text/vtt; charset=utf-8',
  'transcricao.md': 'text/markdown; charset=utf-8',
  'gravacao.webm': 'video/webm',
};
/** Ordem de envio: os pequenos primeiro, para a transcrição nunca depender do vídeo. */
const UPLOAD_ORDER: SessionFileName[] = ['session.json', 'gravacao.json', 'transcricao.md', 'legendas.vtt', 'gravacao.webm'];

type VideoStatus = 'none' | 'stored' | 'local';

/** Uma linha de `interview_sessions`, já com os tipos do JavaScript. */
interface SessionRow {
  id: string;
  userId: string;
  folder: string;
  roteiroId: string | null;
  roteiroTitle: string | null;
  startedAt: string | null;
  endedAt: string | null;
  endReason: string | null;
  studentTurns: number | null;
  durationMs: number | null;
  hasRecording: boolean;
  hasVideo: boolean;
  videoStatus: VideoStatus;
  videoBytes: number | null;
  /** Arquivos no S3: nome → tamanho. */
  storedFiles: Partial<Record<SessionFileName, number>>;
  /** O que o contexto da sessão usou (ids, versões, hashes; src/core/interview/context.ts). null = sessão antiga. */
  contextSnapshot: Record<string, unknown> | null;
}

interface DbSessionRow {
  id: string;
  user_id: string;
  folder: string;
  roteiro_id: string | null;
  roteiro_title: string | null;
  started_at: Date | null;
  ended_at: Date | null;
  end_reason: string | null;
  student_turns: number | null;
  /** bigint: o driver devolve como texto. */
  duration_ms: string | null;
  has_recording: boolean;
  has_video: boolean;
  video_status: string;
  video_bytes: string | null;
  stored_files: unknown;
  context_snapshot: unknown;
}

const SESSION_COLUMNS =
  'id, user_id, folder, roteiro_id, roteiro_title, started_at, ended_at, end_reason, student_turns, duration_ms, has_recording, has_video, video_status, video_bytes, stored_files, context_snapshot';

const mb = (bytes: number) => (bytes / 1048576).toFixed(1).replace('.', ',');
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null);
const big = (v: string | null): number | null => (v === null || !Number.isFinite(Number(v)) ? null : Number(v));
/** Data ISO (como o motor escreve) ou null se o texto não é uma data. */
const isoDate = (v: unknown): string | null => {
  const t = typeof v === 'string' && v ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};

function fromDb(r: DbSessionRow): SessionRow {
  const stored: Partial<Record<SessionFileName, number>> = {};
  if (r.stored_files && typeof r.stored_files === 'object' && !Array.isArray(r.stored_files)) {
    for (const name of SESSION_FILES) {
      const size = (r.stored_files as Record<string, unknown>)[name];
      if (typeof size === 'number' && Number.isFinite(size) && size >= 0) stored[name] = size;
    }
  }
  return {
    id: r.id,
    userId: r.user_id,
    folder: r.folder,
    roteiroId: r.roteiro_id,
    roteiroTitle: r.roteiro_title,
    startedAt: r.started_at ? r.started_at.toISOString() : null,
    endedAt: r.ended_at ? r.ended_at.toISOString() : null,
    endReason: r.end_reason,
    studentTurns: r.student_turns,
    durationMs: big(r.duration_ms),
    hasRecording: r.has_recording,
    hasVideo: r.has_video,
    videoStatus: r.video_status === 'stored' || r.video_status === 'local' ? r.video_status : 'none',
    videoBytes: big(r.video_bytes),
    storedFiles: stored,
    contextSnapshot: contextSnapshotOf(r.context_snapshot),
  };
}

/** Só as chaves conhecidas do snapshot do contexto (versão 1), e nada grande: o resto vira null. */
function contextSnapshotOf(v: unknown): Record<string, unknown> | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (o.version !== 1) return null;
  const keys = ['version', 'themes', 'level', 'levelProfileHash', 'candidateCardHash', 'companyId', 'jobTargetId', 'plan', 'tokens'];
  const out = Object.fromEntries(keys.filter((k) => k in o).map((k) => [k, o[k]]));
  return JSON.stringify(out).length <= 16_384 ? out : null;
}

function readJson(file: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Assinatura de um arquivo local (tamanho:mtime), para saber se ele mudou desde o envio. */
function signature(file: string): string | null {
  try {
    const st = statSync(file);
    return st.isFile() ? `${st.size}:${st.mtimeMs}` : null;
  } catch {
    return null;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface PostgresStorageOpts {
  db: Db;
  files: S3Files;
  dataDir: string;
  log?: (m: string) => void;
  /** Esperas entre as tentativas de um envio que falhou por causa passageira. */
  retryWaitsMs?: number[];
}

export class PostgresStorage implements Storage {
  private readonly db: Db;
  private readonly files: S3Files;
  /** Pasta de trabalho local, no mesmo formato da versão em disco. */
  private readonly work: LocalStorage;
  private readonly workDir: string;
  private readonly log: (m: string) => void;
  private readonly retryWaits: number[];
  private queues = new Map<string, Promise<PersistResult>>();
  /** O que já subiu de cada pasta nesta execução: nome → assinatura (tamanho:mtime) do arquivo enviado. */
  private uploaded = new Map<string, Map<SessionFileName, string>>();
  readonly contentImports: ContentImportStore;
  readonly jobTargets: JobTargetStore;

  constructor(o: PostgresStorageOpts) {
    this.db = o.db;
    this.contentImports = new PgContentImports(this.db, (u) => this.uid(u));
    this.jobTargets = new PgJobTargets(this.db, (u) => this.uid(u));
    this.files = o.files;
    this.workDir = path.join(o.dataDir, 'work');
    this.work = new LocalStorage(this.workDir);
    this.log = o.log ?? (() => {});
    this.retryWaits = o.retryWaitsMs ?? [2000, 8000];
  }

  /** Confere o id (lança "Usuário inválido."): ele filtra as consultas e entra na chave dos arquivos. */
  private uid(userId: string): string {
    this.work.userDir(userId);
    return userId;
  }

  // ---------------------------------------------------------------------------
  // Perfil

  async getProfile(userId: string): Promise<ProfileGetResult> {
    const { rows } = await this.db.query<{ data: unknown }>('ler o perfil', 'SELECT data FROM profiles WHERE user_id = $1', [this.uid(userId)]);
    if (!rows[0]) return { exists: false, profile: null };
    try {
      return { exists: true, profile: validateProfile(rows[0].data) };
    } catch (e) {
      return { exists: true, profile: null, error: `Não foi possível ler o perfil: ${(e as Error).message}` };
    }
  }

  async saveProfile(userId: string, data: unknown): Promise<StudentProfile> {
    const profile = validateProfile(data);
    await this.db.query(
      'gravar o perfil',
      `INSERT INTO profiles (user_id, data) VALUES ($1, $2::jsonb)
       ON CONFLICT (user_id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
      [this.uid(userId), JSON.stringify(profile)],
    );
    return profile;
  }

  // ---------------------------------------------------------------------------
  // Student documents (table student_documents, one row per user and kind). Personal data: the
  // queries carry the text only as a parameter, and errors log only the Postgres code.

  async getStudentDocument(userId: string, kind: StudentDocumentKind): Promise<StudentDocument | null> {
    const uid = this.uid(userId);
    if (!isStudentDocumentKind(kind)) return null;
    const { rows } = await this.db.query<{ markdown: string; source_name: string; updated_at: Date }>(
      'ler o documento do aluno',
      'SELECT markdown, source_name, updated_at FROM student_documents WHERE user_id = $1 AND kind = $2',
      [uid, kind],
    );
    const r = rows[0];
    return r ? readStoredDocument(kind, { markdown: r.markdown, sourceName: r.source_name, updatedAt: r.updated_at }) : null;
  }

  async saveStudentDocument(userId: string, kind: StudentDocumentKind, data: unknown): Promise<StudentDocument> {
    const doc = validateStudentDocument(kind, data);
    // updated_at is the one in `doc`, so what save returns is what the next read returns.
    await this.db.query(
      'gravar o documento do aluno',
      `INSERT INTO student_documents (user_id, kind, markdown, source_name, updated_at) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (user_id, kind) DO UPDATE
         SET markdown = EXCLUDED.markdown, source_name = EXCLUDED.source_name, updated_at = EXCLUDED.updated_at`,
      [this.uid(userId), doc.kind, doc.markdown, doc.sourceName, doc.updatedAt],
    );
    return doc;
  }

  async deleteStudentDocument(userId: string, kind: StudentDocumentKind): Promise<boolean> {
    const uid = this.uid(userId);
    if (!isStudentDocumentKind(kind)) return false;
    const r = await this.db.query('apagar o documento do aluno', 'DELETE FROM student_documents WHERE user_id = $1 AND kind = $2', [uid, kind]);
    return (r.rowCount ?? 0) > 0;
  }

  // ---------------------------------------------------------------------------
  // Preferências (uma linha por usuário; sem linha, o padrão)

  async getSettings(userId: string): Promise<UserSettings> {
    const { rows } = await this.db.query<{ record_video: boolean; english_level: string }>(
      'ler as preferências',
      'SELECT record_video, english_level FROM user_settings WHERE user_id = $1',
      [this.uid(userId)],
    );
    if (!rows[0]) return { ...DEFAULT_SETTINGS };
    const level = rows[0].english_level;
    return { recordVideo: rows[0].record_video === true, englishLevel: isCefrLevel(level) ? level : DEFAULT_SETTINGS.englishLevel };
  }

  async saveSettings(userId: string, data: unknown): Promise<UserSettings> {
    // Sem `englishLevel` no pedido, o nível guardado continua (COALESCE no banco, sem ler antes).
    validateSettings(data);
    const level = (data as { englishLevel?: unknown }).englishLevel;
    const { rows } = await this.db.query<{ record_video: boolean; english_level: string }>(
      'gravar as preferências',
      `INSERT INTO user_settings (user_id, record_video, english_level) VALUES ($1, $2, COALESCE($3, 'A1'))
       ON CONFLICT (user_id) DO UPDATE SET record_video = EXCLUDED.record_video,
         english_level = COALESCE($3, user_settings.english_level), updated_at = now()
       RETURNING record_video, english_level`,
      [this.uid(userId), (data as { recordVideo: boolean }).recordVideo, isCefrLevel(level) ? level : null],
    );
    const r = rows[0];
    return { recordVideo: r.record_video === true, englishLevel: isCefrLevel(r.english_level) ? r.english_level : DEFAULT_SETTINGS.englishLevel };
  }

  // ---------------------------------------------------------------------------
  // Configuração do sistema (uma linha só, criada pela migration; sem ela, o padrão)

  async getSystemSettings(): Promise<SystemSettings> {
    const { rows } = await this.db.query<{ recording_max_minutes: number }>(
      'ler a configuração do sistema',
      'SELECT recording_max_minutes FROM system_settings WHERE id',
    );
    const minutes = rows[0]?.recording_max_minutes;
    return validRecordingMaxMinutes(minutes) ? { recordingMaxMinutes: minutes } : { ...DEFAULT_SYSTEM_SETTINGS };
  }

  async saveSystemSettings(data: unknown, byUserId: string): Promise<SystemSettings> {
    const settings = validateSystemSettings(data);
    await this.db.query(
      'gravar a configuração do sistema',
      `INSERT INTO system_settings (id, recording_max_minutes, updated_by) VALUES (true, $1, $2)
       ON CONFLICT (id) DO UPDATE SET recording_max_minutes = EXCLUDED.recording_max_minutes, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [settings.recordingMaxMinutes, this.uid(byUserId)],
    );
    return settings;
  }

  // ---------------------------------------------------------------------------
  // English level profiles (overrides only; validated again on the way out, invalid rows skipped)

  async listLevelProfiles(): Promise<EnglishLevelProfile[]> {
    const { rows } = await this.db.query<{ level: string; data: unknown }>('ler os perfis de nível', 'SELECT level, data FROM english_level_profiles');
    const out: EnglishLevelProfile[] = [];
    for (const r of rows) {
      try {
        const p = validateLevelProfile(r.data);
        if (p.level === r.level) out.push(p);
      } catch {
        // ilegível: vale o padrão do nível
      }
    }
    return sortLevelProfiles(out);
  }

  async saveLevelProfile(data: unknown, byUserId: string): Promise<EnglishLevelProfile> {
    const profile = validateLevelProfile(data);
    await this.db.query(
      'gravar o perfil de nível',
      `INSERT INTO english_level_profiles (level, data, updated_by) VALUES ($1, $2::jsonb, $3)
       ON CONFLICT (level) DO UPDATE SET data = EXCLUDED.data, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [profile.level, JSON.stringify(profile), this.uid(byUserId)],
    );
    return profile;
  }

  async deleteLevelProfile(level: CefrLevel): Promise<boolean> {
    if (!isCefrLevel(level)) return false;
    const { rowCount } = await this.db.query('apagar o perfil de nível', 'DELETE FROM english_level_profiles WHERE level = $1', [level]);
    return (rowCount ?? 0) > 0;
  }

  // ---------------------------------------------------------------------------
  // Themes and their content (global tables). Rows are validated again on the way out.

  private themeFromRow(r: { core: unknown; status: string; version: number; id: string }): Theme {
    return validateTheme({ ...(r.core as object), id: r.id, status: r.status, version: r.version });
  }

  async listThemes(): Promise<Theme[]> {
    const { rows } = await this.db.query<{ id: string; status: string; version: number; core: unknown }>(
      'ler os temas',
      'SELECT id, status, version, core FROM interview_themes ORDER BY id COLLATE "C"',
    );
    return rows.map((r) => this.themeFromRow(r));
  }

  async getTheme(id: string): Promise<Theme | null> {
    if (typeof id !== 'string' || !THEME_ID_RE.test(id)) return null;
    const { rows } = await this.db.query<{ id: string; status: string; version: number; core: unknown }>(
      'ler o tema',
      'SELECT id, status, version, core FROM interview_themes WHERE id = $1',
      [id],
    );
    return rows[0] ? this.themeFromRow(rows[0]) : null;
  }

  async getThemeVersion(id: string, version: number): Promise<Theme | null> {
    if (typeof id !== 'string' || !THEME_ID_RE.test(id) || !Number.isInteger(version) || version < 1) return null;
    const { rows } = await this.db.query<{ snapshot: unknown }>(
      'ler a versão do tema',
      'SELECT snapshot FROM interview_theme_versions WHERE theme_id = $1 AND version = $2',
      [id, version],
    );
    return rows[0] ? validateTheme(rows[0].snapshot) : null;
  }

  async saveTheme(data: unknown, byUserId: string | null): Promise<Theme> {
    const theme = validateTheme(data);
    const by = byUserId === null ? null : this.uid(byUserId);
    await this.db.transaction('gravar o tema', async (q) => {
      await q(
        `INSERT INTO interview_themes (id, status, version, core, updated_by) VALUES ($1, $2, $3, $4::jsonb, $5)
         ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, version = EXCLUDED.version, core = EXCLUDED.core,
           updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [theme.id, theme.status, theme.version, JSON.stringify(theme), by],
      );
      if (theme.status === 'published') {
        await q('INSERT INTO interview_theme_versions (theme_id, version, snapshot) VALUES ($1, $2, $3::jsonb) ON CONFLICT DO NOTHING', [
          theme.id,
          theme.version,
          JSON.stringify(theme),
        ]);
      }
    });
    return theme;
  }

  async listLevelPacks(themeId: string): Promise<ThemeLevelPack[]> {
    if (typeof themeId !== 'string' || !THEME_ID_RE.test(themeId)) return [];
    const { rows } = await this.db.query<{ data: unknown }>(
      'ler os pacotes de nível',
      'SELECT data FROM theme_level_packs WHERE theme_id = $1 ORDER BY level',
      [themeId],
    );
    return rows.map((r) => validateLevelPack(r.data));
  }

  async saveLevelPack(data: unknown): Promise<ThemeLevelPack> {
    const themeId = (data as { themeId?: unknown } | null)?.themeId;
    const theme = typeof themeId === 'string' ? await this.getTheme(themeId) : null;
    if (!theme) throw new Error('Pacote de nível inválido: o tema não existe.');
    const pack = validateLevelPack(data, theme);
    await this.db.query(
      'gravar o pacote de nível',
      `INSERT INTO theme_level_packs (theme_id, level, data) VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (theme_id, level) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
      [pack.themeId, pack.level, JSON.stringify(pack)],
    );
    return pack;
  }

  async deleteTheme(id: string): Promise<boolean> {
    if (typeof id !== 'string' || !THEME_ID_RE.test(id)) return false;
    // Versions and level packs go with it (ON DELETE CASCADE).
    const { rowCount } = await this.db.query('apagar o tema', 'DELETE FROM interview_themes WHERE id = $1', [id]);
    return (rowCount ?? 0) > 0;
  }

  async deleteLevelPack(themeId: string, level: string): Promise<boolean> {
    if (typeof themeId !== 'string' || !THEME_ID_RE.test(themeId) || typeof level !== 'string') return false;
    const { rowCount } = await this.db.query('apagar o pacote de nível', 'DELETE FROM theme_level_packs WHERE theme_id = $1 AND level = $2', [themeId, level]);
    return (rowCount ?? 0) > 0;
  }

  async listGrammarPoints(): Promise<GrammarPoint[]> {
    const { rows } = await this.db.query<{ data: unknown }>('ler a biblioteca de gramática', 'SELECT data FROM grammar_points ORDER BY position, id');
    return rows.map((r) => validateGrammarPoint(r.data));
  }

  async saveGrammarPoint(data: unknown): Promise<GrammarPoint> {
    const g = validateGrammarPoint(data);
    await this.db.query(
      'gravar o ponto de gramática',
      `INSERT INTO grammar_points (id, position, data) VALUES ($1, (SELECT coalesce(max(position), 0) + 1 FROM grammar_points), $2::jsonb)
       ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
      [g.id, JSON.stringify(g)],
    );
    return g;
  }

  async listSurvivalPhrases(): Promise<SurvivalPhrase[]> {
    const { rows } = await this.db.query<{ data: unknown }>('ler o kit de sobrevivência', 'SELECT data FROM survival_phrases ORDER BY position, id');
    return rows.map((r) => validateSurvivalPhrase(r.data));
  }

  async saveSurvivalPhrase(data: unknown): Promise<SurvivalPhrase> {
    const x = validateSurvivalPhrase(data);
    await this.db.query(
      'gravar a expressão do kit',
      `INSERT INTO survival_phrases (id, position, data) VALUES ($1, (SELECT coalesce(max(position), 0) + 1 FROM survival_phrases), $2::jsonb)
       ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
      [x.id, JSON.stringify(x)],
    );
    return x;
  }

  async listCompanies(): Promise<PracticeCompany[]> {
    const { rows } = await this.db.query<{ id: string; name: string; sector: string; description: string; role: string; stack: string[]; team: string; is_default: boolean }>(
      'ler as empresas de prática',
      'SELECT id, name, sector, description, role, stack, team, is_default FROM practice_companies',
    );
    return sortCompanies(rows.map((r) => validateCompany({ ...r, isDefault: r.is_default })));
  }

  async saveCompany(data: unknown): Promise<PracticeCompany> {
    const c = validateCompany(data);
    await this.db.transaction('gravar a empresa de prática', async (q) => {
      if (c.isDefault) await q('UPDATE practice_companies SET is_default = false, updated_at = now() WHERE is_default AND id <> $1', [c.id]);
      await q(
        `INSERT INTO practice_companies (id, name, sector, description, role, stack, team, is_default) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, sector = EXCLUDED.sector, description = EXCLUDED.description, role = EXCLUDED.role,
           stack = EXCLUDED.stack, team = EXCLUDED.team, is_default = EXCLUDED.is_default, updated_at = now()`,
        [c.id, c.name, c.sector, c.description, c.role, c.stack, c.team, c.isDefault],
      );
    });
    return c;
  }

  async seedThemeContent(seed: ThemeSeed): Promise<ThemeSeedResult> {
    // Validate everything first; then one transaction, under a lock, that reads the state, plans
    // (src/server/themeSeedPlan.ts) and inserts only what is missing. Inserts never update
    // (ON CONFLICT DO NOTHING), so an admin's concurrent write is never overwritten.
    const themes = seed.bundles.map((b) => validateTheme(b.theme));
    const valid: ThemeSeed = {
      bundles: seed.bundles.map((b, i) => ({ theme: themes[i], packs: b.packs.map((p) => validateLevelPack(p, themes[i])), company: validateCompany(b.company) })),
      libraries: {
        grammarPoints: seed.libraries.grammarPoints.map((g) => validateGrammarPoint(g)),
        survivalPhrases: seed.libraries.survivalPhrases.map((x) => validateSurvivalPhrase(x)),
      },
    };
    return this.db.transaction('gravar o conteúdo embutido (temas)', async (q) => {
      await q('SELECT pg_advisory_xact_lock($1)', [THEME_SEED_LOCK]);
      const ids = async (sql: string) => (await q<{ id: string }>(sql)).rows.map((r) => r.id);
      const offered = await ids('SELECT theme_id AS id FROM builtin_themes_offered');
      const companies = (await q<{ id: string; is_default: boolean }>('SELECT id, is_default FROM practice_companies')).rows;
      const plan = planThemeSeed(valid, {
        themeIds: await ids('SELECT id FROM interview_themes'),
        grammarIds: await ids('SELECT id FROM grammar_points'),
        phraseIds: await ids('SELECT id FROM survival_phrases'),
        companyIds: companies.map((c) => c.id),
        hasDefaultCompany: companies.some((c) => c.is_default),
        offeredThemeIds: offered.length ? offered : null,
      });
      const result: ThemeSeedResult = { firstBoot: plan.firstBoot, themeIds: [], grammarPoints: 0, survivalPhrases: 0, companies: 0 };
      if (!planWrites(plan)) return result;
      for (const g of plan.grammarPoints) {
        const r = await q(
          'INSERT INTO grammar_points (id, position, data) VALUES ($1, (SELECT coalesce(max(position), 0) + 1 FROM grammar_points), $2::jsonb) ON CONFLICT DO NOTHING',
          [g.id, JSON.stringify(g)],
        );
        result.grammarPoints += r.rowCount ?? 0;
      }
      for (const x of plan.survivalPhrases) {
        const r = await q(
          'INSERT INTO survival_phrases (id, position, data) VALUES ($1, (SELECT coalesce(max(position), 0) + 1 FROM survival_phrases), $2::jsonb) ON CONFLICT DO NOTHING',
          [x.id, JSON.stringify(x)],
        );
        result.survivalPhrases += r.rowCount ?? 0;
      }
      for (const c of plan.companies) {
        const r = await q(
          `INSERT INTO practice_companies (id, name, sector, description, role, stack, team, is_default) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING`,
          [c.id, c.name, c.sector, c.description, c.role, c.stack, c.team, c.isDefault],
        );
        result.companies += r.rowCount ?? 0;
      }
      for (const { theme: t, packs } of plan.bundles) {
        const r = await q('INSERT INTO interview_themes (id, status, version, core) VALUES ($1, $2, $3, $4::jsonb) ON CONFLICT DO NOTHING', [
          t.id,
          t.status,
          t.version,
          JSON.stringify(t),
        ]);
        if (!r.rowCount) continue;
        result.themeIds.push(t.id);
        if (t.status === 'published') {
          await q('INSERT INTO interview_theme_versions (theme_id, version, snapshot) VALUES ($1, $2, $3::jsonb)', [t.id, t.version, JSON.stringify(t)]);
        }
        for (const p of packs) {
          await q('INSERT INTO theme_level_packs (theme_id, level, data) VALUES ($1, $2, $3::jsonb)', [p.themeId, p.level, JSON.stringify(p)]);
        }
      }
      for (const id of plan.newlyOffered) {
        await q('INSERT INTO builtin_themes_offered (theme_id) VALUES ($1) ON CONFLICT DO NOTHING', [id]);
      }
      return result;
    });
  }

  // ---------------------------------------------------------------------------
  // Tokens do conector (só o sha256; um por usuário)

  async getConnectorToken(userId: string): Promise<TokenInfo | null> {
    const { rows } = await this.db.query<{ created_at: Date }>('ler o token do conector', 'SELECT created_at FROM connector_tokens WHERE user_id = $1', [
      this.uid(userId),
    ]);
    return rows[0] ? { createdAt: rows[0].created_at.toISOString() } : null;
  }

  async setConnectorToken(userId: string, tokenHash: string): Promise<TokenInfo> {
    this.uid(userId);
    if (!TOKEN_HASH_RE.test(tokenHash)) throw new Error('Hash de token inválido.');
    const createdAt = new Date().toISOString();
    // Uma linha por usuário: gravar por cima é o que invalida o token anterior, na hora.
    await this.db.query(
      'gravar o token do conector',
      `INSERT INTO connector_tokens (user_id, token_hash, created_at) VALUES ($1, $2, $3)
       ON CONFLICT (user_id) DO UPDATE SET token_hash = EXCLUDED.token_hash, created_at = EXCLUDED.created_at`,
      [userId, tokenHash, createdAt],
    );
    return { createdAt };
  }

  async findUserByTokenHash(tokenHash: string): Promise<string | null> {
    if (typeof tokenHash !== 'string' || !TOKEN_HASH_RE.test(tokenHash)) return null;
    const { rows } = await this.db.query<{ user_id: string }>('procurar o token do conector', 'SELECT user_id FROM connector_tokens WHERE token_hash = $1', [tokenHash]);
    const id = rows[0]?.user_id;
    return typeof id === 'string' && USER_ID_RE.test(id) ? id : null;
  }

  // ---------------------------------------------------------------------------
  // Sessões: leitura (a pasta local primeiro, depois o banco e o S3)

  sessionsDir(userId: string): string {
    return this.work.sessionsDir(userId);
  }

  /** A linha da sessão com este id, só se for deste usuário. */
  private async rowById(userId: string, sessionId: string): Promise<SessionRow | null> {
    const { rows } = await this.db.query<DbSessionRow>('ler a sessão', `SELECT ${SESSION_COLUMNS} FROM interview_sessions WHERE user_id = $1 AND id = $2`, [userId, sessionId]);
    return rows[0] ? fromDb(rows[0]) : null;
  }

  /** A linha da sessão guardada nesta pasta deste usuário. */
  private async rowByFolder(userId: string, folder: string): Promise<SessionRow | null> {
    const { rows } = await this.db.query<DbSessionRow>('ler a sessão', `SELECT ${SESSION_COLUMNS} FROM interview_sessions WHERE user_id = $1 AND folder = $2`, [userId, folder]);
    return rows[0] ? fromDb(rows[0]) : null;
  }

  private localVideo(userId: string, folder: string): boolean {
    return existsSync(path.join(this.work.sessionsDir(userId), folder, VIDEO));
  }

  /** Resumo de uma linha no formato que a lista e o relatório usam. */
  private toStored(row: SessionRow): StoredSession {
    const hasLocal = row.videoStatus === 'local' ? this.localVideo(row.userId, row.folder) : false;
    const videoOk = row.hasVideo && (row.videoStatus === 'stored' ? row.storedFiles[VIDEO] !== undefined : hasLocal);
    let note: string | null = null;
    if (row.hasVideo && row.videoStatus === 'local') {
      note = hasLocal
        ? 'O vídeo desta entrevista ainda não foi para o armazenamento definitivo; o envio será tentado de novo.'
        : 'O vídeo desta entrevista não chegou ao armazenamento e não está mais disponível; a transcrição continua guardada.';
    }
    return {
      folder: row.folder,
      session:
        row.storedFiles['session.json'] !== undefined
          ? {
              sessionId: row.id,
              roteiroId: row.roteiroId,
              roteiroTitle: row.roteiroTitle,
              startedAt: row.startedAt,
              endedAt: row.endedAt,
              endReason: row.endReason,
              studentTurns: row.studentTurns ?? 0,
            }
          : null,
      recording: row.hasRecording
        ? { sessionId: row.id, hasVideo: videoOk, durationMs: row.durationMs, title: row.roteiroTitle, startedAt: row.startedAt }
        : null,
      note,
    };
  }

  async listSessions(userId: string): Promise<StoredSession[]> {
    this.uid(userId);
    const local = await this.work.listSessions(userId);
    const seen = new Set(local.map((s) => s.folder));
    const out = [...local];
    const { rows } = await this.db.query<DbSessionRow>(
      'listar as sessões',
      `SELECT ${SESSION_COLUMNS} FROM interview_sessions WHERE user_id = $1 ORDER BY started_at DESC NULLS LAST, folder DESC LIMIT ${MAX_LISTED}`,
      [userId],
    );
    for (const r of rows) {
      const row = fromDb(r);
      if (row.userId === userId && !seen.has(row.folder)) out.push(this.toStored(row));
    }
    // O nome da pasta é o carimbo de data do início: mais recentes primeiro.
    return out.sort((a, b) => (a.folder < b.folder ? 1 : a.folder > b.folder ? -1 : 0));
  }

  async findSession(userId: string, sessionId: string): Promise<StoredSession | null> {
    this.uid(userId);
    if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) return null;
    const local = await this.work.findSession(userId, sessionId);
    if (local) return local;
    const row = await this.rowById(userId, sessionId);
    return row && row.userId === userId ? this.toStored(row) : null;
  }

  /** Chave e tamanho de um arquivo desta pasta deste usuário que está no S3, ou null. */
  private async remoteFile(userId: string, folder: string, name: SessionFileName): Promise<{ key: string; size: number } | null> {
    if (!SESSION_FOLDER_RE.test(folder) || !SESSION_FILES.includes(name)) return null;
    const row = await this.rowByFolder(this.uid(userId), folder);
    const size = row?.storedFiles[name];
    return row && row.userId === userId && size !== undefined ? { key: S3Files.key(userId, folder, name), size } : null;
  }

  async readSessionFile(userId: string, folder: string, name: SessionFileName): Promise<Buffer | null> {
    const local = await this.work.readSessionFile(userId, folder, name);
    if (local) return local;
    const f = await this.remoteFile(userId, folder, name);
    return f ? this.files.read(f.key, MAX_SMALL_FILE) : null;
  }

  async openSessionFile(userId: string, folder: string, name: SessionFileName): Promise<SessionFileHandle | null> {
    const local = await this.work.openSessionFile(userId, folder, name);
    if (local) return local;
    const f = await this.remoteFile(userId, folder, name);
    if (!f) return null;
    return { size: f.size, stream: (start, end) => this.files.stream(f.key, start, end, f.size) };
  }

  // ---------------------------------------------------------------------------
  // Sessões: envio

  persistSession(userId: string, sessionDir: string, files: SessionFileName[], opts: { final?: boolean } = {}): Promise<PersistResult> {
    const dir = path.resolve(sessionDir);
    const prev = this.queues.get(dir) ?? Promise.resolve({ note: null });
    const run = prev.catch(() => null).then(() => this.persistWithRetry(userId, dir, files, opts.final === true));
    this.queues.set(dir, run);
    void run
      .catch(() => null)
      .then(() => {
        if (this.queues.get(dir) === run) this.queues.delete(dir);
      });
    return run;
  }

  /** Espera os envios em andamento (testes e desligamento com calma). */
  async idle(): Promise<void> {
    while (this.queues.size) await Promise.allSettled([...this.queues.values()]);
  }

  private async persistWithRetry(userId: string, dir: string, files: SessionFileName[], final: boolean): Promise<PersistResult> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.persistNow(userId, dir, files, final);
      } catch (e) {
        if (!isTransient(e) || attempt >= this.retryWaits.length) throw e;
        this.log(`[${userId}] envio da sessão falhou (${(e as Error).message}); nova tentativa em ${this.retryWaits[attempt] / 1000} s`);
        await sleep(this.retryWaits[attempt]);
      }
    }
  }

  private async persistNow(userId: string, dir: string, files: SessionFileName[], final: boolean): Promise<PersistResult> {
    const root = path.resolve(this.work.sessionsDir(this.uid(userId)));
    const folder = path.basename(dir);
    if (path.dirname(dir) !== root || !SESSION_FOLDER_RE.test(folder)) throw new Error('Pasta de sessão inválida.');
    if (!existsSync(dir)) return { note: null };

    const sessionJson = readJson(path.join(dir, 'session.json'));
    const metaJson = readJson(path.join(dir, 'gravacao.json'));
    let sessionId = str(sessionJson?.sessionId) ?? str(metaJson?.sessionId);
    let row: SessionRow | null = null;
    if (sessionId) {
      if (!SESSION_ID_RE.test(sessionId)) throw new Error('Id de sessão inválido.');
      row = await this.rowById(userId, sessionId);
      if (row && row.folder !== folder) throw new Error('A sessão já está guardada em outra pasta.');
    } else {
      // Só sobrou o vídeo na pasta (o envio dele falhou antes): a linha diz de que sessão ele é.
      row = await this.rowByFolder(userId, folder);
      sessionId = row?.id ?? null;
    }
    if (!sessionId) {
      this.log(`[${userId}] pasta ${folder} sem session.json nem gravacao.json: nada a guardar`);
      return { note: null };
    }

    if (!row) {
      // Sessão nova: antes de mandar qualquer arquivo, confere que o usuário existe e que o id não é de
      // outro (a gravação da linha, lá embaixo, confere de novo: é ela que vale).
      const { rows } = await this.db.query<{ known: boolean; taken: boolean }>(
        'conferir a sessão',
        `SELECT EXISTS (SELECT 1 FROM users WHERE id = $1) AS known,
                EXISTS (SELECT 1 FROM interview_sessions WHERE id = $2 AND user_id <> $1) AS taken`,
        [userId, sessionId],
      );
      if (!rows[0]?.known) throw new Error('Usuário não cadastrado.');
      if (rows[0].taken) throw new Error('A sessão pertence a outro usuário.');
    }

    const data: SessionRow = row ?? {
      id: sessionId,
      userId,
      folder,
      roteiroId: null,
      roteiroTitle: null,
      startedAt: null,
      endedAt: null,
      endReason: null,
      studentTurns: null,
      durationMs: null,
      hasRecording: false,
      hasVideo: false,
      videoStatus: 'none',
      videoBytes: null,
      storedFiles: {},
      contextSnapshot: null,
    };
    data.storedFiles = { ...data.storedFiles };
    if (sessionJson) {
      data.roteiroId = str(sessionJson.roteiroId)?.slice(0, 80) ?? null;
      data.roteiroTitle = str(sessionJson.roteiroTitle)?.slice(0, 300) ?? null;
      data.startedAt = isoDate(sessionJson.startedAt);
      data.endedAt = isoDate(sessionJson.endedAt);
      data.endReason = str(sessionJson.endReason)?.slice(0, 32) ?? null;
      data.studentTurns = num(sessionJson.studentTurns) ?? 0;
      // Escrito uma vez, no começo da sessão: um session.json sem ele não apaga o que já está na linha.
      data.contextSnapshot = contextSnapshotOf(sessionJson.contextSnapshot) ?? data.contextSnapshot;
    }
    if (metaJson) {
      data.hasRecording = true;
      data.hasVideo = metaJson.hasVideo === true;
      // Vídeo que parou no limite de duração: a lista mostra a duração da chamada, não a do vídeo.
      data.durationMs = num(metaJson.callDurationMs) ?? num(metaJson.durationMs);
      data.roteiroTitle ??= str(metaJson.title)?.slice(0, 300) ?? null;
      data.startedAt ??= isoDate(metaJson.startedAt);
    }

    let sent = this.uploaded.get(dir);
    if (!sent) {
      sent = new Map();
      this.uploaded.set(dir, sent);
    }
    const wanted = new Set<SessionFileName>(final ? SESSION_FILES : files);
    const nowSent = new Map<SessionFileName, string>();

    for (const name of UPLOAD_ORDER) {
      if (!wanted.has(name)) continue;
      const file = path.join(dir, name);
      const sig = signature(file);
      if (!sig) continue;
      if (sent.get(name) === sig && data.storedFiles[name] !== undefined) continue; // já subiu exatamente este arquivo
      const size = Number(sig.split(':')[0]);
      const isVideo = name === VIDEO;
      if (isVideo) data.videoBytes = size;
      const t0 = Date.now();
      let bytes: number;
      try {
        bytes = await this.files.upload(S3Files.key(userId, folder, name), file, CONTENT_TYPE[name]);
      } catch (e) {
        if (!isVideo) throw e;
        // O vídeo nunca derruba o resto: a transcrição e a linha são gravadas de qualquer jeito.
        if (data.videoStatus !== 'stored') data.videoStatus = 'local';
        const why = e instanceof StorageError && e.cause !== undefined ? describeS3Error(e.cause) : (e as Error).message;
        this.log(`[${userId}] vídeo de ${mb(size)} MB não foi para o S3 (${why}): fica só no disco até a próxima subida`);
        continue;
      }
      data.storedFiles[name] = bytes;
      nowSent.set(name, sig);
      if (isVideo) {
        data.videoStatus = 'stored';
        data.videoBytes = bytes;
        this.log(`[${userId}] vídeo de ${mb(bytes)} MB enviado ao S3 em ${((Date.now() - t0) / 1000).toFixed(1)} s`);
      }
    }
    if (!data.hasVideo && data.storedFiles[VIDEO] === undefined) data.videoStatus = 'none';

    await this.saveRow(data);
    // Só agora o que subiu conta como guardado (a linha é que diz o que existe no S3).
    for (const [name, sig] of nowSent) sent.set(name, sig);

    const note = this.toStored(data).note ?? null;

    if (final) {
      // Apaga da pasta local o que está guardado (só se o arquivo não mudou desde o envio).
      for (const name of SESSION_FILES) {
        const file = path.join(dir, name);
        const sig = signature(file);
        if (sig && sent.get(name) === sig && data.storedFiles[name] !== undefined) {
          try {
            unlinkSync(file);
          } catch {
            // fica para a próxima subida
          }
        }
      }
      try {
        const left = readdirSync(dir);
        if (!left.some((n) => (SESSION_FILES as readonly string[]).includes(n))) {
          rmSync(dir, { recursive: true, force: true });
          this.uploaded.delete(dir);
        }
      } catch {
        // idem
      }
    }
    return { note };
  }

  /**
   * Grava a linha da sessão. Uma linha com este id que seja de outro usuário não é alterada (o
   * `WHERE` da atualização exige o mesmo dono): nesse caso nada é gravado e a chamada falha.
   */
  private async saveRow(d: SessionRow): Promise<void> {
    let count: number | null;
    try {
      const r = await this.db.query(
        'gravar a sessão',
        `INSERT INTO interview_sessions
           (id, user_id, folder, roteiro_id, roteiro_title, started_at, ended_at, end_reason, student_turns, duration_ms,
            has_recording, has_video, video_status, video_bytes, stored_files, context_snapshot)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::jsonb, $16::jsonb)
         ON CONFLICT (id) DO UPDATE SET
           roteiro_id = EXCLUDED.roteiro_id, roteiro_title = EXCLUDED.roteiro_title, started_at = EXCLUDED.started_at,
           ended_at = EXCLUDED.ended_at, end_reason = EXCLUDED.end_reason, student_turns = EXCLUDED.student_turns,
           duration_ms = EXCLUDED.duration_ms, has_recording = EXCLUDED.has_recording, has_video = EXCLUDED.has_video,
           video_status = EXCLUDED.video_status, video_bytes = EXCLUDED.video_bytes, stored_files = EXCLUDED.stored_files,
           context_snapshot = COALESCE(EXCLUDED.context_snapshot, interview_sessions.context_snapshot),
           updated_at = now()
         WHERE interview_sessions.user_id = EXCLUDED.user_id AND interview_sessions.folder = EXCLUDED.folder`,
        [
          d.id, d.userId, d.folder, d.roteiroId, d.roteiroTitle, d.startedAt, d.endedAt, d.endReason, d.studentTurns, d.durationMs,
          d.hasRecording, d.hasVideo, d.videoStatus, d.videoBytes, JSON.stringify(d.storedFiles),
          d.contextSnapshot ? JSON.stringify(d.contextSnapshot) : null,
        ],
      );
      count = r.rowCount;
    } catch (e) {
      // (user_id, folder) repetido: a pasta já é de outra sessão deste usuário.
      if (e instanceof StorageError && errorCode(e.cause) === '23505') throw new Error('Esta pasta já guarda outra sessão.', { cause: e });
      throw e;
    }
    if (!count) throw new Error('A sessão pertence a outro usuário.');
  }

  /**
   * Pastas de sessão que sobraram em disco de uma execução anterior (lista feita agora, de forma
   * síncrona, antes de o servidor aceitar entrevistas novas). Devolve quem reenvia tudo em segundo plano.
   */
  sweep(): () => Promise<void> {
    const pending: { userId: string; dir: string }[] = [];
    try {
      const users = path.join(this.workDir, 'users');
      for (const userId of readdirSync(users)) {
        if (!USER_ID_RE.test(userId)) continue;
        const sessions = path.join(users, userId, 'sessions');
        let folders: string[] = [];
        try {
          folders = readdirSync(sessions).filter((n) => SESSION_FOLDER_RE.test(n));
        } catch {
          continue;
        }
        for (const folder of folders) pending.push({ userId, dir: path.join(sessions, folder) });
      }
    } catch {
      // nada em disco
    }
    return async () => {
      if (!pending.length) return;
      this.log(`${pending.length} pasta(s) de sessão ficaram em disco da última execução: reenviando`);
      for (const p of pending) {
        try {
          await this.persistSession(p.userId, p.dir, [], { final: true });
        } catch (e) {
          // Inclui a pasta de um usuário que não está mais em `users`: fica no disco e segue para a próxima.
          this.log(`[${p.userId}] não foi possível reenviar ${path.basename(p.dir)}: ${(e as Error).message}`);
        }
      }
    };
  }
}
