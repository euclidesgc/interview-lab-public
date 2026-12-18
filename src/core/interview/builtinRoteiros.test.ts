// Every built-in roteiro (content/roteiros/*.yaml) is seeded on boot (when missing). This test loads them ALL the
// way the seed does (roteirosToBundles), validates them with the real validators and builds the
// interview prompt and the session context from each one, at every CEFR level. A new file that is
// invalid, repeats an id or breaks the company rule fails here, with the file name in the message.
// It also covers the optional YAML keys the built-in content may use (kind, levels, PAR...).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { CEFR_LEVELS, THEME_KINDS, resolveLevelPack, validateCompany, validateLevelPack, validateTheme, type ThemeBundle } from '../../shared/themes.ts';
import { DEFAULT_LEVEL_PROFILES } from '../../shared/levelProfiles.ts';
import { bundleToContent, roteirosToBundles, roteiroToBundle, sharedToLibraries } from './themeConvert.ts';
import { buildSystemPrompt } from './prompt.ts';
import { composeSessionContext, estimateTokens, LOOP_RULES_RESERVE, TOKEN_BUDGET } from './context.ts';

const contentDir = path.resolve('content');
const readYaml = (...p: string[]) => parse(readFileSync(path.join(contentDir, ...p), 'utf8'));
const files = () =>
  readdirSync(path.join(contentDir, 'roteiros'))
    .filter((f) => f.endsWith('.yaml'))
    .sort()
    .map((file) => ({ file, data: readYaml('roteiros', file) }));
const libs = () => sharedToLibraries(readYaml('shared', 'kit-sobrevivencia.yaml'), readYaml('shared', 'regras-gramaticais.yaml'));
const NAMES = { interviewer: 'Angela Martin', coach: 'Miguel' };

/** Every grammar id a theme points to must exist in the libraries (focus and checks). */
function assertGrammarIds(bundle: ThemeBundle, file: string) {
  const ids = new Set(libs().grammarPoints.map((g) => g.id));
  for (const b of bundle.theme.blocks) {
    for (const g of b.grammarPointIds) assert.ok(ids.has(g), `${file}: bloco "${b.id}" usa foco_gramatical "${g}", que não está em content/shared/regras-gramaticais.yaml`);
    for (const q of b.questions) {
      for (const c of q.checks) assert.ok(ids.has(c), `${file}: bloco "${b.id}" usa a checagem "${c}", que não está em content/shared/regras-gramaticais.yaml`);
    }
  }
}

test('every built-in roteiro converts, validates and builds a prompt at every level', () => {
  const list = files();
  assert.ok(list.length >= 1);
  const bundles = roteirosToBundles(list);
  const ids = bundles.map((b) => b.theme.id);
  assert.equal(new Set(ids).size, ids.length, 'distinct theme ids');
  assert.equal(new Set(bundles.map((b) => b.company.id)).size, 1, 'one practice company for all');
  const library = libs();
  list.forEach(({ file }, i) => {
    const bundle = bundles[i];
    const { theme } = bundle;
    // Through JSON, as stored, and again through the validators the storage uses.
    const stored = JSON.parse(JSON.stringify(bundle)) as ThemeBundle;
    assert.deepEqual(validateTheme(stored.theme), theme, `${file}: theme`);
    for (const p of stored.packs) validateLevelPack(p, theme);
    validateCompany(stored.company);
    assert.ok((THEME_KINDS as readonly string[]).includes(theme.kind), `${file}: kind`);
    assert.equal(theme.status, 'published', `${file}: published`);
    assert.ok(bundle.packs.length >= 1, `${file}: at least the base support pack`);
    assertGrammarIds(bundle, file);

    for (const level of CEFR_LEVELS) {
      const content = bundleToContent(stored, library, level);
      const prompt = buildSystemPrompt({ ...content, profile: null, levelProfile: DEFAULT_LEVEL_PROFILES[level] }, NAMES, 'male');
      for (const b of theme.blocks) assert.ok(prompt.includes(b.questions[0].text), `${file} ${level}: block "${b.id}" in the prompt`);

      const ctx = composeSessionContext(
        {
          themes: [{ theme: stored.theme, packs: stored.packs }],
          libraries: library,
          company: stored.company,
          level,
          levelProfile: DEFAULT_LEVEL_PROFILES[level],
          card: null,
        },
        NAMES,
        'female',
      );
      assert.deepEqual(Object.keys(ctx.packs), theme.blocks.map((b) => b.id), `${file} ${level}: one pack per block`);
      assert.ok(estimateTokens(ctx.start) <= TOKEN_BUDGET.start, `${file} ${level}: start ${estimateTokens(ctx.start)} > ${TOKEN_BUDGET.start}`);
      for (const [id, pack] of Object.entries(ctx.packs)) {
        assert.ok(estimateTokens(pack) <= TOKEN_BUDGET.blockPack, `${file} ${level}/${id}: pack ${estimateTokens(pack)} > ${TOKEN_BUDGET.blockPack}`);
      }
      // A level with a pack of its own (or below) gets that pack's frames.
      const pack = resolveLevelPack(stored.packs, level);
      if (pack?.frames.length) assert.ok(prompt.includes(pack.frames[0].template), `${file} ${level}: pack ${pack.level} frames in the prompt`);
    }
  });
});

