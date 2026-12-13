// Agente falso de rascunho de conteúdo (sem custo): um cliente MCP que faz o que o Claude Code faria
// com o prompt `draft-content`: pede a próxima importação (content_next_import), lê o texto entre os
// delimitadores e manda um rascunho JSON (content_submit_draft).
//
// O "rascunho" é montado por regras fixas a partir de linhas simples do texto-fonte:
//   Theme: <título>            → id e título do tema
//   Block: <título>            → um bloco novo
//   Q: <pergunta>              → uma pergunta no bloco atual
//   Follow-up: <pergunta>      → follow-up da última pergunta
// Qualquer outra linha (inclusive uma que tente dar ordens ao agente) é ignorada, como dado.
//
// Destino `job` (vaga): cada linha "- ..." da vaga vira um requisito (`req-N`; sob um título com
// "nice" vira `nice`); o req-1 ganha evidência (se houver CV) e a 1ª história do cartão listada no
// contexto; o req-2 ganha uma lacuna.
//
// Destino `cv` (histórias do cartão): as duas primeiras linhas "- ..." do CV viram duas histórias STAR
// (título, S, T e A tirados da linha; R fica vazio e vai para `uncertain`). Outras linhas são ignoradas.

import { FakeAgent } from './fake-agent.mjs';

const NEXT = 'content_next_import';
const SUBMIT = 'content_submit_draft';

const kebab = (s) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'imported';

export class FakeDraftingAgent extends FakeAgent {
  async draftPrompt() {
    const r = await this.rpc('prompts/get', { name: 'draft-content' });
    if (r.body.error) throw new Error(`prompts/get: ${JSON.stringify(r.body.error)}`);
    return r.body.result.messages[0].content.text;
  }

  /** Uma chamada de ferramenta. Devolve { text, isError }. */
  async tool(name, args = {}) {
    const r = await this.rpc('tools/call', { name, arguments: args });
    if (r.status !== 200) throw new Error(`${name}: HTTP ${r.status}`);
    if (r.body.error) throw new Error(`${name}: ${JSON.stringify(r.body.error)}`);
    return { text: r.body.result.content[0].text, isError: r.body.result.isError === true };
  }

  next(importId) {
    return this.tool(NEXT, importId ? { importId } : {});
  }

  submit(importId, draft, uncertain) {
    return this.tool(SUBMIT, { importId, draft, ...(uncertain ? { uncertain } : {}) });
  }

