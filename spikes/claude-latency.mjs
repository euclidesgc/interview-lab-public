// Fase 0 — validação do Claude Code como "cérebro" do entrevistador.
// Sobe UM processo persistente (stream-json in/out), envia vários turnos
// e mede: tempo de inicialização, tempo até o 1º token e tempo total por turno.
//
// Uso: node spikes/claude-latency.mjs [modelo]   (ex.: haiku, sonnet)

import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const model = process.argv[2] ?? 'haiku';
const here = path.dirname(fileURLToPath(import.meta.url));
const sandbox = path.join(here, '.sandbox'); // pasta vazia: sem CLAUDE.md, sem projeto
mkdirSync(sandbox, { recursive: true });

const SYSTEM = `You are Sarah, a friendly tech recruiter doing a short screening call.
The candidate is a Brazilian developer with A1/A2 English.
Speak slowly, use short and simple sentences, ask ONE question at a time.
If the candidate speaks Portuguese or asks for help, switch to COACH mode and help in Brazilian Portuguese.

Reply ALWAYS in this exact format:
MODE: interview|coach
<what you say out loud, 1-3 short sentences>
NOTES: <one short private note about the candidate's English, for the final report>`;

const turns = [
  '[call started — greet the candidate and ask the first question]',
  "Hi! I work as a backend developer. I work with Java and SQL, and I use Java daily to build APIs.",
  'Desculpa, não sei como responder por que eu quero essa vaga. Pode me ajudar?',
  "Let me think for a second... I'm interested in this role because I want to work in an international team.",
];

const args = [
  '-p',
  '--input-format', 'stream-json',
  '--output-format', 'stream-json',
  '--include-partial-messages',
  '--verbose',
  '--model', model,
  '--system-prompt', SYSTEM,
  '--tools', '',
  '--strict-mcp-config',
  '--no-session-persistence',
];

const t0 = performance.now();
const child = spawn('claude', args, { cwd: sandbox, stdio: ['pipe', 'pipe', 'pipe'] });

let buf = '';
let turnIdx = -1;
let turnStart = 0;
let firstToken = null;
let text = '';
const results = [];

function sendNext() {
  turnIdx++;
  if (turnIdx >= turns.length) {
    child.stdin.end();
    return;
  }
  text = '';
  firstToken = null;
  turnStart = performance.now();
  const msg = { type: 'user', message: { role: 'user', content: turns[turnIdx] } };
  child.stdin.write(JSON.stringify(msg) + '\n');
}

child.stdout.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }

    if (ev.type === 'system' && ev.subtype === 'init') {
      console.log(`init em ${((performance.now() - t0) / 1000).toFixed(2)}s (modelo: ${ev.model})`);
    }
    if (ev.type === 'stream_event' && ev.event?.type === 'content_block_delta' && ev.event.delta?.type === 'text_delta') {
      if (firstToken === null) firstToken = performance.now() - turnStart;
      text += ev.event.delta.text;
    }
    if (ev.type === 'result') {
      const total = performance.now() - turnStart;
      results.push({ turno: turnIdx + 1, primeiro_token_s: +(firstToken / 1000).toFixed(2), total_s: +(total / 1000).toFixed(2) });
      console.log(`\n--- turno ${turnIdx + 1} | 1º token ${(firstToken / 1000).toFixed(2)}s | total ${(total / 1000).toFixed(2)}s`);
      console.log(`aluno: ${turns[turnIdx]}`);
      console.log(text.trim());
      sendNext();
    }
  }
});

child.stderr.on('data', (d) => process.stderr.write(d));
child.on('close', (code) => {
  console.log(`\nprocesso encerrado (código ${code}). Tempo total: ${((performance.now() - t0) / 1000).toFixed(1)}s`);
  console.table(results);
});

// O 1º turno sai logo após o spawn, junto com a inicialização (como no app real,
// onde o processo é aberto quando o aluno entra na tela da chamada).
sendNext();