// --- optional YAML keys ---------------------------------------------------------------------------

const base = () => readYaml('roteiros', 'mock-rapido-a1.yaml');
const company = () => roteiroToBundle(base()).company;

/** A small behavioral roteiro with every optional key, built from the screening one. */
function behavioral() {
  const r = base();
  delete r.empresa_ficticia;
  return {
    ...r,
    id: 'fixture-behavioral',
    tipo: 'behavioral',
    nivel: 'A2-B1',
    nivel_pacote: 'A2',
    erros_comuns: [{ errado: 'I receive a feedback.', certo: 'I received feedback.', explicacao: 'Feedback não leva "a".' }],
    blocos: [
      {
        id: 'feedback',
        titulo: '1. Feedback (PAR)',
        proposito: 'Contar uma história real com problema, ação e resultado.',
        pergunta: 'Tell me about a time you received difficult feedback.',
        intencao: 'Ver se o aluno aceita crítica e mostra o que mudou.',
        variacoes: ['Tell me about a time someone criticized your work.'],
        followups: ['What did you change?'],
        estrutura: 'PAR',
        chunks: ['The problem was that [problema].', 'So I [ação].', 'In the end, [resultado].'],
        vocabulario: { problemas: ['my code had bugs'] },
        explicacao: 'Conte no passado e mostre a SUA ação.',
        resposta_modelo: 'The problem was that my pull requests were too big. So I split them. In the end, reviews were faster.',
        pergunta_simples: 'Did someone give you feedback at work?',
        foco_gramatical: 'simple_past',
        checagens: ['historia_no_passado'],
      },
    ],
    pacotes: [
      {
        nivel: 'B1',
        blocos: [{ id: 'feedback', chunks: ['At first, I felt [sentimento], but I realized [aprendizado].'], vocabulario: { sentimentos: ['frustrated'] } }],
        erros_comuns: [{ errado: 'I didn’t agreed.', certo: 'I didn’t agree.' }],
        exemplo_referencia: 'Recruiter: "Tell me about a time..."',
      },
    ],
  };
}

