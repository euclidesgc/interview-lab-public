// Para conferir no navegador o login central sem o shared-login de verdade: sobe o login central falso
// (fake-login.mjs) e o servidor já construído apontando para ele, com dados numa pasta temporária.
//
//   npm run build && node src/server/dev/login-demo.mjs
//   abrir http://localhost:8788  (sempre `localhost`: o cookie do login falso é do nome da máquina)
//
// Contas do login falso: dono@example.test (cadastrada no Interview Lab) e visita@example.test (tem
// conta no login, mas não tem acesso: cai na tela de "sem acesso"). Portas: IL_DEMO_PORT (8788) e
// FAKE_LOGIN_PORT (8799). Nada daqui vale em produção (NODE_ENV=test, login falso, chave sorteada).

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFakeLogin } from './fake-login.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const port = Number(process.env.IL_DEMO_PORT ?? 8788);
const DONO = 'dono@example.test';
const VISITA = 'visita@example.test';

const fake = createFakeLogin();
fake.state.accounts.add(DONO).add(VISITA);
await fake.start(Number(process.env.FAKE_LOGIN_PORT ?? 8799));
const loginUrl = `http://localhost:${fake.port}`;
console.log(`[demo] login central falso em ${loginUrl}`);

const server = spawn(process.execPath, ['out/server/index.mjs'], {
  cwd: root,
  env: {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    NODE_ENV: 'test',
    PORT: String(port),
    LOGIN_URL: loginUrl,
    IL_PUBLIC_URL: `http://localhost:${port}`,
    SEED_ADMIN_EMAIL: DONO,
    SEED_ADMIN_NAME: 'Dona do Site',
    IL_SECRET: randomBytes(32).toString('hex'),
    IL_DATA_DIR: mkdtempSync(path.join(os.tmpdir(), 'il-login-demo-')),
    IL_AUTH_RECHECK_MS: process.env.IL_AUTH_RECHECK_MS ?? '5000',
  },
  stdio: 'inherit',
});
console.log(`[demo] Interview Lab em http://localhost:${port} (entra: ${DONO}; sem acesso: ${VISITA})`);

const stop = () => {
  server.kill('SIGTERM');
  void fake.stop().then(() => process.exit(0));
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
server.on('exit', (code) => {
  void fake.stop().then(() => process.exit(code ?? 0));
});
