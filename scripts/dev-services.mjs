// Serviços do ambiente local (docker-compose.dev.yml): Postgres 17 e o servidor S3 (Garage).
//
//   npm run services:start    sobe os dois e espera ficarem prontos
//   npm run services:stop     derruba (os dados ficam nos volumes)
//   npm run services:reset    derruba e apaga os volumes
//   npm run services:env      mostra as variáveis para o `.env.local`
//
// Usa `docker compose`. Onde o plugin do compose não está instalado (ex.: colima só com o cliente
// `docker`), roda o compose de dentro da imagem `docker:cli`, falando com o mesmo Docker pelo socket;
// o arquivo vai pela entrada padrão, então nada do projeto precisa ser montado no container.
//
// Credenciais de desenvolvimento: nenhuma fica no repositório. Na primeira subida este script sorteia a
// senha do banco, a chave do S3 e o segredo interno do Garage e guarda num arquivo só do usuário
// (`~/.config/interview-lab/dev-services.env`, permissão 600; outro caminho com IL_DEV_SERVICES_ENV).
// O arquivo fica fora da pasta do projeto de propósito: os volumes do Docker são da máquina, e não de
// um checkout, então todos os checkouts e worktrees precisam enxergar as mesmas credenciais. O compose
// as recebe por variável de ambiente, e é de `devServices()` que saem as variáveis do `.env.local` e
// as dos testes (`npm run test:postgres`). `services:reset` apaga os volumes e o arquivo juntos.

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const composeFile = path.join(root, 'docker-compose.dev.yml');
const credsFile = process.env.IL_DEV_SERVICES_ENV || path.join(os.homedir(), '.config', 'interview-lab', 'dev-services.env');
/** As variáveis que o docker-compose.dev.yml espera. */
const CRED_NAMES = ['IL_DEV_DB_PASSWORD', 'IL_DEV_S3_ACCESS_KEY', 'IL_DEV_S3_SECRET', 'IL_DEV_GARAGE_RPC_SECRET'];
/** Marca que o compose foi chamado por este script (sem ela, o compose recusa com um recado). */
const VIA_SCRIPT = 'IL_DEV_SERVICES_VIA_SCRIPT';
const START_HINT = 'Suba os serviços locais com `npm run services:start`.';

/** Porta publicada no host de um serviço do compose (`127.0.0.1:<host>:<container>`). */
function hostPort(service) {
  const m = /^(?:[\d.]+:)?(\d+):\d+$/.exec(String(service.ports?.[0] ?? ''));
  if (!m) throw new Error('docker-compose.dev.yml: porta publicada não encontrada.');
  return Number(m[1]);
}

/** Credenciais guardadas no arquivo do usuário, ou null se ele não existe ou está incompleto. */
function readCredentials() {
  if (!existsSync(credsFile)) return null;
  const found = {};
  for (const line of readFileSync(credsFile, 'utf8').split('\n')) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m) found[m[1]] = m[2];
  }
  return CRED_NAMES.every((n) => found[n]) ? Object.fromEntries(CRED_NAMES.map((n) => [n, found[n]])) : null;
}

/** Sorteia credenciais novas e guarda no arquivo do usuário (só ele lê). */
function createCredentials() {
  const hex = (bytes) => randomBytes(bytes).toString('hex');
  const creds = {
    IL_DEV_DB_PASSWORD: hex(24),
    // Formato das chaves do Garage: `GK` + 24 hexadecimais, e 64 hexadecimais para as secretas.
    IL_DEV_S3_ACCESS_KEY: `GK${hex(12)}`,
    IL_DEV_S3_SECRET: hex(32),
    IL_DEV_GARAGE_RPC_SECRET: hex(32),
  };
  mkdirSync(path.dirname(credsFile), { recursive: true, mode: 0o700 });
  const text = `# Credenciais dos serviços locais do Interview Lab (scripts/dev-services.mjs). Só desenvolvimento.\n${CRED_NAMES.map((n) => `${n}=${creds[n]}`).join('\n')}\n`;
  writeFileSync(credsFile, text, { mode: 0o600 });
  chmodSync(credsFile, 0o600);
  return creds;
}

/**
 * Endereços dos serviços locais (do docker-compose.dev.yml) e credenciais (do arquivo do usuário).
 * `databaseUrl(nome)` monta a URL de outro banco no mesmo Postgres (os testes criam o deles).
 */
