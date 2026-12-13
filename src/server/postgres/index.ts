// Armazenamento Postgres + S3 (config.storage === 'postgres'): prepara tudo na subida, antes de o
// servidor aceitar pedidos.
//
//   1. Postgres: aplica as migrations que faltam (sob trava) e cadastra os usuários iniciais.
//   2. S3: confere que o bucket existe e que a chave o alcança; fora de produção, cria se faltar.
//   3. Monta o `Storage` e a lista de usuários, e lista o que sobrou em disco para reenviar.
//
// Qualquer falha definitiva sai como Error com mensagem pt-BR (sem a URL do banco nem a chave do S3).

import type { ServerConfig } from '../config';
import { createPool, Db, describeDatabase, migrateWithRetry, seedUsers } from './db';
import { S3Files } from './files';
import { PostgresStorage } from './storage';
import { PostgresUsers } from './users';

export { createPool, Db, migrate, MigrationError, seedUsers } from './db';
export { isTransient } from './errors';
export { S3Files, S3SetupError } from './files';
export { MIGRATIONS } from './migrations';
export { PostgresStorage } from './storage';
export { PostgresUsers } from './users';

/** Esperas entre as tentativas da subida: em produção o banco pode estar subindo junto (até ~1 min). */
const BOOT_WAITS_PROD = [1000, 2000, 3000, 5000, 5000, 10_000, 10_000, 10_000, 15_000];
const BOOT_WAITS_DEV = [1000, 2000, 3000, 4000];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface PostgresBackend {
  storage: PostgresStorage;
  users: PostgresUsers;
  /** Reenvia, em segundo plano, as sessões que ficaram em disco da última execução. */
  resend: () => Promise<void>;
  /** Espera um pouco pelos envios em andamento e fecha o pool e as conexões com o S3. */
  close: (maxWaitMs?: number) => Promise<void>;
}

export async function preparePostgres(config: ServerConfig, log: (m: string) => void): Promise<PostgresBackend> {
  if (!config.database || !config.s3) throw new Error('DATABASE_URL e o S3 precisam estar configurados.');
  const waits = config.production ? BOOT_WAITS_PROD : BOOT_WAITS_DEV;
  const hint = config.production ? '' : ' Em desenvolvimento, suba os serviços locais com `npm run services:start`.';
  const pool = createPool(config.database.url, log);
  const files = new S3Files(config.s3);
  try {
    const db = new Db(pool);
    let applied: string[];
    try {
      applied = await migrateWithRetry(config.database.url, log, waits);
    } catch (e) {
      throw new Error(`${(e as Error).message}${hint}`, { cause: e });
    }
    log(
      `Postgres em ${describeDatabase(config.database.url)}: ` +
        (applied.length ? `migrations aplicadas: ${applied.join(', ')}` : 'esquema conferido (nenhuma migration pendente)'),
    );
    const seeded = await seedUsers(db, { seedAdmin: config.seedAdmin, devAuth: config.devAuth });
    if (seeded.length) log(`cadastrado: ${seeded.join(', ')}`);

    let bucket: 'existe' | 'criado';
    try {
      bucket = await files.checkBucketWithRetry(!config.production, log, waits);
    } catch (e) {
      throw new Error(`${(e as Error).message}${hint}`, { cause: e });
    }
    log(`S3 em ${new URL(config.s3.endpoint).host}: bucket "${files.bucket}" ${bucket === 'criado' ? 'criado' : 'conferido'}`);
    log('gravação em vídeo: por aluno (opção em Configurações, desligada por padrão); o vídeo de quem ligou vai para o S3, sem limite de tamanho (o limite é a duração por chamada, na configuração do sistema).');

    const storage = new PostgresStorage({ db, files, dataDir: config.dataDir, log });
    return {
      storage,
      users: new PostgresUsers(db),
      resend: storage.sweep(),
      close: async (maxWaitMs = 2500) => {
        await Promise.race([storage.idle(), sleep(maxWaitMs)]);
        files.destroy();
        await Promise.race([pool.end().catch(() => {}), sleep(1000)]);
      },
    };
  } catch (e) {
    files.destroy();
    await pool.end().catch(() => {});
    throw e;
  }
}
