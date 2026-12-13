// Conexão com o Postgres: o pool, a aplicação das migrations na subida e o cadastro dos usuários
// iniciais.
//
// - Toda falha de consulta vira `StorageError` (storage.ts), com o erro do driver em `cause`. A
//   mensagem leva só o código do erro (SQLSTATE ou o do sistema, ex.: ECONNREFUSED), nunca o texto
//   do driver nem a URL de conexão.
// - Migrations: aplicadas na subida, antes de o servidor aceitar pedidos, numa conexão só e sob uma
//   trava (`pg_advisory_lock`), para duas instâncias subindo juntas não aplicarem a mesma. Cada uma
//   roda numa transação com o seu registro em `schema_migrations`.
// - Enquanto o Postgres ainda está subindo (conexão recusada, "the database system is starting up"),
//   a subida tenta de novo; senha errada ou erro de SQL falham na hora.

import pg from 'pg';
import type { Pool, QueryResult, QueryResultRow } from 'pg';
import type { StorageError } from '../storage';
import { storageError } from './errors';
import { MIGRATIONS, type Migration } from './migrations';

/** Chave da trava das migrations (qualquer inteiro fixo, só deste sistema). */
const MIGRATION_LOCK = 4_815_162_342;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** O que os erros de subida mais comuns querem dizer (o resto sai só com o código). */
const BOOT_HINTS: Record<string, string> = {
  '28P01': 'usuário ou senha recusados',
  '28000': 'usuário sem permissão para conectar',
  '3D000': 'o banco da DATABASE_URL não existe',
  '42501': 'o usuário não tem permissão para criar as tabelas',
  ENOTFOUND: 'o endereço da DATABASE_URL não foi encontrado',
  ECONNREFUSED: 'ninguém respondeu no endereço da DATABASE_URL',
};

/** Uma migration não pôde ser aplicada (erro de SQL): definitivo, não adianta tentar de novo. */
export class MigrationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'MigrationError';
  }
}

/** Código de um erro do driver: SQLSTATE (5 caracteres) ou o código do sistema (ECONNREFUSED...). */
export function errorCode(e: unknown): string | null {
  const x = e as { code?: unknown; errors?: { code?: unknown }[] } | null;
  if (typeof x?.code === 'string' && x.code) return x.code;
  // Conexão recusada em mais de um endereço (localhost em IPv4 e IPv6): AggregateError.
  const inner = x?.errors?.find((i) => typeof i?.code === 'string');
  return typeof inner?.code === 'string' ? inner.code : null;
}

/** Resumo de um erro do driver que pode ir para o log e para a mensagem (sem o texto do driver). */
export function describeDbError(e: unknown): string {
  const code = errorCode(e);
  if (code) return code;
  return /timeout/i.test((e as Error | null)?.message ?? '') ? 'tempo esgotado' : 'conexão perdida';
}

/**
 * Falha passageira: o banco não respondeu (sem conexão, subindo, reiniciando, sem recursos) ou a
 * transação pode ser repetida. Erro de autenticação, de SQL ou de restrição não é.
 */
export function isTransientDbError(e: unknown): boolean {
  const code = errorCode(e);
  if (!code) return true; // sem código: tempo esgotado ou conexão encerrada no meio
  if (!/^[0-9A-Z]{5}$/.test(code)) return true; // código do sistema (ECONNREFUSED, ENOTFOUND, ECONNRESET, EPIPE...)
  return code.startsWith('08') || code.startsWith('57P') || code.startsWith('53') || code.startsWith('40');
}

function dbError(what: string, e: unknown): StorageError {
  return storageError(`O Postgres falhou ao ${what} (${describeDbError(e)}).`, e, isTransientDbError(e));
}

/** `host:porta/banco` de uma URL de conexão, sem usuário nem senha (para o log). */
export function describeDatabase(url: string): string {
  try {
    const u = new URL(url);
    return `${u.hostname}:${u.port || '5432'}${u.pathname}`;
  } catch {
    return 'Postgres';
  }
}

export function createPool(url: string, log: (m: string) => void = () => {}): Pool {
  const pool = new pg.Pool({
    connectionString: url,
    max: 10,
    // Sem estes prazos o driver espera para sempre por um banco que não responde.
    connectionTimeoutMillis: 5000,
    statement_timeout: 15_000, // o banco cancela a consulta que passar disso
    query_timeout: 20_000, // e o driver desiste se nem isso chegar (rede muda)
    idleTimeoutMillis: 30_000,
    keepAlive: true,
    application_name: 'interview-lab',
  });
  // Uma conexão ociosa que cai (banco reiniciado) emite `error` no pool: sem ouvinte, derruba o processo.
  pool.on('error', (e) => log(`uma conexão ociosa com o Postgres caiu (${describeDbError(e)})`));
  return pool;
}

/** Consultas pelo pool, com as falhas já convertidas em `StorageError`. */
export class Db {
  constructor(readonly pool: Pool) {}

  /**
   * Runs `fn` in one transaction on one connection (COMMIT at the end, ROLLBACK on any failure). Every
   * failure becomes a `StorageError`, so validate before calling.
   */
  async transaction<T>(what: string, fn: (query: <R extends QueryResultRow = QueryResultRow>(text: string, params?: unknown[]) => Promise<QueryResult<R>>) => Promise<T>): Promise<T> {
    let client: pg.PoolClient;
    try {
      client = await this.pool.connect();
    } catch (e) {
      throw dbError(what, e);
    }
    try {
      await client.query('BEGIN');
      const out = await fn((text, params = []) => client.query(text, params));
      await client.query('COMMIT');
      return out;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw dbError(what, e);
    } finally {
      client.release();
    }
  }

