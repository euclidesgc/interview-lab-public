// Multi-theme calls (S7): the canonical order, the closing once at the end, the composite block ids,
// the first delivery under budget with 3 themes, and the per-theme notices (THEME_CHANGED, THEME_TIME_UP).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { CEFR_LEVELS, orderThemesByKind, type Theme, type ThemeKind, type ThemeLevelPack } from '../../shared/themes.ts';
import { DEFAULT_LEVEL_PROFILES } from '../../shared/levelProfiles.ts';
import type { CandidateCard } from '../../shared/types';
import { roteiroToBundle, sharedToLibraries } from './themeConvert.ts';
import { composeSessionContext, estimateTokens, LOOP_RULES_RESERVE, sessionBlockOrder, TOKEN_BUDGET, type ContextInput, type ContextTheme } from './context.ts';
import { sessionThemes, ThemeTracker, turnBudgets } from './themePlan.ts';

const contentDir = path.resolve('content');
const readYaml = (...p: string[]) => parse(readFileSync(path.join(contentDir, ...p), 'utf8'));
const NAMES = { interviewer: 'Angela Martin', coach: 'Miguel' };
const seed = roteiroToBundle(readYaml('roteiros', 'mock-rapido-a1.yaml'));
const libraries = sharedToLibraries(readYaml('shared', 'kit-sobrevivencia.yaml'), readYaml('shared', 'regras-gramaticais.yaml'));

/** A copy of the seed theme with another id and kind (packs follow the new id). */
function clone(id: string, kind: ThemeKind, minutes = 6): ContextTheme {
  const theme: Theme = { ...structuredClone(seed.theme), id, kind, title: `Theme ${id}`, durationHintMin: minutes };
  const packs: ThemeLevelPack[] = seed.packs.map((p) => ({ ...structuredClone(p), themeId: id }));
  return { theme, packs };
}

const long = (n: number, word = 'lorem') => Array.from({ length: n }, (_, i) => `${word}${i}`).join(' ');
const bigCard = (): CandidateCard => ({
  headline: 'Senior Backend Developer · backend',
  yearsExperience: 9,
  stack: ['Java', 'Spring Boot', 'PostgreSQL', 'AWS', 'Kafka', 'Docker', 'Kubernetes', 'TypeScript'],
  stories: [1, 2, 3, 4].map((n) => ({ id: `story-${n}`, title: long(10, 'title'), S: long(90), T: long(90), A: long(90), R: long(90) })),
  logistics: { availability: 'two weeks', location: 'UTC-3' },
});

function input(themes: ContextTheme[], level: (typeof CEFR_LEVELS)[number] = 'A1', card: CandidateCard | null = null): ContextInput {
  return { themes, libraries, company: seed.company, level, levelProfile: DEFAULT_LEVEL_PROFILES[level], card, candidateName: card ? 'Ana' : undefined };
}

const screening = (): ContextTheme => ({ theme: seed.theme, packs: seed.packs });

test('orderThemesByKind: screening → behavioral → technical → custom → closing, stable inside a kind', () => {
  const list = [
    { id: 'c', kind: 'closing' },
    { id: 't', kind: 'technical' },
    { id: 'b1', kind: 'behavioral' },
    { id: 'x', kind: 'custom' },
    { id: 's', kind: 'screening' },
    { id: 'b2', kind: 'behavioral' },
  ] as const;
  assert.deepEqual(orderThemesByKind(list).map((t) => t.id), ['s', 'b1', 'b2', 't', 'x', 'c']);
});

