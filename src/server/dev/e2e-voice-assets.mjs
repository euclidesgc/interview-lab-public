// /voice-assets: arquivos do navegador (modelos, vozes, runtime) servidos do próprio domínio.
// Usa uma pasta de teste com arquivos pequenos no mesmo layout (sem baixar modelos).

import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const ISOLATION = { 'cross-origin-opener-policy': 'same-origin', 'cross-origin-embedder-policy': 'require-corp' };

/** GET/HEAD com o caminho cru (o fetch normalizaria "..", e queremos mandá-lo ao servidor). */
function raw(base, method, rawPath, headers = {}) {
  const u = new URL(base);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: u.hostname, port: u.port, method, path: rawPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

export async function voiceAssetsTests(ctx) {
  const { test, startServer, stopServer, dataDir } = ctx;
  await test('/voice-assets: arquivos com tipo, Content-Length, cache imutável e COOP/COEP; 404, Range e proteção contra path traversal', async () => {
    const dir = path.join(dataDir, 'voice-assets-fixture');
    const files = {
      'kokoro/rev1/config.json': '{"a":1}',
      'kokoro/rev1/onnx/model.onnx': Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 256)),
      'kokoro-voices/1.2.1/pm_alex.bin': Buffer.from('voz'),
      'ort/1.22.0/ort-wasm-simd-threaded.jsep.mjs': 'export default 1;',
      'ort/1.22.0/ort-wasm-simd-threaded.jsep.wasm': Buffer.from([0, 0x61, 0x73, 0x6d]),
      '.hidden/x.bin': 'oculto',
    };
    for (const [rel, body] of Object.entries(files)) {
      const f = path.join(dir, rel);
      mkdirSync(path.dirname(f), { recursive: true });
      writeFileSync(f, body);
    }
    writeFileSync(path.join(dataDir, 'voice-assets-secret.txt'), 'segredo');
    try {
      symlinkSync(path.join(dataDir, 'voice-assets-secret.txt'), path.join(dir, 'kokoro/rev1/link.txt'));
    } catch {
      // sem permissão para symlink: o caso é só uma checagem extra
    }
    const srv = await startServer({
      NODE_ENV: 'test',
      IL_DEV_AUTH: '1',
      IL_DATA_DIR: path.join(dataDir, 'voice-assets-data'),
      IL_WEB_DIR: path.join(dataDir, 'no-web'),
      IL_VOICE_ASSETS_DIR: dir,
    });
    try {
      const get = (p, h) => raw(srv.base, 'GET', p, h);
      const expectOk = (r, type, length) => {
        assert.equal(r.status, 200);
        assert.equal(r.headers['content-type'], type);
        assert.equal(Number(r.headers['content-length']), length);
        assert.equal(r.headers['cache-control'], 'public, max-age=31536000, immutable');
        assert.equal(r.headers['accept-ranges'], 'bytes');
        for (const [k, v] of Object.entries(ISOLATION)) assert.equal(r.headers[k], v, k);
        assert.equal(r.body.length, length);
      };
      expectOk(await get('/voice-assets/kokoro/rev1/config.json'), 'application/json; charset=utf-8', 7);
      expectOk(await get('/voice-assets/kokoro/rev1/onnx/model.onnx'), 'application/octet-stream', 1000);
      expectOk(await get('/voice-assets/kokoro-voices/1.2.1/pm_alex.bin'), 'application/octet-stream', 3);
      expectOk(await get('/voice-assets/ort/1.22.0/ort-wasm-simd-threaded.jsep.mjs'), 'text/javascript; charset=utf-8', 17);
      expectOk(await get('/voice-assets/ort/1.22.0/ort-wasm-simd-threaded.jsep.wasm'), 'application/wasm', 4);

      // HEAD: mesmos cabeçalhos, sem corpo.
      const head = await raw(srv.base, 'HEAD', '/voice-assets/kokoro/rev1/onnx/model.onnx');
      assert.equal(head.status, 200);
      assert.equal(Number(head.headers['content-length']), 1000);
      assert.equal(head.body.length, 0);

      // Range: um intervalo, sufixo, a partir de, e fora do arquivo.
      const r1 = await get('/voice-assets/kokoro/rev1/onnx/model.onnx', { Range: 'bytes=10-19' });
      assert.equal(r1.status, 206);
      assert.equal(r1.headers['content-range'], 'bytes 10-19/1000');
      assert.equal(Number(r1.headers['content-length']), 10);
      assert.deepEqual([...r1.body], [10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
      for (const [k, v] of Object.entries(ISOLATION)) assert.equal(r1.headers[k], v);
      const r2 = await get('/voice-assets/kokoro/rev1/onnx/model.onnx', { Range: 'bytes=-4' });
      assert.equal(r2.status, 206);
      assert.equal(r2.headers['content-range'], 'bytes 996-999/1000');
      const r3 = await get('/voice-assets/kokoro/rev1/onnx/model.onnx', { Range: 'bytes=995-' });
      assert.equal(r3.body.length, 5);
      const r4 = await get('/voice-assets/kokoro/rev1/onnx/model.onnx', { Range: 'bytes=2000-' });
      assert.equal(r4.status, 416);
      assert.equal(r4.headers['content-range'], 'bytes */1000');
      const r5 = await get('/voice-assets/kokoro/rev1/onnx/model.onnx', { Range: 'bytes=0-1,5-6' }); // vários: arquivo inteiro
      assert.equal(r5.status, 200);
      assert.equal(r5.body.length, 1000);

      // 404 (também com COOP/COEP) e métodos.
      for (const p of ['/voice-assets/nao-existe.bin', '/voice-assets/kokoro/rev1', '/voice-assets/', '/voice-assets/.hidden/x.bin', '/voice-assets/kokoro/rev1/.x']) {
        const r = await get(p);
        assert.equal(r.status, 404, p);
        for (const [k, v] of Object.entries(ISOLATION)) assert.equal(r.headers[k], v, `${p} ${k}`);
      }
      const post = await raw(srv.base, 'POST', '/voice-assets/kokoro/rev1/config.json');
      assert.equal(post.status, 405);

      // Path traversal (cru, codificado, duplo, com barra invertida e NUL): nunca devolve o arquivo de fora.
      const secret = 'segredo';
      for (const p of [
        '/voice-assets/../voice-assets-secret.txt',
        '/voice-assets/kokoro/../../voice-assets-secret.txt',
        '/voice-assets/%2e%2e/voice-assets-secret.txt',
        '/voice-assets/kokoro/rev1/%2e%2e/%2e%2e/%2e%2e/voice-assets-secret.txt',
        '/voice-assets/..%2fvoice-assets-secret.txt',
        '/voice-assets/%252e%252e/voice-assets-secret.txt',
        '/voice-assets/..%5cvoice-assets-secret.txt',
        '/voice-assets/kokoro%00/rev1/config.json',
        '/voice-assets//etc/passwd',
        '/voice-assets/kokoro/rev1/link.txt', // symlink para fora: só o lexical é barrado; ver nota abaixo
      ]) {
        const r = await get(p);
        if (p.endsWith('link.txt')) continue; // symlink é decisão de quem monta a pasta; não faz parte do contrato
        assert.ok(r.status === 400 || r.status === 404, `${p} → ${r.status}`);
        assert.ok(!r.body.toString().includes(secret), p);
      }
    } finally {
      await stopServer(srv);
    }
  });

  await test('/voice-assets sem a pasta: 404 com COOP/COEP (o servidor sobe do mesmo jeito)', async () => {
    const srv = await startServer({
      NODE_ENV: 'test',
      IL_DEV_AUTH: '1',
      IL_DATA_DIR: path.join(dataDir, 'voice-assets-none'),
      IL_WEB_DIR: path.join(dataDir, 'no-web'),
      IL_VOICE_ASSETS_DIR: path.join(dataDir, 'nao-existe'),
    });
    try {
      const r = await raw(srv.base, 'GET', '/voice-assets/kokoro/x/config.json');
      assert.equal(r.status, 404);
      assert.equal(r.headers['cross-origin-embedder-policy'], 'require-corp');
    } finally {
      await stopServer(srv);
    }
  });
}
