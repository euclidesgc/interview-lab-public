// Utilitários dos testes: subir e derrubar o servidor construído, cliente HTTP por usuário, um WebM de
// teste do tamanho pedido e uma chamada completa com gravação (agente MCP falso).
//
// Quem faz o pedido (`token` nas funções abaixo): uma string é o `Authorization: Bearer` (login de
// desenvolvimento); um objeto `{ cookie }` é o cabeçalho `Cookie` de uma sessão do login central falso
// (fake-login.mjs); vazio é sem login.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const sha = (buf) => createHash('sha256').update(buf).digest('hex');

/** Cabeçalhos de login de quem faz o pedido (ver o topo do arquivo). */
export function authHeaders(who) {
  if (!who) return {};
  return typeof who === 'string' ? { Authorization: `Bearer ${who}` } : { Cookie: who.cookie };
}

/** Sobe o servidor construído (out/server/index.mjs) com o ambiente dado e devolve { proc, base, log() }. */
export async function startServer(root, extraEnv) {
  const proc = spawn(process.execPath, ['out/server/index.mjs'], {
    cwd: root,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, PORT: '0', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  proc.stdout.setEncoding('utf8');
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (d) => (log += d));
  const base = await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`o servidor não subiu:\n${log}`)), 10000);
    proc.stdout.on('data', (d) => {
      log += d;
      const m = /em http:\/\/([\d.]+):(\d+)/.exec(log);
      if (m) {
        clearTimeout(t);
        resolve(`http://${m[1]}:${m[2]}`);
      }
    });
    proc.on('exit', (c) => reject(new Error(`o servidor saiu (${c}):\n${log}`)));
  });
  return { proc, base, log: () => log };
}

export async function stopServer(s) {
  if (s.proc.exitCode !== null || s.proc.signalCode !== null) return;
  s.proc.kill('SIGTERM');
  await new Promise((r) => s.proc.once('exit', r));
}

/** Tenta subir o servidor com um ambiente que ele deve recusar: devolve { code, out }. */
export function refuseServer(root, env) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ['out/server/index.mjs'], {
      cwd: root,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, PORT: '0', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    const t = setTimeout(() => p.kill('SIGKILL'), 5000);
    p.on('exit', (code) => {
      clearTimeout(t);
      resolve({ code, out });
    });
  });
}

/** Cliente da API do servidor em `base`. */
export function client(base) {
  async function call(method, p, token, body, headers = {}) {
    const r = await fetch(`${base}${p}`, {
      method,
      headers: { ...authHeaders(token), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: 'manual',
    });
    const text = await r.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    return { status: r.status, json, headers: r.headers };
  }
  const chunk = (recId, seq, buf, token) =>
    fetch(`${base}/api/recording/chunk?recId=${recId}&seq=${seq}`, {
      method: 'POST',
      headers: { ...authHeaders(token), 'Content-Type': 'application/octet-stream' },
      body: buf,
    });
  /** Bytes de uma URL de mídia (assinada ou com login). */
  async function media(urlPath, { range, token } = {}) {
    const r = await fetch(`${base}${urlPath}`, { headers: { ...(range ? { Range: range } : {}), ...authHeaders(token) } });
    return { status: r.status, headers: r.headers, body: Buffer.from(await r.arrayBuffer()) };
  }
  /** Stream de eventos (NDJSON) de um usuário. */
  function events(token) {
    const list = [];
    const ctrl = new AbortController();
    let closed = false;
    const ready = (async () => {
      const r = await fetch(`${base}/api/events`, { headers: authHeaders(token), signal: ctrl.signal });
      assert.equal(r.status, 200);
      void (async () => {
        const reader = r.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            let nl;
            while ((nl = buf.indexOf('\n')) >= 0) {
              const line = buf.slice(0, nl).trim();
              buf = buf.slice(nl + 1);
              if (line) list.push(JSON.parse(line));
            }
          }
        } catch {
          // abortado
        }
        closed = true;
      })();
    })();
    return { list, ready, close: () => ctrl.abort(), isClosed: () => closed };
  }
  return { base, call, chunk, media, events };
}

