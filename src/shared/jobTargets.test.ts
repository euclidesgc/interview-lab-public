import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  JOB_THEME_ID,
  MAX_JOB_REQUIREMENTS,
  RESERVED_THEME_IDS,
  extractRequirements,
  jobVirtualTheme,
  lobbyJobOf,
  nextRequirementId,
  pickJobRequirements,
  validateJobDraft,
  validateJobTarget,
  validateMatchNotes,
  validateRequirements,
  type JobMatchNote,
  type JobRequirement,
} from './jobTargets.ts';
import { isReservedThemeId, validateTheme } from './themes.ts';

// Synthetic postings and notes only (no real company, no real person).

const req = (id: string, text: string, kind: 'must' | 'nice' = 'must'): JobRequirement => ({ id, text, kind });
const input = (over: Record<string, unknown> = {}) => ({
  title: 'Backend Developer',
  company: 'Example Corp',
  companyMode: 'fictional',
  markdown: '# Backend Developer\n\n## Requirements\n- Node.js\n- PostgreSQL',
  requirements: [req('req-1', 'Node.js'), req('req-2', 'PostgreSQL')],
  matchNotes: [{ requirementId: 'req-1', evidence: 'Three years of Node.js APIs.', storyIds: ['story-1'] }],
  ...over,
});

test('validateJobTarget: cleans and keeps the fields, drops unknown keys, defaults companyMode and archived', () => {
  const v = validateJobTarget({ ...input({ companyMode: undefined }), title: '  Backend \n Developer ', extra: 1, id: 'x' });
  assert.equal(v.title, 'Backend Developer');
  assert.equal(v.companyMode, 'real');
  assert.equal(v.archived, false);
  assert.equal('extra' in v, false);
  assert.equal('id' in v, false);
  assert.deepEqual(v.matchNotes, [{ requirementId: 'req-1', evidence: 'Three years of Node.js APIs.', storyIds: ['story-1'] }]);
});

test('validateJobTarget: limits and required fields', () => {
  const bad: [Record<string, unknown>, RegExp][] = [
    [input({ markdown: '   ' }), /cole o texto da vaga/],
    [input({ markdown: 7 }), /"markdown" deve ser texto/],
    [input({ markdown: 'é'.repeat(15 * 1024 + 1) }), /passa de 30 KB/],
    [input({ title: '' }), /"title" não pode ficar vazio/],
    [input({ title: 'x'.repeat(121) }), /"title" passa de 120/],
    [input({ company: 'x'.repeat(121) }), /"company" passa de 120/],
    [input({ companyMode: 'secret' }), /"companyMode"/],
    [input({ archived: 'yes' }), /"archived"/],
    [input({ requirements: 'Node' }), /"requirements" deve ser uma lista/],
    [input({ requirements: Array.from({ length: MAX_JOB_REQUIREMENTS + 1 }, (_, i) => req(`req-${i + 1}`, 'x')) }), /passa de 20 itens/],
  ];
  for (const [data, re] of bad) assert.throws(() => validateJobTarget(data), re, JSON.stringify(data).slice(0, 80));
  // Exactly 30 KB passes (bytes, not characters).
  assert.equal(validateJobTarget(input({ markdown: 'é'.repeat(15 * 1024) })).markdown.length, 15 * 1024);
});

test('validateRequirements: ids, duplicates, kind and text length', () => {
  assert.throws(() => validateRequirements([req('Req 1', 'x')]), /só letras minúsculas/);
  assert.throws(() => validateRequirements([req('req-1', 'x'), req('req-1', 'y')]), /repete o id "req-1"/);
  assert.throws(() => validateRequirements([{ id: 'req-1', text: 'x', kind: 'maybe' }]), /"must" ou "nice"/);
  assert.throws(() => validateRequirements([req('req-1', 'x'.repeat(201))]), /passa de 200/);
  assert.throws(() => validateRequirements([req('req-1', '  ')]), /não pode ficar vazio/);
  assert.deepEqual(validateRequirements([{ ...req('req-1', ' a\n b '), extra: 1 }]), [req('req-1', 'a b')]);
});

