// Decisão de idioma da transcrição, sem modelos: um whisper-server falso (script Node) que imita o
// Whisper de verdade. Decodificar inglês como "pt" sai TRADUZIDO para o português (com pontuação baixa),
// e decodificar português como "en" sai traduzido para o inglês. O servidor tem de devolver a fala no
// idioma em que foi dita. O falso registra os idiomas pedidos em cada chamada.

import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

// O "áudio" diz o caso pela duração: 1 s = inglês com sotaque (detectado pt), 2 s = português,
// 3 s = inglês detectado como espanhol, 4 s = inglês detectado como inglês.
const FAKE_WHISPER = `#!/usr/bin/env node
const http = require('node:http');
const fs = require('node:fs');
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
const LOG = process.env.FAKE_WHISPER_LOG;
const seg = (lp) => [{ start: 0, end: 1, avg_logprob: lp }];
const CASES = {
  1: { detect: 'portuguese', en: ['Hello Sarah, my name is Euclides.', -0.07], pt: ['Olá Sarah, meu nome é Euclides.', -0.31] },
  2: { detect: 'portuguese', en: ['I did not understand the question.', -0.39], pt: ['Não entendi a pergunta.', -0.18] },
  3: { detect: 'spanish', en: ['My stack is mobile engineering.', -0.22], pt: ['Minha stack é engenharia mobile.', -0.52] },
  4: { detect: 'english', en: ['I work with Flutter.', -0.05], pt: ['Eu trabalho com Flutter.', -0.4] },
};
http.createServer((req, res) => {
  if (req.url === '/health') return res.end('ok');
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    const field = (n) => new RegExp('name="' + n + '"\\\\r\\\\n\\\\r\\\\n([^\\\\r]*)').exec(body.toString('latin1'))?.[1];
    const lang = field('language');
    // WAV de 16 bits a 16 kHz: 32 000 bytes por segundo, mais o cabeçalho.
    const seconds = Math.round((body.length - 2000) / 32000);
    const c = CASES[seconds];
    res.setHeader('content-type', 'application/json');
    if (!c) return res.end(JSON.stringify({ text: '', language: 'english', segments: [] })); // aquecimento
    if (LOG) fs.appendFileSync(LOG, seconds + ':' + lang + '\\n');
    const as = lang === 'auto' ? (c.detect === 'english' ? 'en' : c.detect === 'portuguese' ? 'pt' : null) : lang;
    if (!as) return res.end(JSON.stringify({ text: 'Mi stack es ingeniería móvil.', language: c.detect, segments: seg(-0.3) }));
    const [text, lp] = c[as];
    res.end(JSON.stringify({ text, language: c.detect, segments: seg(lp) }));
  });
}).listen(port, '127.0.0.1');
`;

export async function sttLanguageTests(ctx) {
  const { test, startServer, stopServer, dataDir } = ctx;
  await test('voz: fala em inglês sai em inglês e em português sai em português, nunca traduzida (whisper-server falso)', async () => {
    const dir = path.join(dataDir, 'fake-whisper-lang');
    mkdirSync(dir, { recursive: true });
    const bin = path.join(dir, 'whisper-server');
    writeFileSync(bin, FAKE_WHISPER);
    chmodSync(bin, 0o755);
    const model = path.join(dir, 'model.bin');
    writeFileSync(model, 'x');
    const log = path.join(dir, 'calls.log');
    writeFileSync(log, '');
    const srv = await startServer({
      NODE_ENV: 'test',
      IL_DEV_AUTH: '1',
      IL_DATA_DIR: path.join(dataDir, 'stt-language'),
      IL_WEB_DIR: path.join(dataDir, 'no-web'),
      IL_WHISPER_BIN: bin,
      IL_WHISPER_MODEL: model,
      FAKE_WHISPER_LOG: log,
    });
    try {
      const transcribe = async (seconds) => {
        const f = new Float32Array(16000 * seconds);
        for (let i = 0; i < f.length; i++) f[i] = 0.3 * Math.sin(i / 10);
        const r = await fetch(`${srv.base}/api/voice/transcribe`, {
          method: 'POST',
          headers: { Authorization: 'Bearer dev', 'Content-Type': 'application/octet-stream' },
          body: Buffer.from(f.buffer),
        });
        assert.equal(r.status, 200, await r.clone().text());
        const j = await r.json();
        return [j.language, j.text];
      };
      assert.deepEqual(await transcribe(1), ['en', 'Hello Sarah, my name is Euclides.']);
      assert.deepEqual(await transcribe(2), ['pt', 'Não entendi a pergunta.']);
      assert.deepEqual(await transcribe(3), ['en', 'My stack is mobile engineering.']);
      assert.deepEqual(await transcribe(4), ['en', 'I work with Flutter.']);
      // Inglês detectado: uma passada só. Português: mais a de inglês. Outro idioma: en e pt.
      assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['1:auto', '1:en', '2:auto', '2:en', '3:auto', '3:en', '3:pt', '4:auto']);
    } finally {
      await stopServer(srv);
    }
  });
}
