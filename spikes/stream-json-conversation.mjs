// Fase 3 — spike: UMA conversa de 3 turnos num processo `claude` persistente (stream-json).
//
// Uso: node spikes/stream-json-conversation.mjs [modelo]   (padrão: sonnet)
//
// Achados (Claude Code 2.1.337, 07/12/2026, MacBook M5):
//
// FLAGS (conferidas em `claude --help`):
//   claude -p --input-format stream-json --output-format stream-json --verbose
//          --model sonnet --system-prompt "<prompt>" --tools "" --strict-mcp-config
//          --no-session-persistence --safe-mode --disable-slash-commands
//   - Com -p, `--output-format stream-json` EXIGE `--verbose`. Sem ele a CLI sai na hora com
//     "Error: When using --print, --output-format=stream-json requires --verbose".
//   - `--input-format stream-json` só vale com -p. O processo fica vivo enquanto o stdin estiver
//     aberto; cada linha JSON no stdin é um turno. Fechar o stdin encerra o processo (código 0).
//   - `--no-session-persistence` funciona junto com stream-json: depois da execução não existe
//     pasta para spikes/.sandbox em ~/.claude/projects (conferido). A sessão não pode ser retomada,
//     o que é o que queremos.
//   - `--system-prompt` SUBSTITUI o prompt padrão do Claude Code. Conferido pelo `usage`: com um
//     prompt de 4 palavras o turno inteiro custa ~2,2 mil tokens de entrada (o prompt padrão sozinho
//     passaria de 10 mil); com o prompt da entrevista (~14 mil caracteres), ~7,5 mil.
//     `--append-system-prompt` só acrescenta ao padrão — não serve aqui.
//   - `--safe-mode` desliga CLAUDE.md, skills, plugins, hooks, MCP e output styles do usuário, mas
//     mantém login e modelo. `--disable-slash-commands` evita que um texto como "/compact" vire
//     comando. Com `--tools ""` o evento init lista zero ferramentas.
//   - O ambiente precisa ir SEM as variáveis CLAUDE_* / ANTHROPIC_* herdadas de quem chamou
//     (o app já faz isso em shellEnv()).
//
// FORMATO DAS LINHAS
//   stdin  (um turno):  {"type":"user","message":{"role":"user","content":"texto"}}\n
//   stdout (uma linha JSON por evento):
//     {"type":"system","subtype":"init","session_id":"...","model":"...","tools":[],...}  (1x POR TURNO,
//                                                       não só no início: não serve como sinal de "pronto")
//     {"type":"assistant","message":{"content":[{"type":"text","text":"..."}],...}}       (resposta inteira)
//     {"type":"result","subtype":"success","is_error":false,"result":"<texto final>",
//      "duration_ms":...,"num_turns":1,"session_id":"...","usage":{...},...}              (fim do turno)
//   Com `--include-partial-messages` também chegam {"type":"stream_event","event":{...}} com
//   content_block_delta/text_delta (útil para TTS em streaming na Fase 4).
//   Outros tipos vistos e que podem ser ignorados: system/status, system/thinking_tokens,
//   rate_limit_event. O fim de um turno é SEMPRE o evento `result` (campos úteis: result, is_error,
//   subtype, api_error_status, duration_ms, ttft_ms, usage); `is_error: true` ou subtype diferente
//   de "success" indica falha do turno.
//
// LATÊNCIA (sonnet = claude-sonnet-5-5, 3 turnos medidos):
//   init do processo 0,28 s; 1º token 0,68–1,37 s; turno completo 1,44–2,6 s (o 1º turno, que
//   inclui a subida do processo, levou 2,29 s). O processo persistente FUNCIONA; não foi preciso
//   cair para `claude -p --resume <id>` por turno.

import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const model = process.argv[2] ?? 'sonnet';
const here = path.dirname(fileURLToPath(import.meta.url));
const sandbox = path.join(here, '.sandbox'); // pasta vazia: sem CLAUDE.md, sem projeto
mkdirSync(sandbox, { recursive: true });

// Mesmo filtro do app (src/main/shellEnv.ts): nada de CLAUDE_* / ANTHROPIC_* herdado.
const LEAKY = /^(CLAUDE|ANTHROPIC|AI_AGENT|ELECTRON_|NODE_OPTIONS$|__CF)/;
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !LEAKY.test(k)));

const SYSTEM = `You are Sarah Mitchell, a friendly recruiter at Lumora Pay, doing a very short screening call.
The candidate is a Brazilian developer with A1/A2 English. Use short, simple sentences. Ask ONE question at a time.
If the candidate writes in Portuguese or asks for help, reply in Brazilian Portuguese as a coach, then repeat the question.
Reply ONLY with one JSON object, no code fences:
{"mode":"interview"|"coach","speech":"<what you say>","hidden_notes":"<private note on the candidate's English>","block_id":"intro","end_session":false}`;

const turns = [
  '[CALL_STARTED] Greet the candidate and ask the first question.',
  'Hi! I work as a backend developer with Java.',
  'Não entendi, pode me ajudar?',
];

const args = [
  '-p',
  '--input-format', 'stream-json',
  '--output-format', 'stream-json',
  '--verbose',
  '--include-partial-messages',
  '--model', model,
  '--system-prompt', SYSTEM,
  '--tools', '',
  '--strict-mcp-config',
  '--no-session-persistence',
  '--safe-mode',
  '--disable-slash-commands',
];

const t0 = performance.now();
const child = spawn('claude', args, { cwd: sandbox, env, stdio: ['pipe', 'pipe', 'pipe'] });

let buf = '';
let turnIdx = -1;
let turnStart = 0;
let firstToken = null;
const results = [];
const seenTypes = new Set();

function sendNext() {
  turnIdx++;
  if (turnIdx >= turns.length) {
    child.stdin.end();
    return;
  }
  firstToken = null;
  turnStart = performance.now();
  child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: turns[turnIdx] } }) + '\n');
}

child.stdout.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      console.log('[linha não-JSON]', line.slice(0, 120));
      continue;
    }
    seenTypes.add(ev.subtype ? `${ev.type}/${ev.subtype}` : ev.type);

    if (ev.type === 'system' && ev.subtype === 'init') {
      // Só campos neutros: nada de conta.
      console.log(
        `init em ${((performance.now() - t0) / 1000).toFixed(2)}s | modelo ${ev.model} | ferramentas ${ev.tools?.length ?? '?'} | mcp ${ev.mcp_servers?.length ?? '?'} | slash ${ev.slash_commands?.length ?? '?'}`,
      );
    }
    if (ev.type === 'stream_event' && ev.event?.delta?.type === 'text_delta' && firstToken === null) {
      firstToken = performance.now() - turnStart;
    }
    if (ev.type === 'result') {
      const total = performance.now() - turnStart;
      results.push({
        turno: turnIdx + 1,
        primeiro_token_s: firstToken === null ? null : +(firstToken / 1000).toFixed(2),
        total_s: +(total / 1000).toFixed(2),
        is_error: ev.is_error,
      });
      console.log(`\n--- turno ${turnIdx + 1} | campos do result: ${Object.keys(ev).join(', ')}`);
      console.log(`aluno: ${turns[turnIdx]}`);
      console.log(`sarah: ${String(ev.result).trim()}`);
      sendNext();
    }
  }
});

child.stderr.on('data', (d) => process.stderr.write(d));
child.on('close', (code) => {
  console.log(`\nprocesso encerrado (código ${code}). Tempo total: ${((performance.now() - t0) / 1000).toFixed(1)}s`);
  console.log('tipos de evento vistos:', [...seenTypes].join(', '));
  console.table(results);
});

sendNext();