/** Espera `fn()` devolver algo verdadeiro (ou estoura com `what`). */
export async function until(fn, ms, what) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timeout esperando ${what}`);
    await sleep(100);
  }
}

/** Espera a gravação `recId` de `token` terminar (ready, error ou off) e devolve o `RecordingInfo`. */
export function recordingEnd(c, token, recId, ms = 15000) {
  return until(
    async () => {
      const i = (await c.call('GET', '/api/recording/info', token)).json;
      return i && i.recId === recId && ['ready', 'error', 'off'].includes(i.state) ? i : null;
    },
    ms,
    'a gravação pronta',
  );
}

/**
 * WebM de teste com pelo menos `minBytes`: o cabeçalho do fixture (gravação real do Chromium) seguido
 * dos clusters dele repetidos. Devolve os pedaços (como o MediaRecorder mandaria) e o total.
 */
export function bigWebm(root, minBytes, pieceBytes = 3 * 1024 * 1024) {
  const fixture = readFileSync(path.join(root, 'src', 'server', 'dev', 'fixtures', 'chamada-curta.webm'));
  const at = fixture.indexOf(Buffer.from([0x1f, 0x43, 0xb6, 0x75])); // primeiro Cluster
  assert.ok(at > 0, 'fixture sem Cluster');
  const parts = [fixture];
  let bytes = fixture.length;
  const clusters = fixture.subarray(at);
  while (bytes < minBytes) {
    parts.push(clusters);
    bytes += clusters.length;
  }
  const all = Buffer.concat(parts);
  const pieces = [];
  for (let i = 0; i < all.length; i += pieceBytes) pieces.push(all.subarray(i, Math.min(all.length, i + pieceBytes)));
  return { pieces, bytes: all.length };
}

/**
 * Uma chamada curta com gravação: gera o token do conector, começa a entrevista, o agente falso abre,
 * grava os `pieces`, o aluno diz uma frase e a chamada termina. `endFirst`: a entrevista termina
 * antes do `stop` da gravação (as duas ordens acontecem de verdade).
 *
 * A opção "Gravar a chamada em vídeo" é de cada aluno e vem desligada: esta função nunca mexe nela.
 * `video: true` (o padrão daqui) espera que o teste já a tenha ligado para este usuário
 * (`PUT /api/settings {recordVideo:true}`); `video: false` espera a opção desligada: a interface de
 * verdade nem manda pedaços, então aqui eles vão mesmo assim (com `record: true`) e têm de ser
 * recusados. `afterFirstChunk({ sid, recId })`: chamada depois do primeiro pedaço (para mexer em algo
 * no meio da gravação).
 */
export async function recordedCall({ c, token, FakeAgent, pieces, endFirst = false, roteiroId = 'mock-rapido-a1', mcpToken = null, video = true, afterFirstChunk = null }) {
  const tok = mcpToken ?? (await c.call('POST', '/api/connector/token', token)).json.token;
  assert.match(tok, /^il_/);
  const start = await c.call('POST', '/api/interview/start', token, { roteiroId });
  assert.equal(start.status, 200, JSON.stringify(start.json));
  const sid = start.json.sessionId;
  const agent = new FakeAgent({ url: `${c.base}/mcp`, token: tok });
  await agent.connect();
  const brief = await agent.turn();
  assert.match(brief, /CALL_STARTED/);
  let pending = agent.turn(agent.replyFor(brief));
  const state = async () => (await c.call('GET', '/api/interview/current', token)).json?.state;
  await until(async () => (await state()) === 'student_turn', 8000, 'a vez do aluno');
  const begin = await c.call('POST', '/api/recording/begin', token, { sessionId: sid, record: true, mimeType: 'video/webm;codecs=vp9,opus' });
  assert.equal(begin.json.ok, true, JSON.stringify(begin.json));
  assert.equal(begin.json.record, video, 'a chamada sai com vídeo só se a opção do aluno estava ligada no começo');
  const recId = begin.json.recId;
  await c.call('POST', '/api/recording/started', token, { recId, epochMs: Date.now() });
  for (let i = 0; i < pieces.length; i++) {
    assert.equal((await c.chunk(recId, i, pieces[i], token)).status, video ? 200 : 403, `pedaço ${i}`);
    if (i === 0 && afterFirstChunk) await afterFirstChunk({ sid, recId });
  }
  await c.call('POST', '/api/recording/cue', token, { recId, cue: { turn: null, role: 'interviewer', mode: 'interview', text: 'Hi, I am Angela.', startMs: 200, endMs: 1500 } });
  // Uma fala do aluno, para a transcrição ter os dois lados.
  assert.equal((await c.call('POST', '/api/interview/send', token, { sessionId: sid, text: 'I am a developer with eight years of experience.' })).status, 200);
  const msg = await pending;
  pending = agent.turn(agent.replyFor(msg));
  await until(async () => (await state()) === 'student_turn', 8000, 'a vez do aluno (2)');
  const stop = () => c.call('POST', '/api/recording/stop', token, { recId, measuredMs: 5200, chunks: pieces.length });
  const end = () => c.call('POST', '/api/interview/end', token, { sessionId: sid });
  if (endFirst) {
    assert.equal((await end()).status, 200);
    assert.equal((await stop()).status, 200);
  } else {
    assert.equal((await stop()).status, 200);
  }
  const info = await until(
    async () => {
      const i = (await c.call('GET', '/api/recording/info', token)).json;
      return i && i.recId === recId && ['ready', 'error', 'off'].includes(i.state) ? i : null;
    },
    15000,
    'a gravação pronta',
  );
  if (!endFirst) assert.equal((await end()).status, 200);
  await pending.catch(() => {});
  return { sid, recId, info, mcpToken: tok, record: begin.json.record };
}
