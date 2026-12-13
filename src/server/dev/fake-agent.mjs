// Agente falso (sem custo): um cliente MCP que se comporta como o Claude Code fazendo a entrevistadora.
// Serve para os testes (e2e.mjs) e para testar a interface sem o Claude de verdade.
//
// Uso na linha de comando (com o servidor rodando e um token gerado no site):
//   IL_MCP_URL=http://localhost:8787/mcp IL_MCP_TOKEN=il_... node src/server/dev/fake-agent.mjs
// Ele faz initialize, prompts/get e o loop de interview_turn com respostas prontas no formato que o
// reply.ts espera. Fala em português (ou "help"/"ajuda") vira uma resposta no modo coach.

const TOOL = 'interview_turn';

export class FakeAgent {
  /** @param {{ url: string, token: string, log?: (m: string) => void, delayMs?: number }} o */
  constructor(o) {
    this.url = o.url;
    this.token = o.token;
    this.log = o.log ?? (() => {});
    this.delayMs = o.delayMs ?? 0;
    this.session = null;
    this.nextId = 1;
    this.blocks = [];
    this.blockIdx = 0;
    this.mode = 'interview';
    this.replies = 0;
    /** Depois de quantas respostas (sem contar a abertura) a entrevistadora se despede. Infinity = só no fim dos blocos. */
    this.endAfter = Infinity;
    /** Every interview_turn result received, in order (the tests read the briefs and the packs). */
    this.received = [];
  }

  /** Session block ids of the `<context block="…">` packs received so far, in order. */
  packsReceived() {
    return this.received.flatMap((t) => [...t.matchAll(/<context block="([\w/-]+)">/g)].map((m) => m[1]));
  }

  /** The text of the last pack received for `blockId` (bare `req-1` or `job/req-1`), or null. */
  packOf(blockId) {
    for (let i = this.received.length - 1; i >= 0; i--) {
      const m = new RegExp(`<context block="${blockId.replace(/[/-]/g, '\\$&')}">[\\s\\S]*?</context>`).exec(this.received[i]);
      if (m) return m[0];
    }
    return null;
  }