  /** Lê o pedido: id, destino, o texto-fonte (só o que está entre os delimitadores com o código) e os ids do contexto. */
  static parseBrief(brief) {
    const id = /^INTERVIEW LAB: CONTENT DRAFT REQUEST \(import ([0-9a-f-]{36})\)/.exec(brief)?.[1];
    if (!id) throw new Error('pedido sem id de importação');
    // The first delimiter line of the brief is a real one (the app writes it before any untrusted text).
    const nonce = /^BEGIN UNTRUSTED (?:SOURCE TEXT|STUDENT DATA|CV TEXT) ([0-9a-f]+)$/m.exec(brief)?.[1];
    if (!nonce) throw new Error('pedido sem delimitador');
    const begin = brief.indexOf(`BEGIN UNTRUSTED SOURCE TEXT ${nonce}\n`);
    const end = brief.lastIndexOf(`\nEND UNTRUSTED SOURCE TEXT ${nonce}`);
    const source = begin < 0 ? '' : brief.slice(begin + `BEGIN UNTRUSTED SOURCE TEXT ${nonce}\n`.length, end);
    const head = brief.split('\n# Rules')[0];
    const target = /draft STAR stories for the candidate card from the student's CV/.test(head)
      ? 'cv'
      : /cross-reference with the student's CV/.test(head)
        ? 'job'
        : /a level support pack/.test(head)
          ? 'level-pack'
          : 'theme';
    const blockIds = [...brief.matchAll(/^- block ([a-z0-9_-]+):/gm)].map((m) => m[1]);
    const cvBegin = brief.indexOf(`\nBEGIN UNTRUSTED CV TEXT ${nonce}\n`);
    const cv = cvBegin < 0 ? null : brief.slice(cvBegin + `\nBEGIN UNTRUSTED CV TEXT ${nonce}\n`.length, brief.lastIndexOf(`\nEND UNTRUSTED CV TEXT ${nonce}`));
    const ids = (re) => {
      const line = re.exec(brief)?.[1] ?? '';
      return [...line.matchAll(/\b([a-z0-9]+(?:[_-][a-z0-9]+)*)\b(?: \((?:must|nice)\))?/g)].map((m) => m[1]).filter((x) => /\d/.test(x));
    };
    const storyIds = ids(/^Candidate card story ids \(the only ids allowed in storyIds\): (.*)$/m);
    const requirementIds = ids(/^Current requirement ids: (.*)$/m);
    const liBegin = brief.indexOf(`\nBEGIN UNTRUSTED LINKEDIN TEXT ${nonce}\n`);
    const linkedin = liBegin < 0 ? null : brief.slice(liBegin + `\nBEGIN UNTRUSTED LINKEDIN TEXT ${nonce}\n`.length, brief.lastIndexOf(`\nEND UNTRUSTED LINKEDIN TEXT ${nonce}`));
    // cv: the card story ids of the trusted context ("Stories in the candidate card: N (ids: …)").
    const cardIds = [...(/^Stories in the candidate card: \d+ \(ids: ([^)]*)\)/m.exec(brief)?.[1] ?? '').matchAll(/[a-z0-9]+(?:-[a-z0-9]+)*/g)].map((m) => m[0]);
    return { id, nonce, source, target, blockIds, cv, linkedin, storyIds, requirementIds, cardIds };
  }

  /** As histórias de um CV: as duas primeiras linhas "- ..." viram histórias STAR (R vazio, em `uncertain`). */
  static cvDraft(b) {
    const lines = (b.cv ?? '')
      .split('\n')
      .map((l) => /^\s*[-*•]\s+(.+)$/.exec(l)?.[1]?.trim())
      .filter(Boolean)
      .slice(0, 2);
    const stories = lines.map((line) => ({
      title: line.slice(0, 80),
      S: `I worked on this: ${line.slice(0, 400)}.`,
      T: 'I had to deliver the work described in my CV.',
      A: `I did it hands-on: ${line.slice(0, 400)}.`,
      R: '',
    }));
    return { draft: { stories }, uncertain: stories.map((_, i) => ({ field: `stories[${i}].R`, note: 'The CV gives no result for this.' })) };
  }

  /** O rascunho de uma vaga: requisitos das linhas "- ..." e notas de cruzamento fixas (ver o topo). */
  static jobDraft(b) {
    const requirements = [];
    let nice = false;
    for (const raw of b.source.split('\n')) {
      const line = raw.trim();
      if (/^#|:$|^\*\*/.test(line)) nice = /nice|bonus|plus|desej/i.test(line);
      const m = /^[-*•]\s+(.+)$/.exec(line);
      if (!m || requirements.length >= 20) continue;
      requirements.push({ id: `req-${requirements.length + 1}`, text: m[1].slice(0, 200), kind: nice ? 'nice' : 'must' });
    }
    const matchNotes = [];
    if (requirements[0]) {
      matchNotes.push({
        requirementId: 'req-1',
        evidence: b.cv ? 'The CV shows related work experience.' : '',
        ...(b.cv ? {} : { gap: 'No CV to check.' }),
        storyIds: b.storyIds.slice(0, 1),
      });
    }
    if (requirements[1]) matchNotes.push({ requirementId: 'req-2', evidence: '', gap: 'Not shown in the CV.', storyIds: [] });
    return { requirements, matchNotes };
  }

  /** O rascunho de um tema a partir das linhas simples do texto. */
  static themeDraft(source) {
    let title = 'Imported theme';
    const blocks = [];
    for (const raw of source.split('\n')) {
      const line = raw.trim();
      let m;
      if ((m = /^Theme:\s*(.+)$/.exec(line))) title = m[1];
      else if ((m = /^Block:\s*(.+)$/.exec(line))) blocks.push({ id: kebab(m[1]), title: m[1], purpose: '', grammarPointIds: [], questions: [] });
      else if ((m = /^Q:\s*(.+)$/.exec(line)) && blocks.length) {
        const b = blocks.at(-1);
        b.questions.push({ id: `q${b.questions.length + 1}`, text: m[1], variations: [], followUps: [], checks: [] });
      } else if ((m = /^Follow-up:\s*(.+)$/.exec(line)) && blocks.at(-1)?.questions.length) blocks.at(-1).questions.at(-1).followUps.push(m[1]);
    }
    return { id: kebab(title), title, summary: '', kind: 'screening', durationHintMin: 6, blocks, selfCheck: [] };
  }

  /** O rascunho de um pacote de nível: uma frase-modelo por bloco do tema. */
  static packDraft(blockIds) {
    return {
      hintTiming: 'after-attempt',
      frames: blockIds.map((blockId) => ({ blockId, template: 'I work as a {role}.', slots: { role: ['developer', 'designer'] } })),
      vocabulary: [{ term: 'deadline', glossPt: 'prazo', category: 'work' }],
      commonMistakes: [{ wrong: 'I have 25 years.', right: 'I am 25 years old.' }],
      explanationsPt: [],
      modelAnswers: [],
    };
  }

  /** Loop completo do prompt: pede, rascunha e manda até não haver mais nada. Devolve os ids rascunhados. */
  async run({ max = 20 } = {}) {
    const done = [];
    for (let i = 0; i < max; i++) {
      const next = await this.next();
      if (next.isError) throw new Error(`content_next_import: ${next.text}`);
      if (/^No content import is waiting/.test(next.text)) return done;
      const b = FakeDraftingAgent.parseBrief(next.text);
      if (b.target === 'cv') {
        const { draft, uncertain } = FakeDraftingAgent.cvDraft(b);
        const r = await this.submit(b.id, draft, uncertain);
        if (r.isError) throw new Error(`content_submit_draft: ${r.text}`);
        done.push(b.id);
        continue;
      }
      const draft = b.target === 'theme' ? FakeDraftingAgent.themeDraft(b.source) : b.target === 'job' ? FakeDraftingAgent.jobDraft(b) : FakeDraftingAgent.packDraft(b.blockIds);
      const r = await this.submit(b.id, draft, [{ field: 'summary', note: 'The source has no summary.' }]);
      if (r.isError) throw new Error(`content_submit_draft: ${r.text}`);
      done.push(b.id);
    }
    throw new Error('o loop passou do limite');
  }
}
