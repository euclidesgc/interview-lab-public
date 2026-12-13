// POST /api/voice/phonemes: login, validação, limite de tamanho e de taxa, e os fonemas pt-BR (a fala
// da coach sintetizada no navegador). Usa o servidor principal do e2e; o teste do limite vai por último,
// porque esgota a cota do usuário `dev` nesta rota.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { startServer, stopServer } from './e2e-helpers.mjs';

function hasEspeak() {
  try {
    execFileSync(process.env.IL_ESPEAK_BIN || 'espeak-ng', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export async function voicePhonemesTests(ctx) {
  const { base, root, dataDir, api, test } = ctx;
  const post = (body, token = 'dev') => api('POST', '/api/voice/phonemes', body, token);

  await test('phonemes: sem login 401, corpo inválido 400, frase longa demais 413', async () => {
    assert.equal((await post({ text: 'Olá.' }, null)).status, 401);
    for (const body of [{}, { text: 42 }, null, []]) assert.equal((await post(body)).status, 400, JSON.stringify(body));
    assert.equal((await post({ text: 'a'.repeat(2001) })).status, 413);
    assert.equal((await post({ text: 'a'.repeat(20_000) })).status, 413);
  });

  if (hasEspeak()) {
    await test('phonemes: devolve os fonemas pt-BR por pedaço, com a mesma limpeza da síntese', async () => {
      const r = await post({ text: '**Olá!** Fale do seu deploy.' });
      assert.equal(r.status, 200);
      assert.equal(r.json.chunks.length, 1);
      assert.match(r.json.chunks[0], /^ol.*[!].+[.]$/);
      assert.ok(!r.json.chunks[0].includes('*'));
      assert.deepEqual((await post({ text: '   ' })).json, { chunks: [] });
    });
  } else console.log('skip phonemes: fonemas (sem espeak-ng)');

  await test('phonemes: sem espeak-ng no servidor, 503 com mensagem fixa', async () => {
    const other = await startServer(root, { NODE_ENV: 'test', IL_DEV_AUTH: '1', IL_DATA_DIR: dataDir, IL_ESPEAK_BIN: '/nonexistent/espeak-ng' });
    try {
      const r = await fetch(`${other.base}/api/voice/phonemes`, {
        method: 'POST',
        headers: { Authorization: 'Bearer dev', 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'palavra-secreta' }),
      });
      assert.equal(r.status, 503);
      const body = await r.text();
      assert.match(body, /espeak-ng/);
      assert.ok(!body.includes('palavra-secreta'));
      assert.ok(!other.log().includes('palavra-secreta'), 'texto fora do log');
    } finally {
      await stopServer(other);
    }
  });

  await test('phonemes: limite por usuário responde 429 com Retry-After', async () => {
    // Só pontuação: conta no limite sem rodar o espeak.
    let limited = null;
    for (let i = 0; i < 130 && !limited; i++) {
      const r = await post({ text: '.' });
      if (r.status === 429) limited = r;
      else assert.equal(r.status, 200);
    }
    assert.ok(limited, 'deveria limitar antes de 130 pedidos');
    assert.ok(Number(limited.headers.get('retry-after')) > 0);
  });
}
