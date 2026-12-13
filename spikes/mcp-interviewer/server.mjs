// Spike: Interview Lab como servidor MCP remoto (Streamable HTTP, só JSON, sem SSE).
//
// O agente do convidado (Claude Code) faz o papel da Sarah em loop:
//   interview_wait  -> long-poll (até POLL_MS) que entrega a próxima fala do aluno
//   interview_reply -> recebe o JSON da Sarah; o servidor roda parseReply e mede
// O "aluno" é um roteiro dentro do servidor (falas com atraso contado a partir da última
// resposta da Sarah). Zero dependências novas: http do Node + módulos TS do app via
// type stripping (com um hook que acrescenta ".ts" aos imports sem extensão).
//
// Uso isolado: node spikes/mcp-interviewer/server.mjs  (imprime porta; token em out/token.txt)
// Normalmente é usado pelo run.mjs.

import http from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

registerHooks({
  resolve(spec, ctx, next) {
    try {
      return next(spec, ctx);
    } catch (e) {
      if (spec.startsWith('.') && !/\.[cm]?[jt]s$/.test(spec)) return next(`${spec}.ts`, ctx);
      throw e;
    }
  },
});

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const { loadInterviewContent } = await import(path.join(root, 'src/main/interview/content.ts'));
const { buildSystemPrompt, buildKickoffMessage, buildStudentMessage } = await import(
  path.join(root, 'src/main/interview/prompt.ts')
);
const { parseReply } = await import(path.join(root, 'src/main/interview/reply.ts'));

const SERVER_NAME = 'interview-lab';

// Respostas do aluno que dependem do que a Sarah perguntou (palavras-chave simples).
function answerFor(lastSpeech, hesitant) {
  const s = (lastSpeech || '').toLowerCase();
  const pre = hesitant ? 'Let me try... ' : '';
  if (/why|interest|motivat/.test(s)) return `${pre}I am interested in this role because I want to work in an international team.`;
  if (/project|proud/.test(s)) return `${pre}I am proud of a dashboard project. I built it with React for my company.`;
  if (/start|question/.test(s)) return `${pre}I can start in one month. What is the next step?`;
  return `${pre}I work with React and TypeScript. I build web pages for an online store.`;
}

/** Roteiro do aluno: índice = número de respostas da Sarah já recebidas (1 = abertura). */
function studentScript(scale) {
  return [
    { label: 'a', delayMs: 3000 * scale, text: () => "Hi Sarah, I'm fine, thanks. I'm Carlos, a frontend developer." },
    { label: 'b', delayMs: 70000 * scale, text: (last) => answerFor(last, false) },
    { label: 'c', delayMs: 3000 * scale, text: () => 'Desculpa, não entendi. Pode me ajudar?' },
    { label: 'd', delayMs: 3000 * scale, text: (last) => answerFor(last, true) },
  ];
}

const TOOLS = [
  {
    name: 'interview_wait',
    description:
      'Interview Lab call loop, step 1 of 2. Waits (up to ~40 s) for the next thing to do and returns it. ' +
      'The FIRST call returns your full instructions (you play Sarah, the interviewer) plus the call-start message. ' +
      'Later calls return what the student just said. If it returns {"status":"waiting"}, call interview_wait again immediately. ' +
      'If it says the interview ended, stop calling tools. Never answer the student in plain chat: always use interview_reply.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'interview_reply',
    description:
      "Interview Lab call loop, step 2 of 2. Sends Sarah's reply for the message you just got from interview_wait. " +
      '"text" must be exactly the single JSON object required by the instructions ' +
      '({"mode":...,"speech":...,"block_id":...,"hidden_notes":...,"end_session":...}), with no extra text. ' +
      'After it returns, call interview_wait again right away.',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', description: "Sarah's reply: one JSON object as a string." } },
      required: ['text'],
      additionalProperties: false,
    },
  },
];

const PROMPT_TEXT =
  'Start the Interview Lab call now. Call the interview_wait tool (Interview Lab MCP server) and follow the instructions it returns: ' +
  'you play Sarah, the interviewer. Send every reply with interview_reply, then call interview_wait again, and keep looping ' +
  'until interview_wait says the interview ended. Do not write anything outside the tool calls while the call is running.';