export function devServices() {
  const doc = parse(readFileSync(composeFile, 'utf8'));
  const db = doc.services.db;
  const st = doc.services.storage;
  const region = /s3_region\s*=\s*"([^"]+)"/.exec(doc.configs.garage.content)?.[1] ?? 'garage';
  const dbPort = hostPort(db);
  const creds = readCredentials();
  if (!creds) throw new Error(`As credenciais dos serviços locais ainda não existem (${credsFile}). ${START_HINT}`);
  const user = encodeURIComponent(db.environment.POSTGRES_USER);
  const pass = encodeURIComponent(creds.IL_DEV_DB_PASSWORD);
  const databaseUrl = (name = db.environment.POSTGRES_DB, port = dbPort) => `postgres://${user}:${pass}@127.0.0.1:${port}/${name}`;
  return {
    project: doc.name,
    db: { host: '127.0.0.1', port: dbPort, database: db.environment.POSTGRES_DB },
    databaseUrl,
    s3: {
      endpoint: `http://127.0.0.1:${hostPort(st)}`,
      port: hostPort(st),
      region,
      accessKeyId: creds.IL_DEV_S3_ACCESS_KEY,
      secretAccessKey: creds.IL_DEV_S3_SECRET,
      bucket: st.environment.GARAGE_DEFAULT_BUCKET,
    },
  };
}

/** Variáveis do servidor para usar os serviços locais (o que vai no `.env.local`). */
export function devServicesEnv() {
  const s = devServices();
  return {
    DATABASE_URL: s.databaseUrl(),
    S3_ENDPOINT: s.s3.endpoint,
    S3_REGION: s.s3.region,
    S3_ACCESS_KEY_ID: s.s3.accessKeyId,
    S3_SECRET_ACCESS_KEY: s.s3.secretAccessKey,
    S3_BUCKET: s.s3.bucket,
  };
}

/** Roda o compose com as credenciais no ambiente (para derrubar, sem elas, basta um valor qualquer). */
function compose(args, creds = readCredentials() ?? Object.fromEntries(CRED_NAMES.map((n) => [n, '-']))) {
  const env = { ...process.env, ...creds, [VIA_SCRIPT]: '1' };
  const plugin = spawnSync('docker', ['compose', 'version'], { stdio: 'ignore' });
  if (plugin.error) {
    console.error('[services] o comando `docker` não foi encontrado. Instale o Docker (ou o colima) e tente de novo.');
    return 1;
  }
  if (plugin.status === 0) {
    return spawnSync('docker', ['compose', '-f', composeFile, ...args], { stdio: 'inherit', env }).status ?? 1;
  }
  console.log('[services] `docker compose` não está instalado: usando o compose da imagem docker:cli.');
  const r = spawnSync(
    'docker',
    // `-e NOME` sem valor: o container do compose recebe a variável do ambiente deste processo.
    ['run', '--rm', '-i', ...[...CRED_NAMES, VIA_SCRIPT].flatMap((k) => ['-e', k]), '-v', '/var/run/docker.sock:/var/run/docker.sock', 'docker:cli', 'compose', '-f', '-', ...args],
    { input: readFileSync(composeFile), stdio: ['pipe', 'inherit', 'inherit'], env },
  );
  return r.status ?? 1;
}

function printEnv() {
  const lines = Object.entries(devServicesEnv()).map(([k, v]) => `${k}=${v}`);
  console.log(lines.join('\n'));
}

function main(cmd) {
  switch (cmd) {
    case 'start': {
      let creds = readCredentials();
      if (!creds) {
        // Volumes de uma subida anterior guardam as credenciais daquela vez: sem o arquivo, não há como entrar.
        const project = parse(readFileSync(composeFile, 'utf8')).name;
        if (spawnSync('docker', ['volume', 'inspect', `${project}_db-data`], { stdio: 'ignore' }).status === 0) {
          console.error(`[services] os volumes dos serviços locais existem, mas o arquivo de credenciais (${credsFile}) não. Rode \`npm run services:reset\` (apaga os dados locais) e suba de novo.`);
          return 1;
        }
        creds = createCredentials();
        console.log(`[services] credenciais locais sorteadas e guardadas em ${credsFile} (fora do repositório).`);
      }
      const code = compose(['up', '-d', '--wait'], creds);
      if (code !== 0) return code;
      const s = devServices();
      console.log(`[services] Postgres em 127.0.0.1:${s.db.port} e S3 (Garage) em ${s.s3.endpoint}, bucket "${s.s3.bucket}".`);
      const envFile = path.join(root, '.env.local');
      if (!existsSync(envFile) || !/^DATABASE_URL=/m.test(readFileSync(envFile, 'utf8'))) {
        console.log('[services] Para o `npm run dev` guardar os dados neles, ponha no .env.local as linhas de `npm run services:env`.');
      }
      return 0;
    }
    case 'stop':
      return compose(['down']);
    case 'reset': {
      const code = compose(['down', '-v']);
      if (code === 0) rmSync(credsFile, { force: true });
      return code;
    }
    case 'env':
      printEnv();
      return 0;
    default:
      console.error('Uso: node scripts/dev-services.mjs start | stop | reset | env');
      return 2;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv[2]));
}