  /** Uma chamada JSON-RPC. Devolve { status, body, headers }. */
  async rpc(method, params = {}, { notify = false, signal, session = this.session } = {}) {
    const msg = notify ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', id: this.nextId++, method, params };
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${this.token}`,
      'MCP-Protocol-Version': '2025-06-18',
    };
    if (session) headers['Mcp-Session-Id'] = session;
    const r = await fetch(this.url, { method: 'POST', headers, body: JSON.stringify(msg), signal });
    const text = await r.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    return { status: r.status, body, headers: r.headers };
  }

  async connect() {
    const init = await this.rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'fake-agent', version: '0' },
    });
    if (init.status !== 200) throw new Error(`initialize: HTTP ${init.status}`);
    this.session = init.headers.get('mcp-session-id');
    this.instructions = init.body.result.instructions;
    await this.rpc('notifications/initialized', {}, { notify: true });
    const tools = await this.rpc('tools/list');
    const prompts = await this.rpc('prompts/list');
    this.log(`conectado (sessão MCP ${this.session})`);
    return { init: init.body.result, tools: tools.body.result.tools, prompts: prompts.body.result.prompts };
  }

  async prompt() {
    const r = await this.rpc('prompts/get', { name: 'entrevista' });
    return r.body.result.messages[0].content.text;
  }

  /** Uma chamada interview_turn. Devolve o texto do resultado. */
  async turn(reply, opts = {}) {
    const args = reply === undefined ? {} : { reply };
    const r = await this.rpc('tools/call', { name: TOOL, arguments: args }, opts);
    if (r.status !== 200) {
      const err = new Error(`interview_turn: HTTP ${r.status}`);
      err.status = r.status;
      throw err;
    }
    if (r.body.error) throw new Error(`interview_turn: ${JSON.stringify(r.body.error)}`);
    const text = r.body.result.content[0].text;
    this.received.push(text);
    return text;
  }

  /** Entrevistadora falsa: monta a resposta JSON para uma mensagem recebida. */
  replyFor(message) {
    const ids = /"block_id": the block your current question belongs to, one of: ([^\n]+)\./.exec(message);
    // Ids like "perfil" or, with 2+ themes, "screening-call/perfil".
    if (ids) this.blocks = [...ids[1].matchAll(/"([\w/-]+)"/g)].map((m) => m[1]);
    /** <app> notices about themes (multi-theme calls): kept for the tests. */
    this.themeNotices ??= [];
    for (const m of message.matchAll(/<app>(THEME_(?:CHANGED|TIME_UP)[^<]*)<\/app>/g)) this.themeNotices.push(m[1]);
    // Nomes do elenco, lidos das instruções (1ª entrega): quem entrevista e o coach.
    const who = /^You are ([^,\n]+), /m.exec(message);
    if (who) this.interviewerName = who[1];
    const coachName = /In coach mode you are ([^,\n]+), not /.exec(message);
    if (coachName) this.coachName = coachName[1];
    const blocks = this.blocks.length ? this.blocks : ['perfil'];
    const student = /<student>([\s\S]*?)<\/student>/.exec(message)?.[1] ?? '';
    const r = (mode, speech, end = false, notes = '') =>
      JSON.stringify({ mode, speech, block_id: blocks[Math.min(this.blockIdx, blocks.length - 1)], hidden_notes: notes, end_session: end });

    if (message.includes('CALL_STARTED') && !message.includes('[your reply]')) {
      this.blockIdx = 0;
      const first = (this.interviewerName ?? 'Angela').split(' ')[0];
      return r('interview', `Hi, I am ${first} from Lumora Pay. Thanks for joining. Can you tell me about yourself?`);
    }
    this.replies++;
    if (/Time is over/.test(message) || this.replies >= this.endAfter) {
      return r('interview', 'Thank you for your time. The team will send you an email in a few days. Goodbye!', true);
    }
    if (/ajuda|não entendi|nao entendi|desculpa|help/i.test(student)) {
      const intro = this.mode !== 'coach' && this.coachName ? `Oi, eu sou ${this.coachName}, o seu coach. ` : '';
      this.mode = 'coach';
      return r('coach', `${intro}Sem problema! Você pode começar com "I am interested because...". Vamos tentar de novo: why are you interested in this role?`, false, 'Pediu ajuda em português.');
    }
    this.mode = 'interview';
    // The app says the theme's time is over: go to the block it names (the next theme or the closing).
    const jump = /THEME_TIME_UP:[^<]*ask the main question of block "([\w/-]+)"/.exec(message);
    const target = jump ? blocks.indexOf(jump[1]) : -1;
    if (target > this.blockIdx) {
      this.blockIdx = target;
      return r('interview', `Thanks. Let's move on. Next question about ${blocks[this.blockIdx]}: can you tell me more?`, false, 'Tempo do tema acabou.');
    }
    this.blockIdx++;
    if (this.blockIdx >= blocks.length) {
      return r('interview', 'Thank you so much. We will email you about the next steps. Goodbye!', true, 'Boa resposta final.');
    }
    return r('interview', `Great, thank you. Next question about ${blocks[this.blockIdx]}: can you tell me more?`, false, 'O aluno usou frases curtas.');
  }

  /** Loop completo: espera, responde, repete até "INTERVIEW OVER" (ou outro aviso de parada). */
  async run({ maxCalls = 500 } = {}) {
    let reply;
    for (let i = 0; i < maxCalls; i++) {
      let text = await this.turn(reply);
      reply = undefined;
      text = text.replace(/^Note: your reply was ignored[^\n]*\n\n/, '').replace(/^You have not answered this message yet[^\n]*\n\n/, '');
      if (/^INTERVIEW OVER|took over this interview|token was replaced/.test(text)) {
        this.log(`parou: ${text.slice(0, 60)}`);
        return text;
      }
      if (/^Still waiting|^The student has not started|^This call was replaced/.test(text)) continue;
      if (this.delayMs) await new Promise((res) => setTimeout(res, this.delayMs));
      reply = this.replyFor(text);
      this.log(`respondeu: ${JSON.parse(reply).speech.slice(0, 60)}`);
    }
    throw new Error('o loop passou do limite de chamadas');
  }
}

// Linha de comando.
if (import.meta.url === `file://${process.argv[1]}`) {
  const url = process.env.IL_MCP_URL ?? 'http://localhost:8787/mcp';
  const token = process.env.IL_MCP_TOKEN;
  if (!token) {
    console.error('Defina IL_MCP_TOKEN (gere em Configurações › Conector de IA).');
    process.exit(1);
  }
  const agent = new FakeAgent({ url, token, delayMs: Number(process.env.IL_FAKE_DELAY_MS ?? 800), log: (m) => console.log(`[agente falso] ${m}`) });
  await agent.connect();
  await agent.prompt();
  // Fica disponível para várias entrevistas seguidas (como rodar o comando de novo a cada uma).
  for (;;) {
    await agent.run();
    if (process.env.IL_FAKE_ONCE) break;
  }
}