test('optional keys: kind, base pack level, extra packs, PAR and the shared company', () => {
  const { theme, packs, company: c } = roteiroToBundle(behavioral(), { company: company() });
  assert.equal(theme.id, 'fixture-behavioral');
  assert.equal(theme.kind, 'behavioral');
  assert.equal(theme.legacyRules?.levelLabel, 'A2-B1');
  assert.deepEqual(c, company());
  const b = theme.blocks[0];
  assert.equal(b.answerFramework, 'par');
  assert.equal(b.purpose, 'Contar uma história real com problema, ação e resultado.');
  assert.equal(b.questions[0].intentPt, 'Ver se o aluno aceita crítica e mostra o que mudou.');
  assert.deepEqual(packs.map((p) => p.level), ['A2', 'B1']);
  const [a2, b1] = packs;
  assert.equal(a2.frames.length, 3);
  assert.deepEqual(a2.commonMistakes, [{ wrong: 'I receive a feedback.', right: 'I received feedback.', explanationPt: 'Feedback não leva "a".' }]);
  assert.deepEqual(a2.explanationsPt, [{ blockId: 'feedback', text: 'Conte no passado e mostre a SUA ação.' }]);
  assert.equal(a2.modelAnswers.find((m) => m.blockId === 'feedback')?.text.startsWith('The problem was'), true);
  assert.deepEqual(a2.questionOverrides, [{ questionId: 'feedback', simplerText: 'Did someone give you feedback at work?' }]);
  assert.deepEqual(b1.frames.map((f) => f.template), ['At first, I felt [sentimento], but I realized [aprendizado].']);
  assert.deepEqual(b1.vocabulary, [{ term: 'frustrated', category: 'sentimentos', blockId: 'feedback' }]);
  assert.equal(b1.modelAnswers.length, 1);

  // The level picks the pack; a PAR block goes back to the prompt as estrutura PAR.
  const library = libs();
  const bundle = { theme, packs, company: c };
  assert.equal(bundleToContent(bundle, library, 'A1').roteiro.blocos[0].chunks instanceof Array, true);
  assert.deepEqual(bundleToContent(bundle, library, 'A1').roteiro.blocos[0].chunks, [], 'no pack below A2');
  assert.equal((bundleToContent(bundle, library, 'A2').roteiro.blocos[0].chunks as string[]).length, 3);
  assert.deepEqual(bundleToContent(bundle, library, 'C1').roteiro.blocos[0].chunks, ['At first, I felt [sentimento], but I realized [aprendizado].']);
  assert.equal(bundleToContent(bundle, library, 'B1').roteiro.blocos[0].estrutura, 'PAR');
  const ctx = composeSessionContext(
    { themes: [{ theme, packs }], libraries: library, company: c, level: 'A2', levelProfile: DEFAULT_LEVEL_PROFILES.A2, card: null },
    NAMES,
  );
  assert.match(ctx.start, /expects a PAR story/);
});

test('optional keys: bad values fail with the field name', () => {
  const ok = { company: company() };
  assert.throws(() => roteiroToBundle({ ...behavioral(), tipo: 'cultural' }, ok), /\(tipo\): deveria ser um de: screening, behavioral/);
  assert.throws(() => roteiroToBundle({ ...behavioral(), nivel_pacote: 'A1-A2' }, ok), /\(nivel_pacote\): deveria ser um nível/);
  assert.throws(() => roteiroToBundle({ ...behavioral(), pacotes: [{ nivel: 'A2' }] }, ok), /o nível A2 aparece duas vezes/);
  assert.throws(() => roteiroToBundle({ ...behavioral(), pacotes: [{ nivel: 'B1', blocos: [{ id: 'nope', chunks: ['x'] }] }] }, ok), /o bloco "nope" não existe/);
  assert.throws(() => roteiroToBundle({ ...behavioral(), pacotes: [{ nivel: 'B1', blocos: [{ id: 'feedback', pergunta: 'x' }] }] }, ok), /campo desconhecido "pergunta"/);
  const par = behavioral();
  par.blocos[0].chunks = { S: 'x' } as never;
  assert.throws(() => roteiroToBundle(par, ok), /num bloco PAR deveria ser uma lista/);
  const other = behavioral();
  other.blocos[0].estrutura = 'CAR';
  assert.throws(() => roteiroToBundle(other, ok), /deveria ser um de: STAR, PAR, direct-detail-link/);
  const det = behavioral();
  det.blocos[0].estrutura = 'definition-example-tradeoff';
  delete (det.blocos[0] as { chunks?: unknown }).chunks;
  const t = roteiroToBundle(det, ok).theme;
  assert.equal(t.blocks[0].answerFramework, 'definition-example-tradeoff');
  assert.equal(bundleToContent({ ...roteiroToBundle(det, ok) }, libs(), 'A2').roteiro.blocos[0].estrutura, 'definition-example-tradeoff');
  assert.throws(() => roteiroToBundle(behavioral()), /\(empresa_ficticia\): falta/);
});