  /** `what`: o que estava sendo feito, em pt-BR, para a mensagem ("ler o perfil"). */
  async query<R extends QueryResultRow = QueryResultRow>(what: string, text: string, params: unknown[] = []): Promise<QueryResult<R>> {
    try {
      return await this.pool.query<R>(text, params);
    } catch (e) {
      throw dbError(what, e);
    }
  }
}

/** Aplica as migrations que faltam. Devolve os nomes das aplicadas agora (vazio = já estava em dia). */
export async function migrate(url: string, migrations: Migration[] = MIGRATIONS): Promise<string[]> {
  const applied: string[] = [];
  // A trava é da conexão: travar, migrar e destravar na mesma. É uma conexão à parte, fora do pool e
  // sem os prazos de consulta dele (esperar a trava ou criar um índice pode demorar).
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5000, application_name: 'interview-lab-migrations' });
  client.on('error', () => {}); // a queda no meio aparece como erro da consulta em andamento
  await client.connect().catch(async (e: unknown) => {
    await client.end().catch(() => {});
    throw e;
  });
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK]);
    try {
      await client.query(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version    integer PRIMARY KEY,
          name       text NOT NULL,
          applied_at timestamptz NOT NULL DEFAULT now()
        )`);
      const { rows } = await client.query<{ version: number }>('SELECT version FROM schema_migrations');
      const done = new Set(rows.map((r) => r.version));
      for (const m of [...migrations].sort((a, b) => a.version - b.version)) {
        if (done.has(m.version)) continue;
        await client.query('BEGIN');
        try {
          await client.query(m.sql);
          await client.query('INSERT INTO schema_migrations (version, name) VALUES ($1, $2)', [m.version, m.name]);
          await client.query('COMMIT');
        } catch (e) {
          await client.query('ROLLBACK').catch(() => {});
          if (isTransientDbError(e)) throw e;
          throw new MigrationError(`a migration ${m.version} (${m.name}) falhou: ${(e as Error).message}`, { cause: e });
        }
        applied.push(`${m.version} (${m.name})`);
      }
    } finally {
      // Se a conexão caiu, fechá-la (abaixo) já solta a trava.
      await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK]).catch(() => {});
    }
  } finally {
    await client.end().catch(() => {});
  }
  return applied;
}

/** `migrate` com novas tentativas enquanto o Postgres não responde (ele pode estar subindo junto). */
export async function migrateWithRetry(url: string, log: (m: string) => void, waits: number[]): Promise<string[]> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await migrate(url);
    } catch (e) {
      if (e instanceof MigrationError) throw e;
      if (!isTransientDbError(e) || attempt >= waits.length) {
        const code = errorCode(e) ?? '';
        const why = Object.hasOwn(BOOT_HINTS, code) ? `: ${BOOT_HINTS[code]}` : '';
        throw new Error(`o Postgres não aceitou a conexão ou as migrations (${describeDbError(e)}${why}).`, { cause: e });
      }
      log(`Postgres indisponível (${describeDbError(e)}); nova tentativa em ${waits[attempt] / 1000} s`);
      await sleep(waits[attempt]);
    }
  }
}

export interface SeedOpts {
  /** Primeiro usuário liberado (SEED_ADMIN_EMAIL, SEED_ADMIN_NAME), ou null. */
  seedAdmin: { email: string; name: string } | null;
  /** Login de desenvolvimento ligado: o usuário `dev` precisa existir (as outras tabelas apontam para `users`). */
  devAuth: boolean;
}

/**
 * Cadastra os usuários iniciais que ainda não existem e garante que eles são admins do sistema (a
 * única coisa alterada em um que já está lá: quem foi cadastrado antes de existir o papel de admin é
 * promovido). Devolve o que foi cadastrado ou promovido agora, sem e-mails (eles não vão para o log).
 */
export async function seedUsers(db: Db, o: SeedOpts): Promise<string[]> {
  const created: string[] = [];
  if (o.devAuth) {
    const r = await db.query(
      'cadastrar o usuário de desenvolvimento',
      `INSERT INTO users (id, email, name, is_admin) VALUES ('dev', 'dev@localhost', 'Dev', true) ON CONFLICT DO NOTHING`,
    );
    if (r.rowCount) created.push('usuário de desenvolvimento (dev)');
    else {
      const p = await db.query('promover o usuário de desenvolvimento a admin', `UPDATE users SET is_admin = true WHERE id = 'dev' AND NOT is_admin`);
      if (p.rowCount) created.push('usuário de desenvolvimento (dev) promovido a admin');
    }
  }
  if (o.seedAdmin) {
    const email = o.seedAdmin.email.trim().toLowerCase();
    const r = await db.query('cadastrar o usuário inicial', 'INSERT INTO users (email, name, is_admin) VALUES ($1, $2, true) ON CONFLICT (email) DO NOTHING', [
      email,
      o.seedAdmin.name.trim() || email,
    ]);
    if (r.rowCount) created.push('usuário inicial (SEED_ADMIN_EMAIL)');
    else {
      const p = await db.query('promover o usuário inicial a admin', 'UPDATE users SET is_admin = true WHERE email = $1 AND NOT is_admin', [email]);
      if (p.rowCount) created.push('usuário inicial (SEED_ADMIN_EMAIL) promovido a admin');
    }
  }
  return created;
}