const INSTRUCTIONS =
  'Interview Lab: you play Sarah, an English job interviewer, in a live voice call. Loop: interview_wait -> interview_reply -> interview_wait ... ' +
  'Reply fast (the student is waiting on a voice call). Write nothing outside the tool calls until interview_wait says the interview ended.';

/** Métricas por turno a partir do estado do servidor. */
export function summarize(st) {
  const turns = st.turns.map((t) => ({
    label: t.label,
    student: t.text || null,
    emptyPolls: t.emptyPolls,
    waitCalls: t.waitCalls,
    agentWasPolling: t.waitArrivedAt != null && t.availableAt != null ? t.waitArrivedAt <= t.availableAt : null,
    deliveryLagMs: t.deliveredAt && t.availableAt ? t.deliveredAt - t.availableAt : null,
    genMs: t.replyAt && t.deliveredAt ? t.replyAt - t.deliveredAt : null,
    totalMs: t.replyAt && t.availableAt ? t.replyAt - t.availableAt : null,
    format: t.parsed?.format ?? null,
    mode: t.parsed?.mode ?? null,
    blockId: t.parsed?.blockId ?? null,
    endSession: t.parsed?.endSession ?? null,
    textWasObject: t.textWasObject ?? null,
    speech: t.parsed?.speech ?? null,
  }));
  const byLabel = Object.fromEntries(turns.map((t) => [t.label, t]));
  const coachOk = byLabel.c?.mode === 'coach';
  const backOk = byLabel.d?.mode === 'interview';
  const sameQuestion = byLabel.c && byLabel.b ? byLabel.c.blockId === byLabel.b.blockId : null;
  return { phase: st.phase, replies: st.replies, stats: st.stats, turns, checks: { coachOnPortuguese: coachOk, backToInterview: backOk, coachKeptSameBlock: sameQuestion } };
}