test('the seed of many files: one company, distinct and non-reserved ids, file name in errors', () => {
  const mock = { file: 'mock-rapido-a1.yaml', data: base() };
  const fixture = { file: 'a-fixture.yaml', data: behavioral() };
  // Seed order is the file order; the company comes from the one file that declares it.
  const bundles = roteirosToBundles([fixture, mock]);
  assert.deepEqual(bundles.map((b) => b.theme.id), ['fixture-behavioral', 'screening-call']);
  assert.deepEqual(bundles[0].company, bundles[1].company);
  assert.throws(() => roteirosToBundles([fixture]), /exatamente um roteiro declara empresa_ficticia.*nenhum/);
  assert.throws(() => roteirosToBundles([mock, { file: 'x.yaml', data: { ...behavioral(), empresa_ficticia: base().empresa_ficticia } }]), /hoje: mock-rapido-a1.yaml, x.yaml/);
  assert.throws(() => roteirosToBundles([mock, { file: 'dup.yaml', data: { ...behavioral(), id: 'screening-call' } }]), /"screening-call" aparece em mock-rapido-a1.yaml e em dup.yaml/);
  assert.throws(() => roteirosToBundles([mock, { file: 'old.yaml', data: { ...behavioral(), id: 'mock-rapido-a1' } }]), /aparece em mock-rapido-a1.yaml e em old.yaml/, 'an alias is the same theme');
  assert.throws(() => roteirosToBundles([mock, { file: 'r.yaml', data: { ...behavioral(), id: 'closing' } }]), /r.yaml usa o id reservado "closing"/);
  assert.throws(() => roteirosToBundles([mock, { file: 'bad.yaml', data: { ...behavioral(), tipo: 'x' } }]), /bad.yaml: Conversão do conteúdo \(tipo\)/);
});

test('real content: the three largest built-in themes together fit the start and block-pack budgets at every level', () => {
  const bundles = roteirosToBundles(files());
  const library = libs();
  const long = (n: number, word = 'lorem') => Array.from({ length: n }, (_, i) => `${word}${i}`).join(' ');
  // The biggest card the profile allows (4 long stories), as in themePlan.test.ts.
  const card = {
    headline: 'Senior Backend Developer · backend',
    yearsExperience: 9,
    stack: ['Java', 'Spring Boot', 'PostgreSQL', 'AWS', 'Kafka', 'Docker', 'Kubernetes', 'TypeScript'],
    stories: [1, 2, 3, 4].map((n) => ({ id: `story-${n}`, title: long(10, 'title'), S: long(90), T: long(90), A: long(90), R: long(90) })),
    logistics: { availability: 'two weeks', location: 'UTC-3' },
  };
  const compose = (picked: ThemeBundle[], level: (typeof CEFR_LEVELS)[number]) =>
    composeSessionContext(
      {
        themes: picked.map((b) => ({ theme: b.theme, packs: b.packs })),
        libraries: library,
        company: picked[0].company,
        level,
        levelProfile: DEFAULT_LEVEL_PROFILES[level],
        card,
        candidateName: 'Ana',
      },
      NAMES,
    );
  const firstDelivery = (ctx: ReturnType<typeof compose>) =>
    estimateTokens(ctx.start) + estimateTokens(ctx.kickoff) + estimateTokens(ctx.packs[ctx.firstBlockId]) + LOOP_RULES_RESERVE;
  // "Largest" = the biggest first delivery when the theme runs alone at the top level.
  const size = (b: ThemeBundle) => firstDelivery(compose([b], 'C2'));
  const largest = [...bundles].sort((a, b) => size(b) - size(a)).slice(0, 3);
  assert.equal(largest.length, 3);
  for (const level of CEFR_LEVELS) {
    const ctx = compose(largest, level);
    const ids = largest.map((b) => b.theme.id).join(' + ');
    const first = firstDelivery(ctx);
    assert.ok(first <= TOKEN_BUDGET.start, `${ids} (${level}): ${first} > ${TOKEN_BUDGET.start}`);
    for (const [id, pack] of Object.entries(ctx.packs)) {
      assert.ok(estimateTokens(pack) <= TOKEN_BUDGET.blockPack, `${ids} (${level}) ${id}: ${estimateTokens(pack)} > ${TOKEN_BUDGET.blockPack}`);
    }
  }
});