test('one theme: nothing moves, ids stay bare, one part with the whole turn budget', () => {
  const ctx = composeSessionContext(input([screening()]), NAMES);
  assert.deepEqual(ctx.segments.map((s) => s.key), ['screening-call']);
  assert.deepEqual(ctx.segments[0].blocks.map((b) => b.id), ['perfil', 'motivacao', 'projeto', 'logistica']);
  assert.doesNotMatch(ctx.start, /THEME_CHANGED|Closing \(once/);
  assert.deepEqual(turnBudgets(ctx.segments, 40), [40]);
});

test('two themes: composite ids, the closing block once at the end, the plan and the opening rules', () => {
  const themes = [screening(), clone('tell-me-about-a-time', 'behavioral')];
  const ctx = composeSessionContext(input(themes), NAMES);
  const keys = ctx.segments.map((s) => s.key);
  assert.deepEqual(keys, ['screening-call', 'tell-me-about-a-time', 'closing']);
  assert.deepEqual(
    ctx.segments.map((s) => s.blocks.map((b) => b.id)),
    [
      ['screening-call/perfil', 'screening-call/motivacao', 'screening-call/projeto'],
      ['tell-me-about-a-time/perfil', 'tell-me-about-a-time/motivacao', 'tell-me-about-a-time/projeto'],
      ['screening-call/logistica', 'tell-me-about-a-time/logistica'],
    ],
  );
  assert.equal(ctx.firstBlockId, 'screening-call/perfil');
  assert.deepEqual(Object.keys(ctx.packs), ctx.segments.flatMap((s) => s.blocks.map((b) => b.id)));
  assert.deepEqual(sessionBlockOrder(themes).map((o) => o.key), Object.keys(ctx.packs));
  // The reply format lists every composite id; the closing line names the last block.
  assert.match(ctx.start, /one of: "screening-call\/perfil", [^\n]*"tell-me-about-a-time\/logistica"\./);
  assert.match(ctx.start, /After the last block \("tell-me-about-a-time\/logistica"\)/);
  assert.match(ctx.start, /Theme "screening-call": [^\n]*\(about 6 min\)\n- block "screening-call\/perfil"/);
  assert.match(ctx.start, /Closing \(once, at the end of the whole call; after it, say goodbye\):\n- block "screening-call\/logistica"/);
  assert.match(ctx.start, /in this order: "screening-call" → "tell-me-about-a-time" → the closing\. Greet the candidate only once/);
  // "Wait for the candidate's question" only on the last waiting block.
  assert.equal(ctx.start.match(/wait for the candidate's question/g)?.length, 1);
  assert.ok(ctx.start.indexOf("wait for the candidate's question") > ctx.start.indexOf('block "tell-me-about-a-time/logistica"'));
  // Each pack carries its theme's support under the composite id.
  assert.match(ctx.packs['tell-me-about-a-time/projeto'], /^<context block="tell-me-about-a-time\/projeto">/);
  // Snapshot: same shape as S5, one entry per part of the call (the closing lists its blocks per theme).
  assert.deepEqual(ctx.snapshot.plan.map((p) => p.themeId), ['screening-call', 'tell-me-about-a-time', 'screening-call', 'tell-me-about-a-time']);
  assert.deepEqual(ctx.snapshot.themes.map((t) => t.id), ['screening-call', 'tell-me-about-a-time']);
});

test('a closing theme gives its blocks and minutes to the closing part', () => {
  const ctx = composeSessionContext(input([screening(), clone('wrap-up', 'closing', 3)]), NAMES);
  assert.deepEqual(ctx.segments.map((s) => [s.key, s.minutes]), [['screening-call', 6], ['closing', 3]]);
  assert.deepEqual(ctx.segments[1].blocks.map((b) => b.id).slice(0, 2), ['screening-call/logistica', 'wrap-up/perfil']);
});

test('three themes with the biggest card: the first delivery stays under the start budget at every level', () => {
  for (const level of CEFR_LEVELS) {
    const ctx = composeSessionContext(
      input([screening(), clone('tell-me-about-a-time', 'behavioral'), clone('tech-talk', 'technical')], level, bigCard()),
      NAMES,
    );
    const first = estimateTokens(ctx.start) + estimateTokens(ctx.kickoff) + estimateTokens(ctx.packs[ctx.firstBlockId]) + LOOP_RULES_RESERVE;
    assert.ok(first <= TOKEN_BUDGET.start, `${level}: ${first} > ${TOKEN_BUDGET.start}`);
    for (const [id, pack] of Object.entries(ctx.packs)) assert.ok(estimateTokens(pack) <= TOKEN_BUDGET.blockPack, `${level}/${id}`);
  }
});

test('turn budgets follow the minutes; sessionThemes gives the interface the parts', () => {
  const ctx = composeSessionContext(input([screening(), clone('tell-me-about-a-time', 'behavioral', 12)]), NAMES);
  const budgets = turnBudgets(ctx.segments, 40);
  assert.deepEqual(budgets, [12, 24, 4]);
  assert.ok(budgets.reduce((a, b) => a + b, 0) <= 40);
  assert.deepEqual(
    sessionThemes(ctx.segments, 40).map((t) => [t.key, t.themeId, t.turnBudget]),
    [
      ['screening-call', 'screening-call', 12],
      ['tell-me-about-a-time', 'tell-me-about-a-time', 24],
      ['closing', null, 4],
    ],
  );
});

test('ThemeTracker: THEME_CHANGED once per move, THEME_TIME_UP once per part (turns or minutes), quiet near the end', () => {
  const ctx = composeSessionContext(input([screening(), clone('tell-me-about-a-time', 'behavioral', 6)]), NAMES);
  let clock = 0;
  const t = new ThemeTracker(ctx.segments, 40, () => clock);
  const budgets = turnBudgets(ctx.segments, 40);
  assert.deepEqual(budgets, [17, 17, 5]); // 6 + 6 + 2 (closing) minutes
  const kinds = () => t.beforeStudentMessage().map((n) => n.kind);

  t.agentBlock('screening-call/perfil');
  assert.deepEqual(kinds(), [], 'the first part needs no notice');
  for (let i = 2; i < budgets[0]; i++) assert.deepEqual(kinds(), []);
  const up = t.beforeStudentMessage();
  assert.equal(up.length, 1);
  assert.equal(up[0].kind, 'time_up');
  assert.equal(
    up[0].text,
    '<app>THEME_TIME_UP: the time for theme "screening-call" is over. Finish this point in one short sentence and move to theme "tell-me-about-a-time": ask the main question of block "tell-me-about-a-time/perfil".</app>',
  );
  assert.deepEqual(kinds(), [], 'time up goes once');

  // The agent moves on: the next message carries THEME_CHANGED, once.
  t.agentBlock('tell-me-about-a-time/perfil');
  const changed = t.beforeStudentMessage();
  assert.deepEqual(changed.map((n) => n.kind), ['changed']);
  assert.match(changed[0].text, /^<app>THEME_CHANGED: you are now in theme "tell-me-about-a-time" \(Theme tell-me-about-a-time\), part 2 of 3, about 6 min \/ 17 candidate turns\./);
  t.agentBlock('tell-me-about-a-time/motivacao'); // same part
  assert.deepEqual(kinds(), []);

  // Minutes: 6 min pass in this part → time up, naming the closing.
  clock += 6 * 60_000;
  const byClock = t.beforeStudentMessage();
  assert.deepEqual(byClock.map((n) => n.kind), ['time_up']);
  assert.match(byClock[0].text, /move to the closing: ask the main question of block "screening-call\/logistica"/);

  // The closing is the last part: no time up there; the global warnings silence the notices.
  t.agentBlock('screening-call/logistica');
  assert.deepEqual(t.beforeStudentMessage(true), []);
  for (let i = 0; i < 10; i++) assert.deepEqual(kinds(), []);
  // An unknown block keeps the part.
  t.agentBlock(null);
  assert.equal(t.partOf('screening-call/logistica'), 2);
});

test('ThemeTracker: the clock of the first theme starts at the opening reply, not when the call is created', () => {
  const ctx = composeSessionContext(input([screening(), clone('tell-me-about-a-time', 'behavioral', 6)]), NAMES);
  let clock = 0;
  const t = new ThemeTracker(ctx.segments, 40, () => clock);
  clock += 10 * 60_000; // the agent took 10 minutes to join
  t.agentBlock('screening-call/perfil');
  assert.deepEqual(t.beforeStudentMessage(), [], 'joining late does not spend the theme');
  clock += 6 * 60_000;
  assert.deepEqual(t.beforeStudentMessage().map((n) => n.kind), ['time_up']);
});

test('ThemeTracker with one theme never says anything', () => {
  const ctx = composeSessionContext(input([screening()]), NAMES);
  const t = new ThemeTracker(ctx.segments, 3, () => 1e12);
  for (let i = 0; i < 5; i++) assert.deepEqual(t.beforeStudentMessage(), []);
});
