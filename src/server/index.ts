// Servidor da versão web do Interview Lab (Node 24+, só módulos nativos).
//
//   PORT=8787 IL_DEV_AUTH=1 node out/server/index.mjs        (desenvolvimento: `npm run web:dev`)
//   NODE_ENV=production LOGIN_URL=... IL_PUBLIC_URL=... IL_SECRET=... DATABASE_URL=... S3_*=... node out/server/index.mjs
//
// Variáveis: ver src/server/config.ts.

import http from 'node:http';
import { createApp } from './app';
import { loadConfig } from './config';
import type { PostgresBackend } from './postgres';
import { LocalStorage, type Storage } from './storage';
import { seedThemeContent } from './themeContent';
import type { UserDirectory } from './users';

let config;
try {
  config = loadConfig();
} catch (e) {
  console.error(`[server] ${(e as Error).message}`);
  process.exit(1);
}

if (!config.secretFromEnv) {
  console.warn('[server] aviso: IL_SECRET não definido; os links das gravações deixam de valer a cada reinício.');
}

// Antes de aceitar qualquer pedido, o armazenamento fica pronto: com o Postgres e o S3, migrations,
// usuários iniciais e conferência do bucket (postgres/index.ts). Sem eles, os dados ficam em disco.
let storage: Storage | undefined;
let users: UserDirectory | undefined;
let resend: (() => Promise<void>) | null = null;
let postgres: PostgresBackend | null = null;
if (config.storage === 'postgres') {
  try {
    // Carregado só aqui: com os dados em disco o servidor nem abre o driver do Postgres e o SDK do S3.
    const { preparePostgres } = await import('./postgres');
    postgres = await preparePostgres(config, (m) => console.log(`[dados] ${m}`));
    storage = postgres.storage;
    users = postgres.users;
    resend = postgres.resend;
  } catch (e) {
    console.error(`[server] não foi possível preparar o Postgres e o S3: ${(e as Error).message}`);
    process.exit(1);
  }
}

storage ??= new LocalStorage(config.dataDir);

// Temas: a cada subida, o conteúdo embutido (YAML) que o armazenamento ainda não tem vai para ele, sem
// alterar o que existe (regra em src/server/themeContent.ts). Se falhar, o servidor sobe mesmo assim:
// as entrevistas vêm do que já está gravado ou dos YAML (e o log diz).
try {
  console.log(`[dados] ${await seedThemeContent(storage, config.contentDir)}`);
} catch (e) {
  console.error(`[dados] não foi possível gravar o conteúdo inicial (temas): ${(e as Error).message}`);
}

const app = createApp(config, { storage, users });
const server = http.createServer((req, res) => void app.handler(req, res));
// As chamadas do agente ficam penduradas até IL_MCP_POLL_MS; os proxies costumam fechar conexões
// paradas por 60 s ou mais, então o keep-alive fica um pouco acima disso.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 70_000;

server.listen(config.port, config.host, () => {
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : config.port;
  console.log(
    `[server] Interview Lab em http://${config.host}:${port} ` +
      `(${config.production ? 'produção' : 'desenvolvimento'}; login: ${config.login ? 'central' : ''}${config.login && config.devAuth ? ' + ' : ''}${config.devAuth ? 'dev' : ''}; ` +
      `dados: ${config.storage === 'postgres' ? 'Postgres + S3' : 'disco'}; ` +
      `SPA: ${app.staticEnabled ? 'sim' : 'não'}; MCP: ${config.publicUrl}/mcp)`,
  );
  // Sessões que ficaram em disco da última execução (envio interrompido): reenvia em segundo plano.
  void resend?.();
});

let closing = false;
function shutdown(signal: string) {
  if (closing) return;
  closing = true;
  console.log(`[server] ${signal}: encerrando`);
  app.shutdown(); // salva as sessões em andamento e avisa os agentes
  // Com o Postgres: dá um instante para os envios que o encerramento disparou e fecha o pool. O que
  // não der tempo fica na pasta de trabalho e a próxima subida reenvia.
  const closed = postgres ? postgres.close(2000).catch(() => {}) : Promise.resolve();
  server.close(() => void closed.then(() => process.exit(0)));
  server.closeAllConnections();
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
