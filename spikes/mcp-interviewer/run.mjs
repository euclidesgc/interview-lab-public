// Rodada real: sobe o servidor MCP, roda UM `claude -p` (Sonnet) que faz a Sarah pelo loop
// de ferramentas e junta as medições. Gasta a assinatura: rode uma vez só.
//
// Tentativa 1 usa o prompt MCP como slash command (/mcp__interview-lab__entrevista).
// Se o claude sair sem nenhum tools/call (o -p não expandiu o prompt), repete UMA vez com o
// texto do prompt. Prazo de 8 minutos por tentativa; o grupo de processos do claude é morto
// pelo PID se passar disso.
//
// Uso: node spikes/mcp-interviewer/run.mjs

import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer, summarize } from './server.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, 'out');
const sandbox = path.join(out, 'sandbox'); // pasta vazia: sem CLAUDE.md de projeto
mkdirSync(sandbox, { recursive: true });
const HARD_TIMEOUT_MS = 8 * 60 * 1000;

// Mesmo filtro do app (src/main/shellEnv.ts): variáveis herdadas de outra sessão do Claude saem.
const LEAKY = /^(CLAUDE|ANTHROPIC|AI_AGENT|ELECTRON_|NODE_OPTIONS$|__CF)/;
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !LEAKY.test(k)));

function preflight() {
  try {
    const raw = execFileSync('claude', ['auth', 'status'], { env, cwd: sandbox, encoding: 'utf8', timeout: 30000 });
    const j = JSON.parse(raw);
    return { loggedIn: j.loggedIn === true };
  } catch {
    return { loggedIn: 'desconhecido' };
  }
}

function transcriptStats(sessionId) {
  if (!sessionId) return null;
  const base = path.join(os.homedir(), '.claude', 'projects');
  let file = null;
  for (const d of readdirSync(base)) {
    const f = path.join(base, d, `${sessionId}.jsonl`);
    if (existsSync(f)) file = f;
  }
  if (!file) return { file: null };
  const texts = [];
  const tools = {};
  let assistantMsgs = 0;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev.type !== 'assistant') continue;
    assistantMsgs++;
    for (const b of ev.message?.content ?? []) {
      if (b.type === 'text' && b.text?.trim()) texts.push({ chars: b.text.length, excerpt: b.text.trim().slice(0, 120) });
      if (b.type === 'tool_use') tools[b.name] = (tools[b.name] ?? 0) + 1;
      if (b.type === 'thinking') tools['(thinking)'] = (tools['(thinking)'] ?? 0) + 1;
    }
  }
  return { file, assistantMsgs, textBlocks: texts, toolUses: tools };
}

async function attempt(n, mode) {
  const dir = path.join(out, `attempt-${n}`);
  const srv = await startServer({ outDir: dir, delayScale: 1, pollMs: 40000 });
  const mcpConfig = path.join(dir, 'mcp-config.json');
  writeFileSync(
    mcpConfig,
    JSON.stringify({ mcpServers: { 'interview-lab': { type: 'http', url: srv.url, headers: { Authorization: `Bearer ${srv.token}` } } } }, null, 2),
    { mode: 0o600 },
  );
  const prompt = mode === 'slash' ? '/mcp__interview-lab__entrevista' : srv.promptText;
  const args = [
    '-p',
    prompt, // logo depois do -p: --allowedTools e --mcp-config são variádicos e comeriam o prompt
    '--model', 'sonnet',
    '--output-format', 'json',
    '--max-budget-usd', '1',
    '--strict-mcp-config',
    '--mcp-config', mcpConfig,
    '--allowedTools', 'mcp__interview-lab__interview_wait,mcp__interview-lab__interview_reply',
  ];
  const spawnRel = Date.now() - srv.t0;
  const child = spawn('claude', args, { cwd: sandbox, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  writeFileSync(path.join(dir, 'claude.pid'), `${child.pid}\n`);
  console.log(`[tentativa ${n}] modo=${mode} claude pid=${child.pid} porta=${srv.port}`);
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c) => (stdout += c));
  child.stderr.on('data', (c) => (stderr += c));
  let timedOut = false;
  const killer = setTimeout(() => {
    timedOut = true;
    console.log(`[tentativa ${n}] prazo de 8 min estourado: matando o grupo ${child.pid}`);
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {}
    setTimeout(() => {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {}
    }, 5000).unref();
  }, HARD_TIMEOUT_MS);
  const exit = await new Promise((r) => child.on('exit', (code, sig) => r({ code, sig })));
  clearTimeout(killer);
  // garante que nada do grupo ficou para trás
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {}
  const exitRel = Date.now() - srv.t0;
  writeFileSync(path.join(dir, 'claude-stdout.json'), stdout);
  writeFileSync(path.join(dir, 'claude-stderr.log'), stderr);

  let result = null;
  try {
    result = JSON.parse(stdout.trim().split('\n').pop());
  } catch {}
  const sum = summarize(srv.state);
  const events = readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const firstRpcLine = readFileSync(path.join(dir, 'server.log'), 'utf8').split('\n').find((l) => l.includes(' initialize '));
  const firstWait = events.find((e) => e.type === 'wait_call');
  const report = {
    attempt: n,
    mode,
    pid: child.pid,
    exit,
    timedOut,
    spawnRelMs: spawnRel,
    exitRelMs: exitRel,
    wallMs: exitRel - spawnRel,
    firstInitializeLine: firstRpcLine ?? null,
    firstWaitRelMs: firstWait ? firstWait.rel - spawnRel : null,
    firstPayloadChars: srv.firstPayloadChars,
    result: result && {
      subtype: result.subtype,
      is_error: result.is_error,
      duration_ms: result.duration_ms,
      duration_api_ms: result.duration_api_ms,
      num_turns: result.num_turns,
      total_cost_usd: result.total_cost_usd,
      usage: result.usage,
      modelUsage: result.modelUsage,
      permission_denials: result.permission_denials,
      session_id: result.session_id,
      resultExcerpt: typeof result.result === 'string' ? result.result.slice(0, 200) : null,
    },
    summary: sum,
    transcript: transcriptStats(result?.session_id),
  };
  writeFileSync(path.join(dir, 'report.json'), JSON.stringify(report, null, 2));
  await srv.close();
  return report;
}

console.log('preflight:', preflight());
let rep = await attempt(1, 'slash');
const calls = rep.summary.stats.waitCalls + rep.summary.stats.replyCalls;
if (calls === 0 && !rep.timedOut) {
  console.log('[tentativa 1] nenhum tools/call: repetindo com o texto do prompt');
  rep = await attempt(2, 'text');
}
const brief = {
  attempt: rep.attempt,
  mode: rep.mode,
  exit: rep.exit,
  timedOut: rep.timedOut,
  wallMs: rep.wallMs,
  firstWaitRelMs: rep.firstWaitRelMs,
  stats: rep.summary.stats,
  checks: rep.summary.checks,
  turns: rep.summary.turns.map(({ student, speech, ...t }) => ({ ...t, speech: speech?.slice(0, 90) })),
  result: rep.result && { ...rep.result, modelUsage: undefined },
  transcript: rep.transcript && { assistantMsgs: rep.transcript.assistantMsgs, toolUses: rep.transcript.toolUses, textBlocks: rep.transcript.textBlocks },
};
console.log(JSON.stringify(brief, null, 1));
