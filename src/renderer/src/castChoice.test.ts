import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assignRole, capitalize, CAST_STORAGE_KEY, genderWords, loadCast, saveCast, type CastStorage } from './castChoice.ts';
import { castVoices, DEFAULT_CAST } from '../../shared/avatars.ts';

function memory(initial: Record<string, string> = {}): CastStorage & { data: Record<string, string> } {
  const data = { ...initial };
  return {
    data,
    getItem: (k) => (Object.hasOwn(data, k) ? data[k] : null),
    setItem: (k, v) => {
      data[k] = v;
    },
  };
}

test('loadCast falls back to the default when nothing valid is stored', () => {
  assert.deepEqual(loadCast(memory()), DEFAULT_CAST);
  assert.deepEqual(loadCast(null), DEFAULT_CAST);
  for (const bad of ['not json', '42', '[]', 'null', '{"interviewer":"nova","coach":"nova"}', '{"interviewer":"x","coach":"ember"}']) {
    assert.deepEqual(loadCast(memory({ [CAST_STORAGE_KEY]: bad })), DEFAULT_CAST, bad);
  }
  const throwing: CastStorage = {
    getItem: () => {
      throw new Error('blocked');
    },
    setItem: () => {
      throw new Error('blocked');
    },
  };
  assert.deepEqual(loadCast(throwing), DEFAULT_CAST);
  assert.doesNotThrow(() => saveCast({ interviewer: 'nova', coach: 'ember' }, throwing));
  // Always a copy: changing it does not touch the frozen default.
  const c = loadCast(memory());
  c.interviewer = 'nova';
  assert.equal(DEFAULT_CAST.interviewer, 'ember');
});

test('saveCast and loadCast round-trip the choice', () => {
  const s = memory();
  saveCast({ interviewer: 'nova', coach: 'ember' }, s);
  assert.deepEqual(JSON.parse(s.data[CAST_STORAGE_KEY]), { interviewer: 'nova', coach: 'ember' });
  assert.deepEqual(loadCast(s), { interviewer: 'nova', coach: 'ember' });
});

test('assignRole: picking the coach as interviewer swaps the two', () => {
  const next = assignRole(DEFAULT_CAST, 'interviewer', 'nova');
  assert.deepEqual(next, { interviewer: 'nova', coach: 'ember' });
  assert.deepEqual(castVoices(next), { interview: 'am_michael', coach: 'pf_dora' });
  assert.deepEqual(assignRole(next, 'coach', 'nova'), { interviewer: 'ember', coach: 'nova' });
  // Same choice again: unchanged (a copy).
  const same = assignRole(DEFAULT_CAST, 'interviewer', 'ember');
  assert.deepEqual(same, DEFAULT_CAST);
  assert.notEqual(same, DEFAULT_CAST);
});

test('genderWords follows the avatar gender', () => {
  assert.deepEqual(genderWords('ember'), { article: 'a', possessive: 'sua', interviewerTitle: 'Entrevistadora', interviewerNoun: 'entrevistadora' });
  assert.deepEqual(genderWords('nova'), { article: 'o', possessive: 'seu', interviewerTitle: 'Entrevistador', interviewerNoun: 'entrevistador' });
  assert.equal(capitalize('o'), 'O');
});
