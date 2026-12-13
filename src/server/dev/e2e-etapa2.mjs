// Testes da Etapa 2 (voz e gravação no servidor), chamados pelo e2e.mjs. Sem Claude de verdade.
//
// Voz: precisa do whisper-server e do espeak-ng no PATH e dos modelos (IL_WHISPER_MODEL e
// IL_KOKORO_DIR; sem eles, procura models/ no checkout e no checkout principal do git). Sem os
// modelos, os testes de voz aparecem como PULADO. Os áudios de entrada saem do `say` do macOS
// (inglês e, como entrada de teste, a voz Luciana em português); sem o `say`, também são pulados.
// Gravação: um WebM de verdade do MediaRecorder do Chromium (fixtures/chamada-curta.webm, ~5 s, sem
// duração), mandado em pedaços fora de ordem.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { authHeaders, bigWebm, client, recordedCall, recordingEnd, until } from './e2e-helpers.mjs';
import { createFakeLogin } from './fake-login.mjs';
import { sttLanguageTests } from './e2e-stt-language.mjs';

const MODEL_FILE = path.join('whisper', 'ggml-large-v3-turbo-q5_0.bin');
const KOKORO_FILE = path.join('kokoro', 'onnx-community', 'Kokoro-82M-v1.0-ONNX', 'onnx', 'model_quantized.onnx');

/** Pasta models/ com o Whisper e o Kokoro: do ambiente, deste checkout ou do checkout principal. */
export function findModels(root) {
  const fromEnv = process.env.IL_WHISPER_MODEL && process.env.IL_KOKORO_DIR;
  if (fromEnv) return { whisper: process.env.IL_WHISPER_MODEL, kokoro: process.env.IL_KOKORO_DIR };
  const candidates = [path.join(root, 'models')];
  try {
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: root, encoding: 'utf8' }).trim();
    candidates.push(path.join(path.dirname(common), 'models'));
  } catch {
    // sem git
  }
  for (const dir of candidates) {
    if (existsSync(path.join(dir, MODEL_FILE)) && existsSync(path.join(dir, KOKORO_FILE))) {
      return { whisper: path.join(dir, MODEL_FILE), kokoro: path.join(dir, 'kokoro') };
    }
  }
  return null;
}

/** WAV PCM 16 bits mono → Float32Array + taxa. */
function wavToF32(file) {
  const b = readFileSync(file);
  let off = 12;
  let data = null;
  let rate = 0;
  while (off + 8 <= b.length) {
    const id = b.toString('ascii', off, off + 4);
    const sz = b.readUInt32LE(off + 4);
    if (id === 'fmt ') rate = b.readUInt32LE(off + 12);
    if (id === 'data') data = b.subarray(off + 8, off + 8 + sz);
    off += 8 + sz + (sz & 1);
  }
  const f = new Float32Array(data.length / 2);
  for (let i = 0; i < f.length; i++) f[i] = data.readInt16LE(i * 2) / 32768;
  return { f, rate };
}

function sayWav(dir, name, voice, text) {
  const file = path.join(dir, `${name}.wav`);
  execFileSync('/usr/bin/say', ['-v', voice, '-o', file, '--data-format=LEI16@16000', text]);
  return file;
}