test('validateMatchNotes: unknown requirement, repeated note, no evidence nor gap, story ids', () => {
  const reqs = [req('req-1', 'Node.js'), req('req-2', 'Go')];
  assert.throws(() => validateMatchNotes([{ requirementId: 'req-9', evidence: 'x', storyIds: [] }], reqs), /não é de nenhum requisito \("req-9"\)/);
  assert.throws(
    () => validateMatchNotes([{ requirementId: 'req-1', evidence: 'x', storyIds: [] }, { requirementId: 'req-1', gap: 'y', storyIds: [] }], reqs),
    /mais de uma nota/,
  );
  assert.throws(() => validateMatchNotes([{ requirementId: 'req-1', evidence: '', gap: ' ', storyIds: [] }], reqs), /precisa de evidência ou de lacuna/);
  assert.throws(() => validateMatchNotes([{ requirementId: 'req-1', evidence: 'x', storyIds: ['Story One'] }], reqs), /não é um id de história/);
  assert.throws(() => validateMatchNotes([{ requirementId: 'req-1', evidence: 'x', storyIds: ['s-1', 's-2', 's-3', 's-4', 's-5'] }], reqs), /passa de 4 itens/);
  assert.throws(() => validateMatchNotes([{ requirementId: 'req-1', evidence: 'x'.repeat(401), storyIds: [] }], reqs), /passa de 400/);
  const ok = validateMatchNotes([{ requirementId: 'req-2', gap: 'Never used Go.', storyIds: ['story-1', 'story-1'] }, { requirementId: 'req-1', evidence: 'APIs', gap: null }], reqs);
  assert.deepEqual(ok, [
    { requirementId: 'req-2', evidence: '', gap: 'Never used Go.', storyIds: ['story-1'] },
    { requirementId: 'req-1', evidence: 'APIs', storyIds: [] },
  ]);
});

test('extractRequirements: requirement and nice-to-have headings; benefits and responsibilities stay out', () => {
  const md = [
    '# Senior Backend Developer at Example Corp',
    'We build invented software for invented clients.',
    '## Responsibilities',
    '- Design APIs',
    '## Requirements',
    '- 5+ years with **Node.js**',
    '* Solid `PostgreSQL` knowledge',
    '1. Good written English',
    '## Nice to have',
    '- Experience with Kafka',
    '## Benefits',
    '- Health plan',
    '- Remote work',
  ].join('\n');
  assert.deepEqual(extractRequirements(md), [
    req('req-1', '5+ years with Node.js'),
    req('req-2', 'Solid PostgreSQL knowledge'),
    req('req-3', 'Good written English'),
    req('req-4', 'Experience with Kafka', 'nice'),
  ]);
});

test('extractRequirements: bold and colon headings', () => {
  const md = ['**What we are looking for:**', '- TypeScript', '- Testing culture', '', '**Bonus points**', '- GraphQL', 'Perks:', '- Gym'].join('\n');
  assert.deepEqual(extractRequirements(md), [req('req-1', 'TypeScript'), req('req-2', 'Testing culture'), req('req-3', 'GraphQL', 'nice')]);
});

test('extractRequirements: no headings → every bullet as must; duplicates once; cap of 20; long text cut', () => {
  assert.deepEqual(extractRequirements('Intro line.\n- React\n- react\n- CSS\n- ok'), [req('req-1', 'React'), req('req-2', 'CSS')]);
  const many = Array.from({ length: 30 }, (_, i) => `- Skill number ${i + 1}`).join('\n');
  const out = extractRequirements(`## Requirements\n${many}`);
  assert.equal(out.length, MAX_JOB_REQUIREMENTS);
  assert.equal(out.at(-1)!.id, 'req-20');
  const long = extractRequirements(`- ${'a'.repeat(300)}`)[0];
  assert.equal(long.text.length, 200);
  assert.ok(long.text.endsWith('…'));
  assert.deepEqual(extractRequirements('Just a paragraph, no list.'), []);
  // The extracted requirements always pass the validation.
  assert.doesNotThrow(() => validateRequirements(out));
});

test('nextRequirementId skips ids in use', () => {
  assert.equal(nextRequirementId([]), 'req-1');
  assert.equal(nextRequirementId([req('req-1', 'a'), req('req-3', 'b')]), 'req-4');
  assert.equal(nextRequirementId([req('req-2', 'a')]), 'req-3');
});

test('pickJobRequirements: evidence first, one gap, between 2 and 3, posting order; fewer than 2 → []', () => {
  const reqs = [req('req-1', 'a'), req('req-2', 'b'), req('req-3', 'c'), req('req-4', 'd'), req('req-5', 'e', 'nice')];
  const ev = (id: string): JobMatchNote => ({ requirementId: id, evidence: 'shown', storyIds: [] });
  const gap = (id: string): JobMatchNote => ({ requirementId: id, evidence: '', gap: 'missing', storyIds: [] });
  const ids = (notes: JobMatchNote[], r = reqs, max?: number) => pickJobRequirements({ requirements: r, matchNotes: notes }, max).map((x) => x.id);
  // Two with evidence (max - 1) and the first gap.
  assert.deepEqual(ids([ev('req-2'), ev('req-3'), ev('req-4'), gap('req-1')]), ['req-1', 'req-2', 'req-3']);
  // A note with only a gap is not evidence.
  assert.deepEqual(ids([gap('req-1'), ev('req-4')]), ['req-1', 'req-2', 'req-4']);
  // No gaps: fill with the remaining must ones.
  const allEv = reqs.slice(0, 3).map((r) => ev(r.id));
  assert.deepEqual(ids(allEv, reqs.slice(0, 3)), ['req-1', 'req-2', 'req-3']);
  // Only nice ones: still 2.
  assert.deepEqual(ids([], [req('req-1', 'a', 'nice'), req('req-2', 'b', 'nice')]), ['req-1', 'req-2']);
  assert.deepEqual(ids([], [req('req-1', 'a')]), []);
  assert.deepEqual(ids([], []), []);
  assert.equal(ids([]).length, 3);
  assert.equal(ids([], reqs, 2).length, 2);
});

