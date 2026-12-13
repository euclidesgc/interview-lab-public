// Contadores de voz do /api/health sem modelos: um whisper-server falso (script Node) que devolve
// "german" na detecção automática de áudios longos, para exercitar a segunda passada.

import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const FAKE_WHISPER = `#!/usr/bin/env node
const http = require('node:http');
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
http.createServer((req, res) => {
  if (req.url === '/health') return res.end('ok');
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    const lang = /name="language"\\r\\n\\r\\n([a-z]+)/.exec(body.toString('latin1'))?.[1];
    const german = lang === 'auto' && body.length > 50000;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ text: 'ok', detected_language: german ? 'german' : 'english' }));
  });
}).listen(port, '127.0.0.1');
`;

export async function voiceStatsTests(ctx) {
  const { api, test, startServer, stopServer, dataDir } = ctx;
  await test('health: contadores do STT (transcrições, segunda passada, áudio, fila) com um whisper-server falso', async () => {
    const dir = path.join(dataDir, 'fake-whisper');
    mkdirSync(dir, { recursive: true });
    const bin = path.join(dir, 'whisper-server');
    writeFileSync(bin, FAKE_WHISPER);
    chmodSync(bin, 0o755);
    const model = path.join(dir, 'model.bin');
    writeFileSync(model, 'x');
    const srv = await startServer({
      NODE_ENV: 'test',
      IL_DEV_AUTH: '1',
      IL_DATA_DIR: path.join(dataDir, 'voice-stats'),
      IL_WEB_DIR: path.join(dataDir, 'no-web'),
      IL_WHISPER_BIN: bin,
      IL_WHISPER_MODEL: model,
    });
    try {
      const tone = (seconds) => {
        const f = new Float32Array(Math.round(16000 * seconds));
        for (let i = 0; i < f.length; i++) f[i] = 0.3 * Math.sin(i / 10);
        return Buffer.from(f.buffer);
      };
      const transcribe = async (buf) => {
        const r = await fetch(`${srv.base}/api/voice/transcribe`, {
          method: 'POST',
          headers: { Authorization: 'Bearer dev', 'Content-Type': 'application/octet-stream' },
          body: buf,
        });
        assert.equal(r.status, 200, await r.clone().text());
        return r.json();
      };
      const health = async () => (await (await fetch(`${srv.base}/api/health`)).json());
      const h0 = await health();
      assert.equal(h0.stt.total.transcriptions, 0);
      assert.equal(h0.tts.syntheses, 0);
      assert.equal(h0.tts.msPerAudioS, null);
      await transcribe(tone(1)); // detecção "english": 1 passada
      await transcribe(tone(2)); // "german": 2ª passada
      await transcribe(new Float32Array(16000)); // silêncio: não chama o Whisper e não conta
      const t = (await health()).stt.total;
      assert.equal(t.transcriptions, 2);
      assert.equal(t.secondPass, 1);
      assert.equal(t.audioS, 3);
      assert.ok(t.processingMs > 0);
      assert.equal(t.queueWait.count, 2);
      assert.ok(t.queueWait.maxMs >= t.queueWait.avgMs);
      assert.ok(!/ok/.test(JSON.stringify((await health()).stt.total)), 'sem texto no agregado');
    } finally {
      await stopServer(srv);
    }
  });
}