export async function etapa2Tests(ctx) {
  const { base, api, openEvents, test, sleep, FakeAgent, startServer, stopServer, root, dataDir, T, models, newToken } = ctx;
  const MCP = `${base}/mcp`;
  const skip = (name, why) => {
    ctx.results.push({ name, ok: true, skipped: true });
    console.log(`PULADO ${name} (${why})`);
  };
  const metrics = {};
  ctx.metrics = metrics;

  // -------------------------------------------------------------------------
  // Voz
  const canSay = existsSync('/usr/bin/say');
  const wavDir = path.join(dataDir, 'wav');
  mkdirSync(wavDir, { recursive: true });

  await sttLanguageTests(ctx); // decisão de idioma com um whisper-server falso: roda sem os modelos

  if (!models) {
    skip('voz: warmup, transcrição e fala', 'sem os modelos do Whisper e do Kokoro');
  } else {
    await test('voz: status antes do warmup, warmup sobe o Whisper e o Kokoro', async () => {
      const s0 = await api('GET', '/api/voice/status');
      assert.equal(s0.status, 200);
      assert.ok(['off', 'starting', 'ready'].includes(s0.json.stt));
      const t0 = Date.now();
      const s = await api('POST', '/api/voice/warmup');
      metrics.warmupMs = Date.now() - t0;
      assert.equal(s.json.stt, 'ready', s.json.sttError);
      assert.equal(s.json.tts, 'ready', s.json.ttsError);
      const again = Date.now();
      assert.equal((await api('POST', '/api/voice/warmup')).json.stt, 'ready');
      assert.ok(Date.now() - again < 1000, 'o segundo warmup é imediato (modelos carregados)');
    });

    const transcribe = (f, q = '') =>
      fetch(`${base}/api/voice/transcribe${q}`, {
        method: 'POST',
        headers: { Authorization: 'Bearer dev', 'Content-Type': 'application/octet-stream' },
        body: Buffer.from(f.buffer, f.byteOffset, f.byteLength),
      });

    if (!canSay) skip('voz: transcrição en/pt', 'sem o say do macOS');
    else
      await test('voz: transcreve inglês e português (say) com a língua certa; silêncio e corpo grande', async () => {
        const en = wavToF32(sayWav(wavDir, 'en', 'Samantha', 'Hi Angela, I have three years of experience as a backend developer working with Node and TypeScript.'));
        const pt = wavToF32(sayWav(wavDir, 'pt', 'Luciana', 'Eu não sei como falar aviso prévio em inglês, você pode me ajudar?'));
        assert.equal(en.rate, 16000);
        for (const [name, w, lang, words] of [
          ['en', en, 'en', /experience/i],
          ['pt', pt, 'pt', /aviso prévio/i],
        ]) {
          const t0 = Date.now();
          const r = await transcribe(w.f);
          assert.equal(r.status, 200);
          const j = await r.json();
          metrics[`stt_${name}`] = { audioS: +(w.f.length / 16000).toFixed(2), serverMs: j.ms, roundTripMs: Date.now() - t0 };
          assert.equal(j.language, lang, JSON.stringify(j));
          assert.match(j.text, words);
        }
        const silence = await (await transcribe(new Float32Array(16000))).json();
        assert.deepEqual([silence.text, silence.language], ['', null]);
        // Acima de 120 s: 413 (o limite vem antes de ler o corpo inteiro).
        const big = await fetch(`${base}/api/voice/transcribe`, {
          method: 'POST',
          headers: { Authorization: 'Bearer dev', 'Content-Type': 'application/octet-stream' },
          body: Buffer.alloc(121 * 16000 * 4),
        });
        assert.equal(big.status, 413);
        assert.equal((await transcribe(en.f.subarray(0, 100)).then((r) => r.status)), 200);
        const noAuth = await fetch(`${base}/api/voice/transcribe`, { method: 'POST', body: Buffer.alloc(8) });
        assert.equal(noAuth.status, 401);
      });

    const speak = async (text, mode, b = base, token = 'dev') => {
      const t0 = Date.now();
      const r = await fetch(`${b}/api/voice/speak`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, mode }),
      });
      const buf = Buffer.from(await r.arrayBuffer());
      const sr = Number(r.headers.get('x-sample-rate'));
      return {
        status: r.status,
        buf,
        sr,
        seconds: sr ? buf.length / 2 / sr : 0,
        synthMs: Number(r.headers.get('x-synth-ms')),
        totalMs: Date.now() - t0,
        voice: r.headers.get('x-voice'),
        error: r.status === 200 ? null : JSON.parse(buf.toString('utf8')).error,
      };
    };

    await test('voz: fala em inglês (af_heart) e a coach em pt-BR (pm_alex, espeak-ng): PCM não vazio e duração plausível', async () => {
      const en = [
        'Hi, I am Angela, and I will be conducting your screening call today.',
        'Could you tell me a little bit about your current role?',
        'Great, thanks for sharing that.',
      ];
      const pt = [
        'Tudo bem, vamos treinar essa resposta juntos.',
        'Para dizer aviso prévio em inglês, use notice period.',
        'Agora tente de novo, com calma.',
      ];
      metrics.tts = [];
      for (const [mode, list, voice] of [
        ['interview', en, 'af_heart'],
        ['coach', pt, 'pm_alex'],
      ]) {
        for (const text of list) {
          const r = await speak(text, mode);
          assert.equal(r.status, 200, r.error);
          assert.equal(r.sr, 24000);
          assert.equal(r.voice, voice);
          // ~6 a 25 caracteres por segundo de fala
          assert.ok(r.seconds > text.length / 25 && r.seconds < text.length / 6, `${r.seconds}s para ${text.length} caracteres`);
          let peak = 0;
          for (let i = 0; i < r.buf.length; i += 2) peak = Math.max(peak, Math.abs(r.buf.readInt16LE(i)));
          assert.ok(peak > 3000, 'tem som');
          metrics.tts.push({ mode, chars: text.length, audioS: +r.seconds.toFixed(2), synthMs: r.synthMs, totalMs: r.totalMs });
        }
      }
      const empty = await speak('**', 'interview');
      assert.equal(empty.status, 200);
      assert.equal(empty.buf.length, 0);
      assert.equal((await api('POST', '/api/voice/speak', { text: 'x', mode: 'shout' })).status, 400);
    });

    await test('voz: elenco Nova entrevista → am_michael; Ember coach → pf_dora; sem espeak-ng → erro pt-BR só na coach', async () => {
      // Conteúdo temporário com o mesmo roteiro; o elenco vai no `cast` do início.
      const content = path.join(dataDir, 'content-nova');
      rmSync(content, { recursive: true, force: true });
      cpSync(path.join(root, 'content', 'roteiros'), path.join(content, 'roteiros'), { recursive: true });
      cpSync(path.join(root, 'content', 'shared'), path.join(content, 'shared'), { recursive: true });
      const env = (extra) => ({
        NODE_ENV: 'test',
        IL_DEV_AUTH: '1',
        IL_WEB_DIR: path.join(dataDir, 'no-web'),
        IL_CONTENT_DIR: content,
        IL_WHISPER_MODEL: models.whisper,
        IL_KOKORO_DIR: models.kokoro,
        ...extra,
      });
      for (const [label, extra, coachOk] of [
        ['nova', { IL_DATA_DIR: path.join(dataDir, 'nova') }, true],
        ['sem-espeak', { IL_DATA_DIR: path.join(dataDir, 'sem-espeak'), IL_ESPEAK_BIN: '/caminho/que/nao/existe/espeak-ng' }, false],
      ]) {
        const srv = await startServer(env(extra));
        try {
          const st = await fetch(`${srv.base}/api/interview/start`, {
            method: 'POST',
            headers: { Authorization: 'Bearer dev', 'Content-Type': 'application/json' },
            body: JSON.stringify({ roteiroId: 'mock-rapido-a1', cast: { interviewer: 'nova', coach: 'ember' } }),
          });
          assert.equal(st.status, 200);
          const en = await speak('Thanks for joining the call today.', 'interview', srv.base);
          assert.equal(en.status, 200, en.error);
          assert.equal(en.voice, 'am_michael');
          assert.ok(en.seconds > 0.8);
          const coach = await speak('Vamos tentar de novo, com calma.', 'coach', srv.base);
          if (coachOk) {
            assert.equal(coach.status, 200, coach.error);
            assert.equal(coach.voice, 'pf_dora');
            assert.ok(coach.seconds > 0.8);
          } else {
            assert.equal(coach.status, 503);
            assert.match(coach.error, /espeak-ng/);
            assert.match(coach.error, /só em texto/);
            // E o inglês continua funcionando depois do erro.
            assert.equal((await speak('Still working.', 'interview', srv.base)).status, 200, label);
          }
        } finally {
          await stopServer(srv);
        }
      }
    });
  }

  // -------------------------------------------------------------------------
  // Gravação
  const fixture = readFileSync(path.join(root, 'src', 'server', 'dev', 'fixtures', 'chamada-curta.webm'));
  const pieces = [];
  const PIECE = 200_000;
  for (let i = 0; i < fixture.length; i += PIECE) pieces.push(fixture.subarray(i, Math.min(fixture.length, i + PIECE)));
  const sendChunk = (recId, seq, buf, token = 'dev', b = base) =>
    fetch(`${b}/api/recording/chunk?recId=${recId}&seq=${seq}`, {
      method: 'POST',
      headers: { ...authHeaders(token), 'Content-Type': 'application/octet-stream' },
      body: buf,
    });
  /** Ordem embaralhada fixa: 1,0,3,2,5,4,... (com o último repetido, como uma nova tentativa). */
  const shuffled = () => {
    const order = [];
    for (let i = 0; i < pieces.length; i += 2) {
      if (i + 1 < pieces.length) order.push(i + 1);
      order.push(i);
    }
    order.push(order.at(-1));
    return order;
  };

  const ev = openEvents();
  await ev.ready;
  let rec1 = null; // { recId, sessionId, info }

  const devSessions = path.join(dataDir, 'users', 'dev', 'sessions');
  /** Pasta (dentro de `sessions`) da gravação com este `recId` no gravacao.json. */
  const folderOfRec = (sessions, recId) =>
    readdirSync(sessions).find((f) => {
      try {
        return JSON.parse(readFileSync(path.join(sessions, f, 'gravacao.json'), 'utf8')).recId === recId;
      } catch {
        return false;
      }
    });

  // A opção "Gravar a chamada em vídeo" é de cada aluno e vem desligada. O aluno `dev` deste servidor
  // nunca mexeu nela: o teste abaixo confere o padrão e só então liga a opção, pela API, para os testes
  // de gravação que vêm depois (todos do aluno `dev` neste servidor).
  await test('gravação: a opção de gravar em vídeo vem desligada (begin com `record: true` responde `record: false`, pedaço recusado com 403, só a transcrição e as legendas); o aluno dev liga a opção para os testes de gravação abaixo', async () => {
    const settingsFile = path.join(dataDir, 'users', 'dev', 'settings.json');
    assert.deepEqual((await api('GET', '/api/settings')).json, { recordVideo: false, englishLevel: 'A1' });
    assert.ok(!existsSync(settingsFile), 'ninguém gravou a opção ainda');
    const b = await api('POST', '/api/recording/begin', { sessionId: null, record: true, mimeType: 'video/webm;codecs=vp9,opus' });
    assert.equal(b.status, 200);
    assert.deepEqual([b.json.ok, b.json.record], [true, false], 'pediu vídeo, mas a opção do aluno está desligada');
    const recId = b.json.recId;
    const began = await ev.waitFor((e) => e.type === 'recording' && e.info.recId === recId && e.info.state === 'recording', 3000, 'estado recording');
    assert.equal(began.info.video, false, 'o evento avisa que esta chamada não tem vídeo');
    assert.equal((await api('GET', '/api/recording/info')).json.video, false);
    const refused = await sendChunk(recId, 0, pieces[0]);
    assert.equal(refused.status, 403);
    assert.match((await refused.json()).error, /não está sendo gravada em vídeo/);
    assert.equal((await api('POST', '/api/recording/cue', { recId, cue: { turn: null, role: 'interviewer', mode: 'interview', text: 'Hi, I am Angela.', startMs: 200, endMs: 1500 } })).status, 200);
    assert.equal((await api('POST', '/api/recording/stop', { recId, measuredMs: 5200, chunks: pieces.length })).status, 200);
    const done = await ev.waitFor((e) => e.type === 'recording' && e.info.recId === recId && ['ready', 'error', 'off'].includes(e.info.state), 10000, 'fim da gravação');
    assert.equal(done.info.state, 'off', done.info.error);
    assert.equal(done.info.video, false);
    assert.equal(done.info.videoUrl, null);
    assert.equal(done.info.downloads.video, null);
    assert.match(done.info.downloads.vtt, /\/vtt\?.*&download=1$/, 'as legendas saem mesmo sem vídeo');
    const folder = folderOfRec(devSessions, recId);
    assert.ok(folder, 'a pasta da gravação de teste');
    assert.deepEqual(readdirSync(path.join(devSessions, folder)).sort(), ['gravacao.json', 'legendas.vtt', 'transcricao.md'], 'nenhum gravacao.webm');
    const meta = JSON.parse(readFileSync(path.join(devSessions, folder, 'gravacao.json'), 'utf8'));
    assert.deepEqual([meta.state, meta.hasVideo, meta.hasVtt, meta.bytes], ['off', false, true, 0]);

    // Preparação dos testes abaixo: o aluno dev liga a opção.
    const on = await api('PUT', '/api/settings', { recordVideo: true });
    assert.equal(on.status, 200);
    assert.deepEqual(on.json, { recordVideo: true, englishLevel: 'A1' });
    assert.deepEqual((await api('GET', '/api/settings')).json, { recordVideo: true, englishLevel: 'A1' });
    assert.deepEqual(JSON.parse(readFileSync(settingsFile, 'utf8')), { recordVideo: true, englishLevel: 'A1' });
  });

  await test('gravação: pedaços fora de ordem (WebM real do Chromium) → finalização com duração, VTT, MD e gravacao.json', async () => {
    const b = await api('POST', '/api/recording/begin', { sessionId: null, record: true, mimeType: 'video/webm;codecs=vp9,opus' });
    assert.equal(b.status, 200);
    assert.equal(b.json.ok, true);
    assert.equal(b.json.record, true, 'com a opção ligada, a chamada sai com vídeo');
    const recId = b.json.recId;
    const began = await ev.waitFor((e) => e.type === 'recording' && e.info.recId === recId && e.info.state === 'recording', 3000, 'estado recording');
    assert.equal(began.info.video, true, 'o evento avisa que esta chamada tem vídeo');
    assert.equal((await api('POST', '/api/recording/started', { recId, epochMs: Date.now() })).status, 200);
    for (const seq of shuffled()) assert.equal((await sendChunk(recId, seq, pieces[seq])).status, 200, `pedaço ${seq}`);
    const cue = (text, startMs, endMs, role = 'interviewer') => api('POST', '/api/recording/cue', { recId, cue: { turn: null, role, mode: 'interview', text, startMs, endMs } });
    assert.equal((await cue('Hi, I am Angela.', 200, 1500)).status, 200);
    assert.equal((await cue('Hello Angela!', 2000, 3200, 'student')).status, 200);
    assert.equal((await cue('', 0, 1)).status, 400, 'cue inválida');
    assert.equal((await api('POST', '/api/recording/stop', { recId, measuredMs: 5200, chunks: pieces.length })).status, 200);
    const t0 = Date.now();
    const ready = await ev.waitFor((e) => e.type === 'recording' && e.info.recId === recId && ['ready', 'error'].includes(e.info.state), 10000, 'estado ready');
    metrics.finalizeMs = Date.now() - t0;
    const info = ready.info;
    assert.equal(info.state, 'ready', info.error);
    assert.equal(info.video, true);
    assert.equal(info.seekable, true);
    assert.ok(Math.abs(info.durationMs - 5180) < 50, `duração ${info.durationMs}`);
    assert.match(info.videoUrl, new RegExp(`^/api/recordings/${recId}/video\\?u=dev&e=\\d+&s=[A-Za-z0-9_-]{43}$`));
    assert.match(info.downloads.vtt, /\/vtt\?.*&download=1$/);
    assert.match(info.vtt, /<v Angela>Hi, I am Angela\./);
    assert.ok(info.transcript.some((t) => t.speaker === 'student' && t.text === 'Hello Angela!'));
    const folder = folderOfRec(devSessions, recId);
    assert.match(folder, /-teste$/, 'a pasta da gravação de teste');
    const dir = path.join(devSessions, folder);
    for (const f of ['gravacao.webm', 'legendas.vtt', 'transcricao.md', 'gravacao.json']) assert.ok(existsSync(path.join(dir, f)), f);
    // O arquivo tem tudo o que chegou (em ordem) + o elemento Duration (11 bytes).
    assert.equal(statSync(path.join(dir, 'gravacao.webm')).size, fixture.length + 11);
    const meta = JSON.parse(readFileSync(path.join(dir, 'gravacao.json'), 'utf8'));
    assert.equal(meta.sessionId, recId);
    assert.equal(meta.hasVideo, true);
    // Info pelo GET também.
    const gi = await api('GET', '/api/recording/info');
    assert.equal(gi.json.recId, recId);
    assert.equal(gi.json.state, 'ready');
    assert.equal(gi.json.video, true);
    // Pedaço depois do fim: 409; recId de outro formato: 404.
    assert.equal((await sendChunk(recId, pieces.length, pieces[0])).status, 409);
    assert.equal((await sendChunk('nao-e-uuid', 0, pieces[0])).status, 404);
    rec1 = { recId, info, size: fixture.length + 11 };
  });

  await test('gravação: Range (206, sufixo, 416), download com Content-Disposition, URL assinada (sem login, adulterada, expirada)', async () => {
    assert.ok(rec1, 'precisa da gravação do teste anterior');
    const { recId, info, size } = rec1;
    const get = (url, headers = {}) => fetch(`${base}${url}`, { headers });
    // Sem login e sem assinatura: 401.
    assert.equal((await get(`/api/recordings/${recId}/video`)).status, 401);
    // Com o login (Bearer): 200 com o arquivo inteiro.
    const full = await get(`/api/recordings/${recId}/video`, { Authorization: 'Bearer dev' });
    assert.equal(full.status, 200);
    assert.equal(full.headers.get('accept-ranges'), 'bytes');
    assert.equal((await full.arrayBuffer()).byteLength, size);
    // Pela URL assinada, sem login.
    const r1 = await get(info.videoUrl, { Range: 'bytes=0-99' });
    assert.equal(r1.status, 206);
    assert.equal(r1.headers.get('content-range'), `bytes 0-99/${size}`);
    assert.equal(r1.headers.get('content-type'), 'video/webm');
    const head = Buffer.from(await r1.arrayBuffer());
    assert.equal(head.length, 100);
    assert.equal(head.readUInt32BE(0), 0x1a45dfa3, 'começa com o cabeçalho EBML');
    const mid = await get(info.videoUrl, { Range: `bytes=${Math.floor(size / 2)}-${Math.floor(size / 2) + 999}` });
    assert.equal(mid.status, 206);
    assert.equal((await mid.arrayBuffer()).byteLength, 1000);
    const tail = await get(info.videoUrl, { Range: 'bytes=-500' });
    assert.equal(tail.status, 206);
    assert.equal(tail.headers.get('content-range'), `bytes ${size - 500}-${size - 1}/${size}`);
    const open = await get(info.videoUrl, { Range: `bytes=${size - 10}-` });
    assert.equal((await open.arrayBuffer()).byteLength, 10);
    for (const bad of [`bytes=${size}-`, 'bytes=50-10', 'bytes=abc', 'items=0-1']) {
      const r = await get(info.videoUrl, { Range: bad });
      assert.equal(r.status, 416, bad);
      assert.equal(r.headers.get('content-range'), `bytes */${size}`);
    }
    // Downloads.
    const dl = await get(info.downloads.video);
    assert.equal(dl.status, 200);
    assert.match(dl.headers.get('content-disposition'), /^attachment; filename="entrevista-[0-9A-Za-z-]+\.webm"$/);
    await dl.arrayBuffer();
    const vtt = await get(info.downloads.vtt);
    assert.match(vtt.headers.get('content-type'), /^text\/vtt/);
    assert.match(await vtt.text(), /^WEBVTT/);
    const md = await get(info.downloads.md);
    assert.match(md.headers.get('content-disposition'), /\.md"$/);
    assert.match(await md.text(), /Hello Angela!/);
    // Adulterada: assinatura trocada, outro usuário, outra sessão com a mesma assinatura.
    const u = new URL(info.videoUrl, base);
    const tamper = (k, v) => {
      const x = new URL(u);
      x.searchParams.set(k, v);
      return x.pathname + x.search;
    };
    const sig = u.searchParams.get('s');
    const flipped = (sig[0] === 'A' ? 'B' : 'A') + sig.slice(1);
    assert.equal((await get(tamper('s', flipped))).status, 403);
    assert.equal((await get(tamper('u', 'outro'))).status, 403);
    assert.equal((await get(tamper('e', String(Number(u.searchParams.get('e')) + 3600)))).status, 403);
    const otherSession = u.pathname.replace(recId, '00000000-0000-4000-8000-000000000000') + u.search;
    assert.equal((await get(otherSession)).status, 403);
    // A assinatura não vale fora das rotas de mídia.
    assert.equal((await get(`/api/recording/info${u.search}`)).status, 401);
    assert.equal((await get(`/api/sessions${u.search}`)).status, 401);
    // Expirada (IL_MEDIA_URL_TTL_MS curto no teste).
    await sleep(T.mediaTtl + 1200);
    const exp = await get(info.videoUrl, { Range: 'bytes=0-1' });
    assert.equal(exp.status, 403);
    assert.match((await exp.json()).error, /expirou/);
    // Pedir de novo o info dá uma URL nova que funciona.
    const fresh = (await api('GET', '/api/recording/info')).json;
    assert.notEqual(fresh.videoUrl, info.videoUrl);
    assert.equal((await get(fresh.videoUrl, { Range: 'bytes=0-1' })).status, 206);
  });

  await test('gravação de uma entrevista sem `stop`: fecha no prazo depois do fim; aparece em Minhas entrevistas, sem as anotações', async () => {
    const s = await api('POST', '/api/interview/start', { roteiroId: 'mock-rapido-a1' });
    const sid = s.json.sessionId;
    const a = new FakeAgent({ url: MCP, token: globalThis.TOKEN });
    await a.connect();
    await a.prompt();
    const brief = await a.turn();
    let call = a.turn(a.replyFor(brief));
    await ev.waitFor((e) => e.type === 'interview' && e.event.sessionId === sid && e.event.type === 'state' && e.event.state === 'student_turn', 8000, 'student_turn');
    const b = await api('POST', '/api/recording/begin', { sessionId: sid, record: true, mimeType: 'video/webm;codecs=vp9,opus' });
    assert.equal(b.json.ok, true);
    assert.equal(b.json.record, true);
    const recId = b.json.recId;
    // Uma segunda gravação da mesma sessão é recusada (tela recarregada).
    assert.equal((await api('POST', '/api/recording/begin', { sessionId: sid, record: true, mimeType: 'video/webm' })).json.ok, false);
    // Outra sessão que não é a do usuário: recusada.
    assert.equal((await api('POST', '/api/recording/begin', { sessionId: '00000000-0000-4000-8000-000000000000', record: true, mimeType: 'video/webm' })).json.ok, false);
    await api('POST', '/api/recording/started', { recId, epochMs: Date.now() - 1000 });
    for (let i = 0; i < pieces.length; i++) await sendChunk(recId, i, pieces[i]);
    await api('POST', '/api/recording/cue', { recId, cue: { turn: 0, role: 'interviewer', mode: 'interview', text: 'Hi, I am Angela from Lumora Pay.', startMs: 100, endMs: 2500 } });
    await api('POST', '/api/interview/send', { sessionId: sid, text: 'Hi Angela, I am a backend developer.' });
    const msg = await call;
    call = a.turn(a.replyFor(msg));
    await sleep(300);
    await api('POST', '/api/interview/end', { sessionId: sid });
    await call.catch(() => {});
    const t0 = Date.now();
    const done = await ev.waitFor((e) => e.type === 'recording' && e.info.recId === recId && e.info.state === 'ready', T.recEnd + 6000, 'finalização no prazo');
    const waited = Date.now() - t0;
    assert.ok(waited >= T.recEnd - 400, `esperou o prazo (${waited} ms)`);
    assert.ok(done.info.transcript.length >= 2);
    assert.equal(done.info.sessionId, sid);
    assert.equal(done.info.video, true);

    const list = await api('GET', '/api/sessions');
    assert.equal(list.status, 200);
    const item = list.json.find((x) => x.sessionId === sid);
    assert.ok(item, 'a sessão está na lista');
    assert.equal(item.hasVideo, true);
    assert.equal(item.roteiroId, 'screening-call', 'o alias mock-rapido-a1 abre o tema screening-call, e a sessão guarda o id do tema');
    assert.ok(Math.abs(item.durationMs - 5180) < 50);
    assert.ok(list.json.some((x) => x.sessionId === rec1?.recId), 'a gravação de teste também aparece');
    // Mais recentes primeiro.
    const dates = list.json.map((x) => x.startedAt);
    assert.deepEqual([...dates].sort().reverse(), dates);

    const rep = await api('GET', `/api/sessions/${sid}`);
    assert.equal(rep.status, 200);
    assert.equal(rep.json.summary.sessionId, sid);
    assert.equal(rep.json.recording.state, 'ready');
    assert.equal(rep.json.recording.video, true);
    assert.match(rep.json.recording.videoUrl, /^\/api\/recordings\//);
    assert.match(rep.json.recording.vtt, /^WEBVTT/);
    assert.ok(rep.json.transcript.length >= 2);
    const raw = JSON.stringify(rep.json) + JSON.stringify(list.json);
    for (const secret of ['hidden_notes', '"notes"', 'O aluno usou frases curtas', '"raw"']) assert.ok(!raw.includes(secret), `não vaza ${secret}`);
    assert.equal((await api('GET', '/api/sessions/00000000-0000-4000-8000-000000000000')).status, 404);
    assert.equal((await api('GET', '/api/sessions/..%2F..')).status, 404);
  });

  await test('gravação: a aba some (nenhum stream de eventos) e os pedaços param → fecha sozinha', async () => {
    ev.close();
    await sleep(100);
    const b = await api('POST', '/api/recording/begin', { sessionId: null, record: true, mimeType: 'video/webm' });
    assert.equal(b.json.record, true);
    const recId = b.json.recId;
    const ev2 = openEvents();
    await ev2.ready;
    for (let i = 0; i < pieces.length; i++) await sendChunk(recId, i, pieces[i]);
    ev2.close();
    const t0 = Date.now();
    let info;
    for (;;) {
      info = (await api('GET', '/api/recording/info')).json;
      if (info.recId === recId && info.state === 'ready') break;
      if (Date.now() - t0 > T.recGone + 8000) throw new Error(`não fechou (estado ${info.state})`);
      await sleep(200);
    }
    assert.ok(Date.now() - t0 >= T.recGone - 500, 'esperou o prazo');
    assert.equal(info.video, true);
    assert.equal(info.seekable, true);
  });

  // -------------------------------------------------------------------------
  // Dono: dois usuários (login central falso; cada um entra com o seu cookie)
  await test('gravação e mídia por usuário: B não mexe na gravação de A nem vê a mídia ou a lista dela; a opção de gravar em vídeo é de cada um (A liga e grava com vídeo; B, no padrão, fica só com a transcrição)', async () => {
    const fake = createFakeLogin();
    const loginUrl = await fake.start();
    const A = fake.addSession({ email: 'usera1@example.test', name: 'userA1' });
    const B = fake.addSession({ email: 'userb2@example.test', name: 'userB2' });
    const prod = await startServer({
      NODE_ENV: 'test',
      LOGIN_URL: loginUrl,
      IL_PUBLIC_URL: 'https://interview-lab.bmjtech.test',
      SEED_ADMIN_EMAIL: 'usera1@example.test',
      IL_TEST_USER_EMAILS: 'userb2@example.test',
      IL_SECRET: randomBytes(32).toString('hex'),
      IL_DATA_DIR: path.join(dataDir, 'prod2'),
      IL_WEB_DIR: path.join(dataDir, 'no-web'),
      IL_MCP_POLL_MS: String(T.poll),
      IL_REC_END_MS: '600000',
    });
    try {
      const call = async (method, p, token, body) => {
        const r = await fetch(`${prod.base}${p}`, {
          method,
          headers: { ...authHeaders(token), ...(body ? { 'Content-Type': 'application/json' } : {}) },
          body: body ? JSON.stringify(body) : undefined,
        });
        const text = await r.text();
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = text;
        }
        return { status: r.status, json, headers: r.headers };
      };
      const idA = (await call('GET', '/api/me', A)).json.userId;
      const idB = (await call('GET', '/api/me', B)).json.userId;
      assert.match(idB, /^u-[0-9a-f]{24}$/);
      assert.notEqual(idA, idB);
      // A opção de gravar em vídeo vem desligada para os dois. Só A liga a dela; B não mexe na sua.
      const settingsOf = async (who) => (await call('GET', '/api/settings', who)).json;
      const settingsFileOf = (id) => path.join(dataDir, 'prod2', 'users', id, 'settings.json');
      assert.deepEqual(await settingsOf(A), { recordVideo: false, englishLevel: 'A1' });
      assert.deepEqual(await settingsOf(B), { recordVideo: false, englishLevel: 'A1' });
      const onA = await call('PUT', '/api/settings', A, { recordVideo: true });
      assert.equal(onA.status, 200);
      assert.deepEqual(onA.json, { recordVideo: true, englishLevel: 'A1' });
      assert.deepEqual(await settingsOf(A), { recordVideo: true, englishLevel: 'A1' });
      assert.deepEqual(await settingsOf(B), { recordVideo: false, englishLevel: 'A1' }, 'a opção de A não vale para B');
      assert.deepEqual(JSON.parse(readFileSync(settingsFileOf(idA), 'utf8')), { recordVideo: true, englishLevel: 'A1' });
      assert.ok(!existsSync(settingsFileOf(idB)), 'B não tem settings.json');
      const tokA = (await call('POST', '/api/connector/token', A)).json.token;
      const sidA = (await call('POST', '/api/interview/start', A, { roteiroId: 'mock-rapido-a1' })).json.sessionId;
      const agent = new FakeAgent({ url: `${prod.base}/mcp`, token: tokA });
      await agent.connect();
      const brief = await agent.turn();
      const pending = agent.turn(agent.replyFor(brief));
      for (let i = 0; i < 100 && (await call('GET', '/api/interview/current', A)).json.state !== 'student_turn'; i++) await sleep(30);
      // B não consegue gravar na sessão de A.
      assert.equal((await call('POST', '/api/recording/begin', B, { sessionId: sidA, record: true, mimeType: 'video/webm' })).json.ok, false);
      const beginA = (await call('POST', '/api/recording/begin', A, { sessionId: sidA, record: true, mimeType: 'video/webm;codecs=vp9,opus' })).json;
      assert.deepEqual([beginA.ok, beginA.record], [true, true], 'A ligou a opção: a chamada dela sai com vídeo');
      const recId = beginA.recId;
      assert.ok(recId);
      // B: chunk, cue, started, stop no recId de A → 404.
      assert.equal((await sendChunk(recId, 0, pieces[0], B, prod.base)).status, 404);
      assert.equal((await call('POST', '/api/recording/stop', B, { recId, measuredMs: 1, chunks: 0 })).status, 404);
      assert.equal((await call('POST', '/api/recording/cue', B, { recId, cue: { turn: null, role: 'student', mode: 'interview', text: 'x', startMs: 0, endMs: 1 } })).status, 404);
      for (let i = 0; i < pieces.length; i++) assert.equal((await sendChunk(recId, i, pieces[i], A, prod.base)).status, 200);
      await call('POST', '/api/recording/stop', A, { recId, measuredMs: 5200, chunks: pieces.length });
      let infoA;
      for (let i = 0; i < 100; i++) {
        infoA = (await call('GET', '/api/recording/info', A)).json;
        if (infoA.state === 'ready') break;
        await sleep(50);
      }
      assert.equal(infoA.state, 'ready');
      assert.equal(infoA.video, true);
      assert.equal((await call('GET', '/api/recording/info', B)).json, null, 'B não vê a gravação de A');
      // Mídia de A: com o login de A (200), com o login de B (404), pela URL assinada de A (206).
      assert.equal((await call('GET', `/api/recordings/${sidA}/vtt`, A)).status, 200);
      assert.equal((await call('GET', `/api/recordings/${sidA}/vtt`, B)).status, 404);
      assert.equal((await call('GET', `/api/recordings/${sidA}/video`, B)).status, 404);
      const signed = await fetch(`${prod.base}${infoA.videoUrl}`, { headers: { Range: 'bytes=0-9' } });
      assert.equal(signed.status, 206);
      // A assinatura de A com o usuário trocado para B: 403.
      const u = new URL(infoA.videoUrl, prod.base);
      u.searchParams.set('u', idB);
      assert.equal((await fetch(u)).status, 403);
      // Listas e relatórios privados.
      assert.ok((await call('GET', '/api/sessions', A)).json.some((x) => x.sessionId === sidA));
      assert.equal((await call('GET', '/api/sessions', B)).json.length, 0);
      assert.equal((await call('GET', `/api/sessions/${sidA}`, B)).status, 404);
      assert.equal((await call('GET', `/api/sessions/${sidA}`, A)).status, 200);
      await call('POST', '/api/interview/end', A, { sessionId: sidA });
      await pending.catch(() => {});

      // Agora a chamada de B, que nunca mexeu na opção: pede vídeo (`record: true`) e manda pedaços,
      // mas o servidor responde `record: false`, recusa cada pedaço (403) e guarda só a transcrição.
      const cp = client(prod.base);
      const callB = await recordedCall({ c: cp, token: B, FakeAgent, pieces, video: false });
      assert.equal(callB.record, false);
      assert.equal(callB.info.state, 'off', callB.info.error);
      assert.equal(callB.info.video, false);
      assert.equal(callB.info.videoUrl, null);
      assert.equal((await cp.chunk(callB.recId, 0, pieces[0], B)).status, 403);
      assert.equal((await call('GET', `/api/recordings/${callB.sid}/video`, B)).status, 404);
      assert.deepEqual((await call('GET', '/api/sessions', B)).json.map((x) => [x.sessionId, x.hasVideo]), [[callB.sid, false]]);
      const sessionsOf = (id) => path.join(dataDir, 'prod2', 'users', id, 'sessions');
      const foldersB = readdirSync(sessionsOf(idB));
      assert.equal(foldersB.length, 1);
      assert.deepEqual(readdirSync(path.join(sessionsOf(idB), foldersB[0])).sort(), ['gravacao.json', 'legendas.vtt', 'session.json', 'transcricao.md'], 'nenhum gravacao.webm na pasta de B');
      // A chamada de A continua com o vídeo, na pasta dela, e A segue sem ver a de B.
      const foldersA = readdirSync(sessionsOf(idA));
      assert.equal(foldersA.length, 1);
      assert.equal(statSync(path.join(sessionsOf(idA), foldersA[0], 'gravacao.webm')).size, fixture.length + 11);
      assert.deepEqual((await call('GET', '/api/sessions', A)).json.map((x) => [x.sessionId, x.hasVideo]), [[sidA, true]]);
      assert.equal((await call('GET', `/api/sessions/${callB.sid}`, A)).status, 404);
      // Cada um só vê e só muda a própria opção (a rota não leva id de usuário: vale o login).
      assert.deepEqual(await settingsOf(B), { recordVideo: false, englishLevel: 'A1' });
      assert.ok(!existsSync(settingsFileOf(idB)), 'a chamada de B não criou settings.json');
      assert.deepEqual((await call('PUT', '/api/settings', B, { recordVideo: false })).json, { recordVideo: false, englishLevel: 'A1' });
      assert.deepEqual(await settingsOf(A), { recordVideo: true, englishLevel: 'A1' }, 'B gravou a opção dele, não a de A');
      assert.deepEqual((await call('PUT', '/api/settings', B, { recordVideo: true })).json, { recordVideo: true, englishLevel: 'A1' });
      assert.deepEqual((await call('PUT', '/api/settings', A, { recordVideo: false })).json, { recordVideo: false, englishLevel: 'A1' });
      assert.deepEqual(await settingsOf(B), { recordVideo: true, englishLevel: 'A1' }, 'A desligou a dela, não a de B');
      assert.deepEqual(await settingsOf(A), { recordVideo: false, englishLevel: 'A1' });
      assert.deepEqual(JSON.parse(readFileSync(settingsFileOf(idA), 'utf8')), { recordVideo: false, englishLevel: 'A1' });
      assert.deepEqual(JSON.parse(readFileSync(settingsFileOf(idB), 'utf8')), { recordVideo: true, englishLevel: 'A1' });
    } finally {
      await stopServer(prod);
      await fake.stop();
    }
  });

  // -------------------------------------------------------------------------
  // A opção "Gravar a chamada em vídeo" de um aluno, do padrão (desligada) a ligar e desligar. Servidor
  // e pasta de dados próprios, para o aluno `dev` começar sem nunca ter mexido nela. Os três testes
  // seguem em sequência no mesmo servidor (reiniciado no meio, sobre os mesmos dados).
  {
    const data = path.join(dataDir, 'opcao-video');
    const sessions = path.join(data, 'users', 'dev', 'sessions');
    const settingsFile = path.join(data, 'users', 'dev', 'settings.json');
    const env = {
      NODE_ENV: 'test',
      IL_DEV_AUTH: '1',
      IL_DATA_DIR: data,
      IL_WEB_DIR: path.join(dataDir, 'no-web'),
      IL_MCP_POLL_MS: String(T.poll),
      IL_REC_END_MS: '600000',
      IL_RATE_TOKENS: '100000',
    };
    let srv = await startServer(env);
    let c = client(srv.base);
    const restart = async () => {
      await stopServer(srv);
      srv = await startServer(env);
      c = client(srv.base);
    };
    const settings = async () => (await c.call('GET', '/api/settings', 'dev')).json;
    const putSettings = (body) => c.call('PUT', '/api/settings', 'dev', body);
    /** Pasta da sessão de entrevista com este id (pelo session.json). */
    const folderOf = (sid) =>
      readdirSync(sessions).find((f) => {
        try {
          return JSON.parse(readFileSync(path.join(sessions, f, 'session.json'), 'utf8')).sessionId === sid;
        } catch {
          return false;
        }
      });
    const filesOf = (sid) => readdirSync(path.join(sessions, folderOf(sid))).sort();
    const metaOf = (sid) => JSON.parse(readFileSync(path.join(sessions, folderOf(sid), 'gravacao.json'), 'utf8'));
    const hasVideoBySession = async () => Object.fromEntries((await c.call('GET', '/api/sessions', 'dev')).json.map((x) => [x.sessionId, x.hasVideo]));
    /** O vídeo de uma sessão passada: no relatório, pela URL assinada (Range, com os bytes do disco) e com o login. */
    const videoIsServed = async (sid) => {
      const rep = await c.call('GET', `/api/sessions/${sid}`, 'dev');
      assert.equal(rep.status, 200);
      const r = rep.json.recording;
      assert.equal(r.state, 'ready', r.error);
      assert.equal(r.video, true);
      assert.match(r.videoUrl, new RegExp(`^/api/recordings/${sid}/video\\?`));
      assert.match(r.vtt, /^WEBVTT/);
      const disk = readFileSync(path.join(sessions, folderOf(sid), 'gravacao.webm'));
      assert.equal(disk.length, fixture.length + 11, 'tudo o que chegou + o elemento Duration');
      const head = await c.media(r.videoUrl, { range: 'bytes=0-99' });
      assert.equal(head.status, 206);
      assert.equal(head.headers.get('content-range'), `bytes 0-99/${disk.length}`);
      assert.equal(head.body.readUInt32BE(0), 0x1a45dfa3, 'começa com o cabeçalho EBML');
      const from = Math.floor(disk.length / 2);
      const mid = await c.media(r.videoUrl, { range: `bytes=${from}-${from + 999}` });
      assert.equal(mid.status, 206);
      assert.equal(mid.headers.get('content-range'), `bytes ${from}-${from + 999}/${disk.length}`);
      assert.ok(mid.body.equals(disk.subarray(from, from + 1000)), 'os bytes do intervalo são os do arquivo');
      const full = await c.media(`/api/recordings/${sid}/video`, { token: 'dev' });
      assert.equal(full.status, 200);
      assert.ok(full.body.equals(disk), 'com o login, o arquivo inteiro');
      const dl = await c.media(r.downloads.video);
      assert.equal(dl.status, 200);
      assert.match(dl.headers.get('content-disposition'), /^attachment; filename="entrevista-.*\.webm"$/);
      return r;
    };
    /** O relatório de uma chamada só de transcrição: sem vídeo, com a transcrição e as legendas para baixar. */
    const transcriptOnly = async (sid) => {
      const rep = await c.call('GET', `/api/sessions/${sid}`, 'dev');
      assert.equal(rep.status, 200);
      const r = rep.json.recording;
      assert.equal(r.state, 'off');
      assert.equal(r.video, false);
      assert.equal(r.videoUrl, null);
      assert.equal(r.downloads.video, null);
      assert.equal(r.vtt, null, 'sem vídeo não há legendas para tocar junto');
      assert.ok(r.transcript.length >= 2);
      const vtt = await c.media(r.downloads.vtt);
      assert.equal(vtt.status, 200);
      assert.match(vtt.headers.get('content-disposition'), /^attachment; filename="entrevista-.*\.vtt"$/);
      assert.match(vtt.body.toString('utf8'), /^WEBVTT[\s\S]*<v Angela>[\s\S]*<v Você>/);
      const md = await c.media(r.downloads.md);
      assert.equal(md.status, 200);
      assert.match(md.body.toString('utf8'), /Gravação: não gravada[\s\S]*eight years/);
      assert.equal((await c.media(`/api/recordings/${sid}/video`, { token: 'dev' })).status, 404);
      assert.deepEqual(filesOf(sid), ['gravacao.json', 'legendas.vtt', 'session.json', 'transcricao.md'], 'nenhum gravacao.webm');
      return rep.json;
    };
    let off0 = null; // chamada do aluno que nunca mexeu na opção (só transcrição)
    let on1 = null; // chamada gravada com a opção ligada (com vídeo)

    try {
      await test('opção de gravar em vídeo, padrão desligado (aluno que nunca mexeu nela): GET /api/settings avisa, begin com `record: true` responde `record: false`, pedaços recusados (403), nenhum gravacao.webm; transcrição (.md e .vtt), gravacao.json e session.json salvos; Minhas entrevistas e relatório funcionam', async () => {
        assert.deepEqual(await settings(), { recordVideo: false, englishLevel: 'A1' });
        assert.ok(!existsSync(settingsFile), 'sem settings.json');

        // A interface (aqui, de propósito) pede vídeo e manda pedaços; o servidor faz só a transcrição.
        const call = await recordedCall({ c, token: 'dev', FakeAgent, pieces, video: false });
        assert.equal(call.record, false);
        const info = call.info;
        assert.equal(info.state, 'off', info.error);
        assert.equal(info.error, null);
        assert.equal(info.video, false);
        assert.equal(info.videoUrl, null);
        assert.equal(info.downloads.video, null);
        assert.equal(info.vtt, null);
        assert.equal(info.durationMs, null);
        assert.equal(info.sessionId, call.sid);
        assert.ok(info.transcript.some((t) => t.speaker === 'interviewer'));
        assert.ok(info.transcript.some((t) => t.speaker === 'student' && /eight years/.test(t.text)));
        assert.equal((await c.media(info.downloads.vtt)).status, 200);
        assert.equal((await c.media(info.downloads.md)).status, 200);
        // Pedaço depois do fim: recusado do mesmo jeito.
        assert.equal((await c.chunk(call.recId, 0, pieces[0], 'dev')).status, 403);

        // No disco: a transcrição, as legendas, o gravacao.json e o session.json; nenhum vídeo.
        assert.ok(folderOf(call.sid), 'a pasta da sessão');
        const meta = metaOf(call.sid);
        assert.equal(meta.hasVideo, false);
        assert.equal(meta.hasVtt, true);
        assert.equal(meta.state, 'off');
        assert.equal(meta.bytes, 0);
        assert.match(srv.log(), /só transcrição/);

        // Minhas entrevistas e o relatório.
        const list = (await c.call('GET', '/api/sessions', 'dev')).json;
        assert.equal(list.length, 1);
        const item = list[0];
        assert.equal(item.sessionId, call.sid);
        assert.equal(item.hasVideo, false);
        assert.equal(item.roteiroId, 'screening-call', 'o alias mock-rapido-a1 abre o tema screening-call, e a sessão guarda o id do tema');
        assert.equal(item.endReason, 'user_ended');
        assert.equal(item.studentTurns, 1);
        const rep = await transcriptOnly(call.sid);
        assert.ok(rep.transcript.some((t) => t.role === 'student' && /eight years/.test(t.text)));
        const raw = JSON.stringify(rep) + JSON.stringify(list);
        for (const secret of ['hidden_notes', '"notes"', '"raw"']) assert.ok(!raw.includes(secret), `não vaza ${secret}`);

        // Tudo isso sem ninguém ter gravado a opção.
        assert.deepEqual(await settings(), { recordVideo: false, englishLevel: 'A1' });
        assert.ok(!existsSync(settingsFile), 'a chamada não criou settings.json');
        off0 = call;
      });

      await test('opção de gravar em vídeo, ligar: PUT inválido é 400 e não muda o que está guardado; PUT true vale depois de reiniciar o servidor (settings.json); a chamada seguinte sai com vídeo (`record: true`, `ready`, `video: true`, `hasVideo`, Range 206 com os bytes certos)', async () => {
        assert.ok(off0, 'precisa da chamada sem vídeo do teste anterior');
        // Corpos inválidos: sem a chave, com outro tipo, vazio ou em outro formato.
        const invalid = [{}, { recordVideo: '1' }, { recordVideo: 'true' }, { recordVideo: 1 }, { recordVideo: null }, { recordVideo: [true] }, { gravar: true }, undefined];
        for (const body of invalid) {
          const r = await putSettings(body);
          assert.equal(r.status, 400, JSON.stringify(body));
          assert.match(r.json.error, /^Configurações inválidas/, JSON.stringify(body));
        }
        // Corpo que não é um objeto JSON (lista, texto, booleano) ou nem é JSON: aqui só o 400 é conferido. A
        // mensagem que o servidor dá hoje nesses casos é a genérica de qualquer rota, não "Configurações inválidas".
        for (const body of [[true], 'true', true]) assert.equal((await putSettings(body)).status, 400, JSON.stringify(body));
        const notJson = await fetch(`${srv.base}/api/settings`, { method: 'PUT', headers: { ...authHeaders('dev'), 'Content-Type': 'application/json' }, body: '{recordVideo' });
        assert.equal(notJson.status, 400);
        assert.deepEqual(await settings(), { recordVideo: false, englishLevel: 'A1' }, 'nada mudou');
        assert.ok(!existsSync(settingsFile), 'nenhum settings.json foi criado');

        // Liga. Só `recordVideo` é guardado.
        const on = await putSettings({ recordVideo: true, outra: 'x' });
        assert.equal(on.status, 200);
        assert.deepEqual(on.json, { recordVideo: true, englishLevel: 'A1' });
        assert.deepEqual(await settings(), { recordVideo: true, englishLevel: 'A1' });
        assert.deepEqual(JSON.parse(readFileSync(settingsFile, 'utf8')), { recordVideo: true, englishLevel: 'A1' });
        // Ligada, um PUT inválido também não muda nada.
        assert.equal((await putSettings({ recordVideo: '0' })).status, 400);
        assert.equal((await putSettings({})).status, 400);
        assert.deepEqual(await settings(), { recordVideo: true, englishLevel: 'A1' });
        // Vale depois de reiniciar o servidor (mesma pasta de dados).
        await restart();
        assert.deepEqual(await settings(), { recordVideo: true, englishLevel: 'A1' });

        // A chamada seguinte sai com vídeo.
        const call = await recordedCall({ c, token: 'dev', FakeAgent, pieces });
        assert.equal(call.record, true);
        assert.equal(call.info.state, 'ready', call.info.error);
        assert.equal(call.info.video, true);
        assert.equal(call.info.seekable, true);
        assert.match(call.info.vtt, /^WEBVTT/);
        assert.equal((await c.media(call.info.videoUrl, { range: 'bytes=0-9' })).status, 206);
        assert.deepEqual(filesOf(call.sid), ['gravacao.json', 'gravacao.webm', 'legendas.vtt', 'session.json', 'transcricao.md']);
        const meta = metaOf(call.sid);
        assert.deepEqual([meta.state, meta.hasVideo, meta.hasVtt], ['ready', true, true]);
        await videoIsServed(call.sid);
        // Na lista, a nova com vídeo e a de antes (de quando a opção estava desligada) como estava.
        assert.deepEqual(await hasVideoBySession(), { [off0.sid]: false, [call.sid]: true });
        await transcriptOnly(off0.sid);
        on1 = call;
      });

      await test('opção de gravar em vídeo, desligar: no meio de uma gravação não a interrompe (os pedaços seguintes são aceitos); a chamada seguinte fica só com a transcrição; os vídeos já gravados continuam na lista e servidos (Range), também depois de reiniciar; settings.json corrompido vale como desligado', async () => {
        assert.ok(off0 && on1, 'precisa das chamadas dos testes anteriores');
        assert.deepEqual(await settings(), { recordVideo: true, englishLevel: 'A1' });

        // Uma chamada começa com vídeo; depois do primeiro pedaço, o aluno desliga a opção.
        let during = null;
        const mid = await recordedCall({
          c,
          token: 'dev',
          FakeAgent,
          pieces,
          afterFirstChunk: async ({ recId }) => {
            const off = await putSettings({ recordVideo: false });
            assert.equal(off.status, 200);
            assert.deepEqual(off.json, { recordVideo: false, englishLevel: 'A1' });
            assert.deepEqual(await settings(), { recordVideo: false, englishLevel: 'A1' });
            during = (await c.call('GET', '/api/recording/info', 'dev')).json;
            assert.equal(during.recId, recId);
          },
        });
        assert.ok(pieces.length >= 3, 'há pedaços depois de desligar');
        assert.deepEqual([during.state, during.video], ['recording', true], 'a decisão do começo da chamada vale até o fim dela');
        // (O recordedCall confere que cada pedaço, antes e depois de desligar, foi aceito com 200.)
        assert.equal(mid.record, true);
        assert.equal(mid.info.state, 'ready', mid.info.error);
        assert.equal(mid.info.video, true);
        await videoIsServed(mid.sid); // o arquivo tem todos os pedaços, inclusive os de depois de desligar
        assert.deepEqual(JSON.parse(readFileSync(settingsFile, 'utf8')), { recordVideo: false, englishLevel: 'A1' });

        // A chamada seguinte, com a opção desligada: só a transcrição.
        const next = await recordedCall({ c, token: 'dev', FakeAgent, pieces, video: false });
        assert.equal(next.record, false);
        assert.equal(next.info.state, 'off', next.info.error);
        assert.equal(next.info.video, false);
        await transcriptOnly(next.sid);
        assert.equal(metaOf(next.sid).hasVideo, false);

        // Os vídeos já gravados não somem nem viram "sem vídeo" por a opção estar desligada.
        const expected = { [off0.sid]: false, [on1.sid]: true, [mid.sid]: true, [next.sid]: false };
        assert.deepEqual(await hasVideoBySession(), expected);
        await videoIsServed(on1.sid);
        // Nem depois de reiniciar o servidor (a opção segue desligada, os vídeos seguem lá).
        await restart();
        assert.deepEqual(await settings(), { recordVideo: false, englishLevel: 'A1' });
        assert.deepEqual(await hasVideoBySession(), expected);
        await videoIsServed(on1.sid);
        await videoIsServed(mid.sid);
        await transcriptOnly(next.sid);

        // settings.json corrompido ou em outro formato: vale o padrão (desligada), sem erro.
        for (const broken of ['{recordVideo', '{"recordVideo":"sim"}', '[true]']) {
          writeFileSync(settingsFile, broken);
          const g = await c.call('GET', '/api/settings', 'dev');
          assert.equal(g.status, 200, broken);
          assert.deepEqual(g.json, { recordVideo: false, englishLevel: 'A1' }, broken);
        }
        const b = await c.call('POST', '/api/recording/begin', 'dev', { sessionId: null, record: true, mimeType: 'video/webm' });
        assert.deepEqual([b.json.ok, b.json.record], [true, false]);
        assert.equal((await c.chunk(b.json.recId, 0, pieces[0], 'dev')).status, 403);
        assert.equal((await c.call('POST', '/api/recording/stop', 'dev', { recId: b.json.recId, measuredMs: 1000, chunks: 0 })).status, 200);
        // E o aluno consegue ligar de novo por cima do arquivo ruim.
        assert.deepEqual((await putSettings({ recordVideo: true })).json, { recordVideo: true, englishLevel: 'A1' });
        assert.deepEqual(await settings(), { recordVideo: true, englishLevel: 'A1' });

        // `video` diz se a chamada era para ter vídeo, não se o arquivo existe: uma gravação com vídeo que
        // não recebeu nenhum pedaço termina em `error`, sem vídeo na lista, mas com `video: true`.
        const e = await c.call('POST', '/api/recording/begin', 'dev', { sessionId: null, record: true, mimeType: 'video/webm' });
        assert.deepEqual([e.json.ok, e.json.record], [true, true]);
        const errId = e.json.recId;
        assert.equal((await c.call('POST', '/api/recording/stop', 'dev', { recId: errId, measuredMs: 1000, chunks: 0 })).status, 200);
        const failed = await until(
          async () => {
            const i = (await c.call('GET', '/api/recording/info', 'dev')).json;
            return i && i.recId === errId && ['ready', 'error', 'off'].includes(i.state) ? i : null;
          },
          10000,
          'o fim da gravação sem pedaços',
        );
        assert.deepEqual([failed.state, failed.video, failed.videoUrl], ['error', true, null]);
        const past = (await c.call('GET', `/api/sessions/${errId}`, 'dev')).json.recording;
        assert.deepEqual([past.state, past.video, past.videoUrl, past.downloads.video], ['error', true, null, null]);
        assert.equal((await hasVideoBySession())[errId], false);
      });
    } finally {
      await stopServer(srv);
    }
  }

  // -------------------------------------------------------------------------
  // Configuração do sistema (limite de duração do vídeo por chamada) e o corte do vídeo no limite.
  // Servidor e pasta de dados próprios, com o "minuto" do servidor de 1 s e folga de 400 ms (só
  // valem com NODE_ENV=test), para o corte levar poucos segundos. O usuário `dev` é o admin; o aluno
  // comum (403) é conferido em e2e-login.mjs, que tem usuários de verdade.
  {
    const data = path.join(dataDir, 'limite-video');
    const sessions = path.join(data, 'users', 'dev', 'sessions');
    const sysFile = path.join(data, 'system-settings.json');
    const env = {
      NODE_ENV: 'test',
      IL_DEV_AUTH: '1',
      IL_DATA_DIR: data,
      IL_WEB_DIR: path.join(dataDir, 'no-web'),
      IL_MCP_POLL_MS: String(T.poll),
      IL_REC_END_MS: '600000',
      IL_RATE_TOKENS: '100000',
      IL_TEST_REC_MINUTE_MS: '1000',
      IL_REC_LIMIT_GRACE_MS: '400',
    };
    let srv = await startServer(env);
    let c = client(srv.base);
    const restart = async () => {
      await stopServer(srv);
      srv = await startServer(env);
      c = client(srv.base);
    };
    const getSys = () => c.call('GET', '/api/system-settings', 'dev');
    const putSys = (body, token = 'dev') => c.call('PUT', '/api/system-settings', token, body);
    // Pedaços pequenos (150 KB) de um WebM real: dois deles são ~1 s de vídeo.
    const small = bigWebm(root, 0, 150_000).pieces;
    assert.ok(small.length >= 4, 'pedaços suficientes');
    const begin = async () => {
      const b = await c.call('POST', '/api/recording/begin', 'dev', { sessionId: null, record: true, mimeType: 'video/webm;codecs=vp9,opus' });
      assert.equal(b.status, 200);
      assert.equal(b.json.ok, true, JSON.stringify(b.json));
      return b.json;
    };
    const stop = (recId, chunks) => c.call('POST', '/api/recording/stop', 'dev', { recId, measuredMs: 9999, chunks });
    /** Pasta da gravação de teste (sem entrevista) com este recId (pelo gravacao.json). */
    const folderOf = (recId) =>
      readdirSync(sessions).find((f) => {
        try {
          return JSON.parse(readFileSync(path.join(sessions, f, 'gravacao.json'), 'utf8')).recId === recId;
        } catch {
          return false;
        }
      });
    const metaOf = (recId) => JSON.parse(readFileSync(path.join(sessions, folderOf(recId), 'gravacao.json'), 'utf8'));
    const listItem = async (recId) => (await c.call('GET', '/api/sessions', 'dev')).json.find((x) => x.sessionId === recId);
    /** Espera passar `ms` desde `t0` (para o relógio do servidor, que conta do primeiro pedaço). */
    const sleepUntil = (t0, ms) => sleep(Math.max(0, t0 + ms - Date.now()));

    try {
      await test('configuração do sistema (admin dev): `/api/me` com `admin`; padrão 40 (e 401 sem login); PUT inválido é 400 e não muda nada; PUT válido vale depois de reiniciar (system-settings.json); arquivo corrompido ou fora da faixa vale 40; `begin` só devolve o limite com a opção de vídeo ligada', async () => {
        const me = await c.call('GET', '/api/me', 'dev');
        assert.equal(me.status, 200);
        assert.deepEqual(me.json, { userId: 'dev', email: me.json.email, name: me.json.name, admin: true });

        assert.deepEqual((await getSys()).json, { recordingMaxMinutes: 40 });
        assert.ok(!existsSync(sysFile), 'sem system-settings.json');
        for (const m of ['GET', 'PUT']) {
          const r = await c.call(m, '/api/system-settings', undefined, m === 'PUT' ? { recordingMaxMinutes: 5 } : undefined);
          assert.equal(r.status, 401, `${m} sem login`);
        }
        assert.ok(!existsSync(sysFile));

        // Valores inválidos: fora da faixa, não inteiro, outro tipo, sem o campo, corpo que não é objeto.
        const invalid = [{ recordingMaxMinutes: 0 }, { recordingMaxMinutes: 181 }, { recordingMaxMinutes: -5 }, { recordingMaxMinutes: 1.5 }, { recordingMaxMinutes: 'abc' }, { recordingMaxMinutes: '30' }, { recordingMaxMinutes: null }, { recordingMaxMinutes: [30] }, {}, { minutos: 30 }, [30], 30];
        for (const body of invalid) {
          const r = await putSys(body);
          assert.equal(r.status, 400, JSON.stringify(body));
          assert.ok(typeof r.json.error === 'string' && r.json.error, JSON.stringify(body));
        }
        assert.match((await putSys({ recordingMaxMinutes: 0 })).json.error, /"recordingMaxMinutes" deve ser um número inteiro de 1 a 180/);
        assert.deepEqual((await getSys()).json, { recordingMaxMinutes: 40 }, 'nada mudou');
        assert.ok(!existsSync(sysFile), 'nenhum system-settings.json foi criado');

        // Os extremos da faixa valem; só `recordingMaxMinutes` é guardado.
        assert.deepEqual((await putSys({ recordingMaxMinutes: 1 })).json, { recordingMaxMinutes: 1 });
        assert.deepEqual((await putSys({ recordingMaxMinutes: 180 })).json, { recordingMaxMinutes: 180 });
        const ok = await putSys({ recordingMaxMinutes: 7, outra: 'x' });
        assert.equal(ok.status, 200);
        assert.deepEqual(ok.json, { recordingMaxMinutes: 7 });
        assert.deepEqual((await getSys()).json, { recordingMaxMinutes: 7 });
        const saved = JSON.parse(readFileSync(sysFile, 'utf8'));
        assert.equal(saved.recordingMaxMinutes, 7);
        assert.ok(!('outra' in saved), 'só o limite é guardado');
        // Um PUT inválido depois de ter valor também não muda nada.
        assert.equal((await putSys({ recordingMaxMinutes: 181 })).status, 400);
        assert.deepEqual((await getSys()).json, { recordingMaxMinutes: 7 });
        // Vale depois de reiniciar o servidor (mesma pasta de dados).
        await restart();
        assert.deepEqual((await getSys()).json, { recordingMaxMinutes: 7 });

        // Arquivo corrompido, em outro formato ou com valor fora da faixa: vale o padrão, sem erro.
        for (const broken of ['{recordingMaxMinutes', '[7]', '{"recordingMaxMinutes":"7"}', '{"recordingMaxMinutes":999}', '{"recordingMaxMinutes":0}', '{"recordingMaxMinutes":2.5}']) {
          writeFileSync(sysFile, broken);
          const g = await getSys();
          assert.equal(g.status, 200, broken);
          assert.deepEqual(g.json, { recordingMaxMinutes: 40 }, broken);
        }
        // E o admin consegue gravar de novo por cima do arquivo ruim.
        assert.deepEqual((await putSys({ recordingMaxMinutes: 2 })).json, { recordingMaxMinutes: 2 });
        assert.deepEqual((await getSys()).json, { recordingMaxMinutes: 2 });

        // Com a opção de vídeo desligada (o padrão do aluno), o `begin` não traz o limite.
        assert.deepEqual((await c.call('GET', '/api/settings', 'dev')).json, { recordVideo: false, englishLevel: 'A1' });
        const off = await c.call('POST', '/api/recording/begin', 'dev', { sessionId: null, record: true, mimeType: 'video/webm' });
        assert.deepEqual(Object.keys(off.json).sort(), ['ok', 'record', 'recId'].sort());
        assert.equal(off.json.record, false);
        assert.ok(!('maxVideoMs' in off.json) && !('maxVideoMinutes' in off.json), 'sem vídeo não há limite');
        assert.equal((await stop(off.json.recId, 0)).status, 200);
        assert.equal((await recordingEnd(c, 'dev', off.json.recId)).state, 'off');
      });

      await test('limite do vídeo, corte pelo servidor: `begin` devolve maxVideoMs/maxVideoMinutes; pedaços aceitos antes; depois do limite e da folga, 409 `limite_video` (trava, o arquivo não cresce, `cue` segue); o fim é `ready`, sem erro, com `videoLimitMinutes`, duração da chamada, linha na transcrição, Range 206, também depois de reiniciar', async () => {
        assert.deepEqual((await c.call('PUT', '/api/settings', 'dev', { recordVideo: true })).json, { recordVideo: true, englishLevel: 'A1' });
        assert.deepEqual((await getSys()).json, { recordingMaxMinutes: 2 });
        const ev = c.events('dev');
        await ev.ready;
        try {
          const b = await begin();
          assert.equal(b.record, true);
          assert.equal(b.maxVideoMs, 2000, '2 min × "minuto" de 1 s');
          assert.equal(b.maxVideoMinutes, 2);
          const recId = b.recId;
          const t0 = Date.now();
          assert.equal((await c.chunk(recId, 0, small[0], 'dev')).status, 200);
          assert.equal((await c.chunk(recId, 1, small[1], 'dev')).status, 200);
          const live = (await c.call('GET', '/api/recording/info', 'dev')).json;
          assert.deepEqual([live.state, live.videoLimitMinutes], ['recording', null], 'antes do limite');

          // O relógio é o do primeiro pedaço: passado o limite e a folga, o próximo pedaço é recusado.
          await sleepUntil(t0, 2700);
          const refused = await c.chunk(recId, 2, small[2], 'dev');
          assert.equal(refused.status, 409);
          const body = await refused.json();
          assert.equal(body.code, 'limite_video');
          assert.match(body.error, /chegou ao limite de 2 min\. A chamada continua/);
          // A recusa trava: o seguinte também leva 409, e o que já estava aceito ficou como estava.
          for (const seq of [3, 2]) {
            const again = await c.chunk(recId, seq, small[seq], 'dev');
            assert.equal(again.status, 409, `pedaço ${seq} depois da trava`);
            assert.equal((await again.json()).code, 'limite_video');
          }
          // A pasta desta gravação é a mais recente (os nomes começam pela data e hora).
          const dir = path.join(sessions, readdirSync(sessions).filter((f) => f.endsWith('-teste')).sort().pop());
          assert.equal(statSync(path.join(dir, 'gravacao.webm')).size, small[0].length + small[1].length, 'o arquivo não cresceu');
          // O aviso sai na hora, ao vivo e no evento; a chamada (cue, legendas) continua.
          const hit = await until(() => ev.list.find((e) => e.type === 'recording' && e.info.recId === recId && e.info.videoLimitMinutes === 2), 3000, 'o evento do corte');
          assert.equal(hit.info.state, 'recording');
          const live2 = (await c.call('GET', '/api/recording/info', 'dev')).json;
          assert.deepEqual([live2.state, live2.videoLimitMinutes], ['recording', 2]);
          const cue = await c.call('POST', '/api/recording/cue', 'dev', { recId, cue: { turn: null, role: 'interviewer', mode: 'interview', text: 'Depois do corte do video.', startMs: 5000, endMs: 6500 } });
          assert.equal(cue.status, 200, 'cue depois do corte');

          // Espera entre o corte e o `stop`: a chamada fica mais longa que o vídeo.
          await sleep(1000);
          assert.equal((await stop(recId, 4)).status, 200);
          const info = await recordingEnd(c, 'dev', recId, 5000); // o `stop` depois do corte fecha na hora
          assert.equal(info.state, 'ready', info.error);
          assert.equal(info.error, null);
          assert.equal(info.video, true);
          assert.equal(info.videoLimitMinutes, 2);
          assert.equal(info.seekable, true);
          assert.ok(info.transcript.some((t) => /Depois do corte/.test(t.text)), 'a fala depois do corte está na transcrição');
          const range = await c.media(info.videoUrl, { range: 'bytes=0-9' });
          assert.equal(range.status, 206);
          const total = small[0].length + small[1].length + 11;
          assert.equal(statSync(path.join(dir, 'gravacao.webm')).size, total, 'só os pedaços aceitos + o elemento Duration');
          assert.equal(range.headers.get('content-range'), `bytes 0-9/${total}`);

          // O que fica guardado.
          const meta = metaOf(recId);
          assert.equal(meta.state, 'ready');
          assert.equal(meta.videoLimitMinutes, 2);
          assert.equal(typeof meta.callDurationMs, 'number');
          assert.ok(meta.durationMs > 0 && meta.callDurationMs >= 3500, `chamada ${meta.callDurationMs}`);
          assert.ok(meta.callDurationMs > meta.durationMs, 'a chamada durou mais que o vídeo');
          assert.equal(meta.error, null);
          assert.match(readFileSync(path.join(dir, 'transcricao.md'), 'utf8'), /- Vídeo: parou aos 2 min/);
          const item = await listItem(recId);
          assert.equal(item.durationMs, meta.callDurationMs, 'na lista, a duração é a da chamada');
          assert.ok(item.durationMs > info.durationMs);
          assert.equal(item.hasVideo, true);
          assert.match(srv.log(), /o vídeo parou no limite de 2 min \(pedaço recusado/);

          // Depois de reiniciar: o relatório lido do disco ainda sabe do corte.
          await restart();
          const rep = (await c.call('GET', `/api/sessions/${recId}`, 'dev')).json;
          assert.equal(rep.recording.state, 'ready');
          assert.equal(rep.recording.videoLimitMinutes, 2);
          assert.equal(rep.recording.durationMs, meta.durationMs, 'o vídeo mantém a própria duração');
          assert.equal((await listItem(recId)).durationMs, meta.callDurationMs);
          assert.equal((await c.media(rep.recording.videoUrl, { range: 'bytes=0-9' })).status, 206);
        } finally {
          ev.close();
        }
      });

      await test('limite do vídeo, aviso da interface: POST /api/recording/video-limit fecha o vídeo (409 `limite_video` no pedaço seguinte), é idempotente, 400 com `videoMs` inválido, 404 para outro recId; o fim é `ready` com `videoLimitMinutes`', async () => {
        const b = await begin();
        const recId = b.recId;
        const post = (body) => c.call('POST', '/api/recording/video-limit', 'dev', body);
        assert.equal((await c.chunk(recId, 0, small[0], 'dev')).status, 200);
        for (const videoMs of [0, -1, 'x', null, undefined, Infinity, [1]]) {
          const r = await post({ recId, videoMs });
          assert.equal(r.status, 400, String(videoMs));
        }
        assert.equal((await post({ recId: 'nao-existe', videoMs: 1000 })).status, 404, 'gravação que não é do aluno');
        assert.equal((await post({ videoMs: 1000 })).status, 404);
        assert.equal((await c.chunk(recId, 1, small[1], 'dev')).status, 200, 'os avisos inválidos não fecharam o vídeo');
        const live = (await c.call('GET', '/api/recording/info', 'dev')).json;
        assert.equal(live.videoLimitMinutes, null);

        assert.deepEqual((await post({ recId, videoMs: 1500 })).json, { ok: true });
        const refused = await c.chunk(recId, 2, small[2], 'dev');
        assert.equal(refused.status, 409);
        assert.equal((await refused.json()).code, 'limite_video');
        assert.deepEqual((await post({ recId, videoMs: 1500 })).json, { ok: true }, 'idempotente');
        assert.deepEqual((await post({ recId, videoMs: 800 })).json, { ok: true }, 'o segundo aviso não muda nada');
        const after = (await c.call('GET', '/api/recording/info', 'dev')).json;
        assert.deepEqual([after.state, after.videoLimitMinutes], ['recording', 2]);
        assert.equal((await c.chunk(recId, 3, small[3], 'dev')).status, 409);

        assert.equal((await stop(recId, 4)).status, 200);
        const info = await recordingEnd(c, 'dev', recId, 5000);
        assert.equal(info.state, 'ready', info.error);
        assert.equal(info.error, null);
        assert.equal(info.videoLimitMinutes, 2);
        const meta = metaOf(recId);
        assert.equal(meta.videoLimitMinutes, 2);
        assert.ok(meta.callDurationMs >= meta.durationMs);
        assert.equal(statSync(path.join(sessions, folderOf(recId), 'gravacao.webm')).size, small[0].length + small[1].length + 11);
        // Depois do fim, o aviso é um no-op.
        assert.deepEqual((await post({ recId, videoMs: 1500 })).json, { ok: true });
      });

      await test('limite do vídeo, congelado e chamada curta: o admin muda o limite com uma chamada em andamento e ela mantém o da largada (a seguinte usa o novo); a que termina antes do limite fica com `videoLimitMinutes` e `callDurationMs` nulos', async () => {
        assert.deepEqual((await getSys()).json, { recordingMaxMinutes: 2 });
        const a = await begin();
        assert.equal(a.maxVideoMs, 2000);
        const t0 = Date.now();
        assert.equal((await c.chunk(a.recId, 0, small[0], 'dev')).status, 200);
        assert.deepEqual((await putSys({ recordingMaxMinutes: 5 })).json, { recordingMaxMinutes: 5 });
        // Passou do limite de 2 (mais a folga), mas ainda está dentro do de 5: a chamada segue com o dela.
        await sleepUntil(t0, 2700);
        const refused = await c.chunk(a.recId, 1, small[1], 'dev');
        assert.equal(refused.status, 409);
        const body = await refused.json();
        assert.equal(body.code, 'limite_video');
        assert.match(body.error, /limite de 2 min/);
        assert.equal((await stop(a.recId, 1)).status, 200);
        const infoA = await recordingEnd(c, 'dev', a.recId, 5000);
        assert.deepEqual([infoA.state, infoA.videoLimitMinutes], ['ready', 2]);
        assert.equal(metaOf(a.recId).videoLimitMinutes, 2);

        // A chamada seguinte lê o limite novo e, terminando antes dele, não é cortada.
        const b = await begin();
        assert.equal(b.maxVideoMs, 5000);
        assert.equal(b.maxVideoMinutes, 5);
        assert.equal((await c.chunk(b.recId, 0, small[0], 'dev')).status, 200);
        assert.equal((await c.chunk(b.recId, 1, small[1], 'dev')).status, 200);
        assert.equal((await c.call('POST', '/api/recording/stop', 'dev', { recId: b.recId, measuredMs: 1100, chunks: 2 })).status, 200);
        const infoB = await recordingEnd(c, 'dev', b.recId);
        assert.equal(infoB.state, 'ready', infoB.error);
        assert.equal(infoB.videoLimitMinutes, null);
        const metaB = metaOf(b.recId);
        assert.equal(metaB.videoLimitMinutes, null);
        assert.equal(metaB.callDurationMs, null);
        assert.equal(typeof metaB.durationMs, 'number');
        const item = await listItem(b.recId);
        assert.equal(item.durationMs, metaB.durationMs, 'sem corte, a lista mostra a duração do vídeo');
        assert.ok(!/Vídeo: parou/.test(readFileSync(path.join(sessions, folderOf(b.recId), 'transcricao.md'), 'utf8')));
        assert.equal(((await c.call('GET', `/api/sessions/${b.recId}`, 'dev')).json.recording).videoLimitMinutes, null);
      });
    } finally {
      await stopServer(srv);
    }
  }
}