export async function startServer({ outDir, port = 0, delayScale = 1, pollMs = 40000 } = {}) {
  mkdirSync(outDir, { recursive: true });
  const token = randomBytes(24).toString('hex');
  writeFileSync(path.join(outDir, 'token.txt'), `${token}\n`, { mode: 0o600 });
  const logFile = path.join(outDir, 'server.log');
  const eventsFile = path.join(outDir, 'events.jsonl');
  writeFileSync(logFile, '');
  writeFileSync(eventsFile, '');
  const t0 = Date.now();
  const log = (msg) => appendFileSync(logFile, `${new Date().toISOString()} +${((Date.now() - t0) / 1000).toFixed(3)}s ${msg}\n`);
  const event = (type, data = {}) =>
    appendFileSync(eventsFile, `${JSON.stringify({ t: Date.now(), rel: Date.now() - t0, type, ...data })}\n`);

  const content = loadInterviewContent(path.join(root, 'content'), 'mock-rapido-a1', path.join(outDir, 'no-profile.yaml'));
  const systemPrompt = buildSystemPrompt(content);
  const blockIds = content.roteiro.blocos.map((b) => b.id);
  const script = studentScript(delayScale);

  const firstPayload =
    `INTERVIEW LAB — SARAH INSTRUCTIONS (follow them for the whole call)\n\n${systemPrompt}\n\n` +
    `# How this call works (tool loop)\n` +
    `- Each message you must answer comes from interview_wait. Answer it by calling interview_reply with "text" set to your JSON reply object (exactly the reply format above).\n` +
    `- Right after interview_reply returns, call interview_wait again. If it returns {"status":"waiting"}, call it again immediately.\n` +
    `- This is a live voice call: reply as fast as you can, think briefly.\n` +
    `- Do not write anything outside the tool calls. Do not stop until interview_wait says the interview ended.\n\n` +
    `# First message\n${buildKickoffMessage(content.profile)}`;

  // --- estado da entrevista ---
  const st = {
    phase: 'init', // init | owed (Sarah deve responder) | student (esperando aluno) | ended
    replies: 0,
    turns: [], // {idx,label,text,message,availableAt,deliveredAt,replyAt,emptyPolls,waitCalls,redelivered}
    current: null,
    pendingWait: null, // {res, id, timer, arrivedAt}
    timer: null,
    mode: 'interview',
    blockId: null,
    lastSpeech: '',
    stats: { initialize: 0, toolsList: 0, promptsList: 0, promptsGet: 0, waitCalls: 0, replyCalls: 0, otherCalls: 0, anomalies: [] },
  };

  function rpcResult(id, result) {
    return { jsonrpc: '2.0', id, result };
  }
  function textResult(text, isError = false) {
    return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
  }
  function send(res, status, body, headers = {}) {
    if (res.writableEnded || res.destroyed) return false;
    const data = body === undefined ? '' : JSON.stringify(body);
    res.writeHead(status, { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers });
    res.end(data);
    return true;
  }

  function makeAvailable(turn) {
    turn.availableAt = Date.now();
    event('utterance_available', { idx: turn.idx, label: turn.label });
    log(`STUDENT utterance ${turn.label} available`);
    if (st.pendingWait) deliverTo(st.pendingWait);
  }

  function deliverTo(w) {
    const turn = st.current;
    if (!turn || !turn.availableAt || turn.deliveredAt) return false;
    clearTimeout(w.timer);
    st.pendingWait = null;
    const ok = send(w.res, 200, rpcResult(w.id, textResult(turn.message)));
    if (!ok) {
      log('WAIT response closed before delivery; utterance kept');
      return false;
    }
    turn.deliveredAt = Date.now();
    turn.waitArrivedAt = w.arrivedAt;
    st.phase = 'owed';
    event('utterance_delivered', { idx: turn.idx, label: turn.label, waitArrivedAt: w.arrivedAt });
    log(`WAIT delivered turn ${turn.label} (${turn.message.length} chars)`);
    return true;
  }

  function scheduleNext() {
    const i = st.replies - 1; // depois da abertura (replies=1) vem script[0]
    if (i >= script.length) {
      st.phase = 'ended';
      event('ended');
      log('INTERVIEW ended (script done)');
      return;
    }
    const s = script[i];
    const text = s.text(st.lastSpeech);
    const studentTurnsSoFar = st.turns.filter((t) => t.label !== 'kickoff').length + 1;
    const turn = {
      idx: st.turns.length,
      label: s.label,
      text,
      message: buildStudentMessage(text, 40 - studentTurnsSoFar),
      availableAt: null,
      deliveredAt: null,
      replyAt: null,
      emptyPolls: 0,
      waitCalls: 0,
    };
    st.turns.push(turn);
    st.current = turn;
    st.phase = 'student';
    st.timer = setTimeout(() => makeAvailable(turn), s.delayMs);
  }

  function handleWait(id, res) {
    st.stats.waitCalls++;
    const arrivedAt = Date.now();
    event('wait_call', { phase: st.phase });
    if (st.phase === 'init') {
      const turn = { idx: 0, label: 'kickoff', text: '', message: firstPayload, availableAt: arrivedAt, deliveredAt: null, replyAt: null, emptyPolls: 0, waitCalls: 1 };
      st.turns.push(turn);
      st.current = turn;
      log(`WAIT first call -> instructions+kickoff (${firstPayload.length} chars)`);
      deliverTo({ res, id, arrivedAt, timer: null });
      return;
    }
    if (st.phase === 'ended') {
      log('WAIT -> ended');
      event('wait_ended_returned');
      send(res, 200, rpcResult(id, textResult('INTERVIEW ENDED. The call is over: stop looping and do not call any more tools. Reply with one short line: "Call finished."')));
      return;
    }
    if (st.current) st.current.waitCalls++;
    if (st.phase === 'owed') {
      st.stats.anomalies.push({ at: arrivedAt - t0, what: 'wait while reply owed' });
      log('WAIT while reply owed -> re-sending same message with reminder');
      send(res, 200, rpcResult(id, textResult(`You have not replied to this message yet. Call interview_reply first.\n\n${st.current.message}`)));
      return;
    }
    // phase student
    if (st.pendingWait) {
      st.stats.anomalies.push({ at: arrivedAt - t0, what: 'concurrent wait' });
      clearTimeout(st.pendingWait.timer);
      send(st.pendingWait.res, 200, rpcResult(st.pendingWait.id, textResult(JSON.stringify({ status: 'waiting', hint: 'superseded; call interview_wait again' }))));
      st.pendingWait = null;
    }
    const w = { res, id, arrivedAt, timer: null };
    if (st.current.availableAt && !st.current.deliveredAt) {
      deliverTo(w);
      return;
    }
    w.timer = setTimeout(() => {
      if (st.pendingWait !== w) return;
      st.pendingWait = null;
      st.current.emptyPolls++;
      event('wait_empty', { idx: st.current.idx });
      log(`WAIT timeout (${pollMs} ms) -> waiting`);
      send(res, 200, rpcResult(id, textResult(JSON.stringify({ status: 'waiting', hint: 'The student is still speaking/thinking. Call interview_wait again now.' }))));
    }, pollMs);
    res.on('close', () => {
      if (st.pendingWait === w && !res.writableEnded) {
        clearTimeout(w.timer);
        st.pendingWait = null;
        st.stats.anomalies.push({ at: Date.now() - t0, what: 'client aborted long-poll' });
        log('WAIT aborted by client');
        event('wait_aborted');
      }
    });
    st.pendingWait = w;
    log('WAIT holding (long-poll)');
  }

  function handleReply(id, args, res) {
    st.stats.replyCalls++;
    const now = Date.now();
    let raw = args?.text;
    let textWasObject = false;
    if (raw && typeof raw === 'object') {
      raw = JSON.stringify(raw);
      textWasObject = true;
    }
    raw = String(raw ?? '');
    const turn = st.current;
    if (st.phase !== 'owed') {
      st.stats.anomalies.push({ at: now - t0, what: `reply in phase ${st.phase}` });
      log(`REPLY out of order (phase ${st.phase})`);
      event('reply_out_of_order', { phase: st.phase });
      send(res, 200, rpcResult(id, textResult('No message is waiting for a reply. Call interview_wait.')));
      return;
    }
    const parsed = parseReply(raw, { validBlockIds: blockIds, previousBlockId: st.blockId, previousMode: st.mode });
    turn.replyAt = now;
    turn.raw = raw;
    turn.textWasObject = textWasObject;
    turn.parsed = parsed;
    st.mode = parsed.mode;
    st.blockId = parsed.blockId;
    st.lastSpeech = parsed.speech;
    st.replies++;
    event('reply', {
      idx: turn.idx,
      label: turn.label,
      format: parsed.format,
      mode: parsed.mode,
      blockId: parsed.blockId,
      endSession: parsed.endSession,
      speech: parsed.speech,
      notesChars: parsed.hiddenNotes.length,
      rawChars: raw.length,
      textWasObject,
      latencyFromAvailableMs: turn.availableAt ? now - turn.availableAt : null,
      genFromDeliveredMs: turn.deliveredAt ? now - turn.deliveredAt : null,
    });
    log(`REPLY turn ${turn.label}: format=${parsed.format} mode=${parsed.mode} block=${parsed.blockId} end=${parsed.endSession} speech="${parsed.speech.slice(0, 80)}"`);
    if (parsed.endSession) {
      st.phase = 'ended';
      event('ended', { by: 'end_session' });
      log('INTERVIEW ended (end_session=true)');
    } else {
      scheduleNext();
    }
    const ack = st.phase === 'ended' ? 'Reply received. Call interview_wait once more.' : 'Reply received. Call interview_wait now.';
    send(res, 200, rpcResult(id, textResult(ack)));
  }

  function handleRpc(msg, res, isInit) {
    const { id, method, params } = msg;
    const isNotification = id === undefined || id === null;
    switch (method) {
      case 'initialize':
        st.stats.initialize++;
        return send(
          res,
          200,
          rpcResult(id, {
            protocolVersion: params?.protocolVersion ?? '2025-06-18',
            capabilities: { tools: { listChanged: false }, prompts: { listChanged: false } },
            serverInfo: { name: SERVER_NAME, version: '0.0.1-spike' },
            instructions: INSTRUCTIONS,
          }),
          { 'Mcp-Session-Id': randomUUID() },
        );
      case 'notifications/initialized':
        return send(res, 202);
      case 'ping':
        return send(res, 200, rpcResult(id, {}));
      case 'tools/list':
        st.stats.toolsList++;
        return send(res, 200, rpcResult(id, { tools: TOOLS }));
      case 'prompts/list':
        st.stats.promptsList++;
        return send(res, 200, rpcResult(id, { prompts: [{ name: 'entrevista', description: 'Start the Interview Lab call (you play Sarah).' }] }));
      case 'prompts/get':
        st.stats.promptsGet++;
        event('prompts_get', { name: params?.name });
        if (params?.name !== 'entrevista') return send(res, 200, { jsonrpc: '2.0', id, error: { code: -32602, message: 'Unknown prompt' } });
        return send(res, 200, rpcResult(id, { description: 'Start the Interview Lab call', messages: [{ role: 'user', content: { type: 'text', text: PROMPT_TEXT } }] }));
      case 'tools/call': {
        const name = params?.name;
        event('tools_call', { name });
        if (name === 'interview_wait') return handleWait(id, res);
        if (name === 'interview_reply') return handleReply(id, params?.arguments, res);
        st.stats.otherCalls++;
        return send(res, 200, rpcResult(id, textResult(`Unknown tool ${name}`, true)));
      }
      default:
        if (isNotification) return send(res, 202);
        return send(res, 200, { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname !== '/mcp') {
      log(`${req.method} ${url.pathname} -> 404`);
      return send(res, 404, { error: 'not found' });
    }
    if (req.method !== 'POST') {
      log(`${req.method} /mcp -> 405`);
      res.writeHead(405, { Allow: 'POST' });
      return res.end();
    }
    if (req.headers.authorization !== `Bearer ${token}`) {
      log(`POST /mcp -> 401 (bad or missing token)`);
      return send(res, 401, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized' } });
    }
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => {
      body += c;
      if (body.length > 1_000_000) req.destroy();
    });
    req.on('end', () => {
      let msg;
      try {
        msg = JSON.parse(body);
      } catch {
        log('POST /mcp parse error');
        return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      }
      if (Array.isArray(msg)) msg = msg[0]; // spike: lote não é usado pelos clientes atuais
      const tool = msg?.method === 'tools/call' ? ` tool=${msg.params?.name}` : '';
      log(`POST /mcp ${msg?.method}${tool} id=${msg?.id ?? '-'} proto=${req.headers['mcp-protocol-version'] ?? '-'}`);
      try {
        handleRpc(msg, res);
      } catch (e) {
        log(`ERROR ${e?.stack ?? e}`);
        send(res, 200, { jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32603, message: 'Internal error' } });
      }
    });
  });
  server.requestTimeout = 0;
  server.headersTimeout = 60000;
  server.keepAliveTimeout = 10 * 60 * 1000;

  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  const actualPort = server.address().port;
  log(`listening on 127.0.0.1:${actualPort} (delayScale=${delayScale}, pollMs=${pollMs}); first payload ${firstPayload.length} chars`);

  return {
    port: actualPort,
    token,
    url: `http://127.0.0.1:${actualPort}/mcp`,
    state: st,
    t0,
    firstPayloadChars: firstPayload.length,
    promptText: PROMPT_TEXT,
    close: () =>
      new Promise((r) => {
        clearTimeout(st.timer);
        if (st.pendingWait) clearTimeout(st.pendingWait.timer);
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const s = await startServer({
    outDir: path.join(here, 'out'),
    port: Number(process.env.SPIKE_PORT ?? 0),
    delayScale: Number(process.env.SPIKE_DELAY_SCALE ?? 1),
    pollMs: Number(process.env.SPIKE_POLL_MS ?? 40000),
  });
  console.log(`MCP em ${s.url} (token em out/token.txt)`);
  process.on('SIGINT', async () => {
    await s.close();
    process.exit(0);
  });
}