test('jobVirtualTheme: one block per picked requirement, valid theme, and no posting text anywhere', () => {
  const secret = ['Kubernetes at planet scale', 'Fluent Klingon', 'Led the invented Orion migration', 'Never touched Klingon'];
  const job = {
    requirements: [req('req-1', secret[0]), req('req-2', secret[1]), req('req-3', 'Teamwork', 'nice')],
    matchNotes: [
      { requirementId: 'req-1', evidence: secret[2], storyIds: ['story-1'] },
      { requirementId: 'req-2', evidence: '', gap: secret[3], storyIds: [] },
    ],
  };
  const picked = pickJobRequirements(job);
  assert.deepEqual(picked.map((r) => r.id), ['req-1', 'req-2', 'req-3']);
  const theme = jobVirtualTheme(job, picked, 8);
  assert.equal(theme.id, JOB_THEME_ID);
  assert.equal(theme.kind, 'technical');
  assert.equal(theme.durationHintMin, 8);
  assert.deepEqual(theme.blocks.map((b) => b.id), ['req-1', 'req-2', 'req-3']);
  assert.equal(theme.blocks[0].answerFramework, 'star', 'a requirement with linked stories expects a STAR story');
  assert.equal(theme.blocks[1].answerFramework, undefined);
  assert.match(theme.blocks[0].questions[0].text, /evidence in the CV/);
  assert.match(theme.blocks[1].questions[0].text, /no evidence/);
  const all = JSON.stringify(theme);
  for (const s of [...secret, 'Teamwork', 'Klingon']) assert.equal(all.includes(s), false, s);
  // It goes through the theme validation (the context builds a plan from it).
  assert.deepEqual(validateTheme(theme).blocks.map((b) => b.id), ['req-1', 'req-2', 'req-3']);
});

test('reserved theme ids: job and closing', () => {
  assert.deepEqual([...RESERVED_THEME_IDS].sort(), ['closing', 'job']);
  assert.equal(isReservedThemeId('job'), true);
  assert.equal(isReservedThemeId('closing'), true);
  assert.equal(isReservedThemeId('job-interview'), false);
});

test('validateJobDraft: strict keys, at least 1 requirement, story ids from the card only', () => {
  const draft = () => ({
    requirements: [req('req-1', 'Node.js'), req('req-2', 'Go', 'nice')],
    matchNotes: [{ requirementId: 'req-1', evidence: 'APIs in Node.js.', storyIds: ['story-2'] }],
  });
  assert.deepEqual(validateJobDraft(draft(), ['story-1', 'story-2']), draft());
  assert.deepEqual(validateJobDraft({ ...draft(), uncertainNotes: null }, ['story-2']).requirements.length, 2, 'a null key counts as absent');
  const bad: [unknown, RegExp][] = [
    [{ ...draft(), title: 'x' }, /campo "title" não existe no modelo/],
    [{ ...draft(), requirements: [{ ...req('req-1', 'a'), weight: 2 }] }, /campo "requirements\[0\]\.weight" não existe/],
    [{ ...draft(), matchNotes: [{ requirementId: 'req-1', evidence: 'x', storyIds: [], score: 1 }] }, /campo "matchNotes\[0\]\.score" não existe/],
    [{ ...draft(), requirements: [] }, /pelo menos 1 requisito/],
    [{ ...draft(), matchNotes: [{ requirementId: 'req-1', evidence: 'x', storyIds: ['story-9'] }] }, /a história "story-9" \(requisito "req-1"\) não está no seu cartão/],
    [{ ...draft(), matchNotes: [{ requirementId: 'req-7', evidence: 'x', storyIds: [] }] }, /não é de nenhum requisito/],
    [[draft()], /deve ser um objeto/],
  ];
  for (const [d, re] of bad) assert.throws(() => validateJobDraft(d, ['story-1', 'story-2']), re);
  assert.throws(() => validateJobDraft(draft(), []), /não está no seu cartão/, 'no card → no story links');
});

test('lobbyJobOf: counts only, no Markdown', () => {
  const j = { id: 'x', userId: 'u', createdAt: '', updatedAt: '', ...validateJobTarget(input()) };
  const l = lobbyJobOf(j);
  assert.deepEqual(l, { id: 'x', title: 'Backend Developer', company: 'Example Corp', companyMode: 'fictional', requirements: 2, must: 2, matched: 1 });
});

test('extractRequirements: a two-letter skill such as "Go" is kept', () => {
  const md = '## Requirements\n- Node.js\n\n## Nice to have\n- Go\n- X\n';
  assert.deepEqual(extractRequirements(md), [
    { id: 'req-1', text: 'Node.js', kind: 'must' },
    { id: 'req-2', text: 'Go', kind: 'nice' },
  ]);
});
