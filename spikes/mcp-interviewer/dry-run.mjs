// Ensaio sem custo: um cliente MCP falso faz o loop wait/reply contra o servidor, com
// respostas prontas, para provar o protocolo e as medições antes da rodada com o Claude.
// Uso: SPIKE_DELAY_SCALE=0.05 SPIKE_POLL_MS=2000 node spikes/mcp-interviewer/dry-run.mjs

import path from 'node:path';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { startServer, summarize } from './server.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(here, 'out', 'dry-run');
const s = await startServer({
  outDir,
  delayScale: Number(process.env.SPIKE_DELAY_SCALE ?? 0.05),
  pollMs: Number(process.env.SPIKE_POLL_MS ?? 2000),
});

let nextId = 1;
async function rpc(method, params, notify = false) {
  const body = notify ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', id: nextId++, method, params };
  const r = await fetch(s.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${s.token}` },
    body: JSON.stringify(body),
  });
  if (r.status === 202) return null;
  const j = await r.json();
  if (j.error) throw new Error(JSON.stringify(j.error));
  return j.result;
}

// Sem token deve dar 401.
const unauth = await fetch(s.url, { method: 'POST', body: '{}' });
console.log('sem token ->', unauth.status);

const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'dry', version: '0' } });
console.log('initialize ->', init.serverInfo, init.protocolVersion);
await rpc('notifications/initialized', {}, true);
console.log('tools ->', (await rpc('tools/list', {})).tools.map((t) => t.name));
console.log('prompts ->', (await rpc('prompts/list', {})).prompts.map((p) => p.name));
const pg = await rpc('prompts/get', { name: 'entrevista' });
console.log('prompt chars ->', pg.messages[0].content.text.length);

const canned = [
  { mode: 'interview', speech: 'Hi, I am Sarah from the company. How are you today?', block_id: 'perfil' },
  { mode: 'interview', speech: 'Nice to meet you. Tell me about your stack.', block_id: 'perfil' },
  { mode: 'interview', speech: 'Great. Why are you interested in this role?', block_id: 'motivacao' },
  { mode: 'coach', speech: 'Sem problema! Você pode dizer "I am interested because...". Why are you interested in this role?', block_id: 'motivacao' },
  { mode: 'interview', speech: 'Thank you. What is a project you are proud of?', block_id: 'projeto' },
];
let k = 0;
for (let guard = 0; guard < 100; guard++) {
  const w = await rpc('tools/call', { name: 'interview_wait', arguments: {} });
  const txt = w.content[0].text;
  if (txt.startsWith('INTERVIEW ENDED')) {
    console.log('ended recebido');
    break;
  }
  if (txt.startsWith('{"status":"waiting"')) {
    console.log('waiting');
    continue;
  }
  console.log('mensagem:', txt.length > 200 ? `${txt.length} chars (instruções)` : txt);
  const c = canned[Math.min(k++, canned.length - 1)];
  // a 2ª resposta testa "text" como objeto e a 3ª com cercas
  const text =
    k === 2 ? { ...c, hidden_notes: '', end_session: false } : k === 3 ? '```json\n' + JSON.stringify({ ...c, hidden_notes: 'x', end_session: false }) + '\n```' : JSON.stringify({ ...c, hidden_notes: '', end_session: false });
  const r = await rpc('tools/call', { name: 'interview_reply', arguments: { text } });
  console.log('ack:', r.content[0].text);
}
const sum = summarize(s.state);
writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(sum, null, 2));
console.log(JSON.stringify({ checks: sum.checks, stats: sum.stats, turns: sum.turns.map(({ speech, student, ...t }) => t) }, null, 1));
await s.close();
