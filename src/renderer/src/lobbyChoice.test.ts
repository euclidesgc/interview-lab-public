import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  clampThemeMinutes,
  effectiveThemeMinutes,
  JOB_STORAGE_KEY,
  jobLobbyTheme,
  keepAvailable,
  loadJobTargetId,
  loadThemeMinutes,
  lobbyThemes,
  MAX_SESSION_MINUTES,
  MAX_THEME_MINUTES,
  resolveJobTargetId,
  sameThemeMinutes,
  saveJobTargetId,
  saveThemeMinutes,
  setThemeMinutes,
  THEME_MINUTES_STORAGE_KEY,
  themeMinutesOf,
  themeMinutesRequest,
  loadSessionLevel,
  loadThemeIds,
  orderedThemeIds,
  resolveThemeIds,
  sameThemeIds,
  saveSessionLevel,
  saveThemeIds,
  SESSION_LEVEL_STORAGE_KEY,
  THEMES_STORAGE_KEY,
  toggleTheme,
  totalMinutes,
  type ChoiceStorage,
} from './lobbyChoice.ts';
import { MAX_SESSION_MINUTES as SHARED_MAX_SESSION, MAX_THEME_MINUTES as SHARED_MAX_THEME, type LobbyTheme } from '../../shared/types.ts';
import { JOB_THEME_ID, JOB_THEME_MIN_REQUIREMENTS, JOB_THEME_MINUTES, type LobbyJob } from '../../shared/jobTargets.ts';

function memory(initial: Record<string, string> = {}): ChoiceStorage & { data: Record<string, string> } {
  const data = { ...initial };
  return {
    data,
    getItem: (k) => (Object.hasOwn(data, k) ? data[k] : null),
    setItem: (k, v) => {
      data[k] = v;
    },
    removeItem: (k) => {
      delete data[k];
    },
  };
}

const throwing: ChoiceStorage = {
  getItem: () => {
    throw new Error('blocked');
  },
  setItem: () => {
    throw new Error('blocked');
  },
  removeItem: () => {
    throw new Error('blocked');
  },
};

const theme = (id: string, kind: LobbyTheme['kind'], min = 6): LobbyTheme => ({
  id,
  title: id,
  summary: '',
  kind,
  durationHintMin: min,
  interviewerRole: 'Recruiter',
});
const THEMES = [theme('screening-call', 'screening', 6), theme('star', 'behavioral', 8), theme('sys', 'technical', 10), theme('mine', 'custom', 4)];

test('loadThemeIds reads a valid list and turns garbage into []', () => {
  assert.deepEqual(loadThemeIds(memory()), []);
  assert.deepEqual(loadThemeIds(null), []);
  assert.deepEqual(loadThemeIds(throwing), []);
  assert.deepEqual(loadThemeIds(memory({ [THEMES_STORAGE_KEY]: '["star","screening-call"]' })), ['star', 'screening-call']);
  assert.deepEqual(loadThemeIds(memory({ [THEMES_STORAGE_KEY]: '["a","a","b"]' })), ['a', 'b'], 'repeats collapse');
  for (const bad of ['not json', '42', '{}', 'null', '"a"', '[1]', '["a",null]', '[""]', '["a","b","c","d"]']) {
    assert.deepEqual(loadThemeIds(memory({ [THEMES_STORAGE_KEY]: bad })), [], bad);
  }
});

test('saveThemeIds round-trips and ignores a blocked storage', () => {
  const s = memory();
  saveThemeIds(['star', 'sys'], s);
  assert.equal(s.data[THEMES_STORAGE_KEY], '["star","sys"]');
  assert.deepEqual(loadThemeIds(s), ['star', 'sys']);
  assert.doesNotThrow(() => saveThemeIds(['a'], throwing));
  assert.doesNotThrow(() => saveThemeIds(['a'], null));
});

test('toggleTheme checks, unchecks and stops at the maximum', () => {
  assert.deepEqual(toggleTheme([], 'a'), ['a']);
  assert.deepEqual(toggleTheme(['a', 'b'], 'a'), ['b']);
  assert.deepEqual(toggleTheme(['a'], 'a'), [], 'the last one can be unchecked');
  assert.deepEqual(toggleTheme(['a', 'b', 'c'], 'd'), ['a', 'b', 'c'], 'a 4th is refused');
  assert.deepEqual(toggleTheme(['a', 'b', 'c'], 'b'), ['a', 'c'], 'unchecking works at the maximum');
  assert.deepEqual(toggleTheme(['a'], 'b', 1), ['a']);
  const ids = ['a'];
  assert.notEqual(toggleTheme(ids, 'z', 1), ids, 'always a copy');
});

test('resolveThemeIds drops unknown ids, orders by kind and defaults to screening-call', () => {
  assert.deepEqual(resolveThemeIds(['sys', 'gone', 'screening-call'], THEMES), ['screening-call', 'sys']);
  assert.deepEqual(resolveThemeIds(['mine', 'star'], THEMES), ['star', 'mine']);
  assert.deepEqual(resolveThemeIds([], THEMES), ['screening-call']);
  assert.deepEqual(resolveThemeIds(['gone'], THEMES), ['screening-call']);
  assert.deepEqual(resolveThemeIds([], [THEMES[2], THEMES[1]]), ['sys'], 'no screening-call: the first one');
  assert.deepEqual(resolveThemeIds(['a'], []), []);
  assert.deepEqual(resolveThemeIds(['mine', 'sys', 'star', 'screening-call'], THEMES), ['star', 'sys', 'mine'], 'at most 3 (the first remembered)');
});

test('orderedThemeIds is canonical and stable; totalMinutes sums the chosen themes', () => {
  const two = [theme('b1', 'behavioral'), theme('s', 'screening'), theme('b2', 'behavioral')];
  assert.deepEqual(orderedThemeIds(['b2', 's', 'b1'], two), ['s', 'b2', 'b1']);
  assert.deepEqual(orderedThemeIds(['x'], two), []);
  assert.equal(totalMinutes(['star', 'screening-call'], THEMES), 14);
  assert.equal(totalMinutes([], THEMES), 0);
  assert.equal(totalMinutes(['gone', 'sys'], THEMES), 10);
});

test('session level: valid CEFR only, null clears it, blocked storage is harmless', () => {
  const s = memory();
  assert.equal(loadSessionLevel(s), null);
  saveSessionLevel('B2', s);
  assert.equal(s.data[SESSION_LEVEL_STORAGE_KEY], 'B2');
  assert.equal(loadSessionLevel(s), 'B2');
  saveSessionLevel(null, s);
  assert.equal(loadSessionLevel(s), null);
  assert.equal(loadSessionLevel(memory({ [SESSION_LEVEL_STORAGE_KEY]: 'Z9' })), null);
  assert.equal(loadSessionLevel(throwing), null);
  assert.equal(loadSessionLevel(null), null);
  assert.doesNotThrow(() => saveSessionLevel('A2', throwing));
});

test('sameThemeIds ignores order only', () => {
  assert.ok(sameThemeIds(['a', 'b'], ['b', 'a']));
  assert.ok(sameThemeIds([], []));
  assert.ok(!sameThemeIds(['a'], ['a', 'b']));
  assert.ok(!sameThemeIds(['a', 'c'], ['a', 'b']));
});

const job = (id: string, requirements: number): LobbyJob => ({
  id,
  title: 'Backend Developer',
  company: 'Acme Synthetic',
  companyMode: 'real',
  requirements,
  must: requirements,
  matched: 0,
});

test('the minute limits match the shared ones', () => {
  assert.equal(MAX_THEME_MINUTES, SHARED_MAX_THEME);
  assert.equal(MAX_SESSION_MINUTES, SHARED_MAX_SESSION);
});

test('job id: remembered, forgotten with null, validated against the Lobby list', () => {
  const s = memory();
  assert.equal(loadJobTargetId(s), null);
  saveJobTargetId('job-1', s);
  assert.equal(s.data[JOB_STORAGE_KEY], 'job-1');
  assert.equal(loadJobTargetId(s), 'job-1');
  assert.equal(resolveJobTargetId('job-1', [job('job-1', 3)]), 'job-1');
  assert.equal(resolveJobTargetId('job-1', [job('job-2', 3)]), null, 'archived or deleted: gone');
  assert.equal(resolveJobTargetId('job-1', undefined), null, 'an older server without jobs');
  assert.equal(resolveJobTargetId(null, [job('job-1', 3)]), null);
  saveJobTargetId(null, s);
  assert.equal(loadJobTargetId(s), null);
  assert.equal(loadJobTargetId(throwing), null);
  assert.doesNotThrow(() => saveJobTargetId('x', throwing));
});

test('virtual theme: only with enough requirements, technical, in canonical order before custom', () => {
  assert.equal(jobLobbyTheme(null), null);
  assert.equal(jobLobbyTheme(job('j', JOB_THEME_MIN_REQUIREMENTS - 1)), null);
  const v = jobLobbyTheme(job('j', JOB_THEME_MIN_REQUIREMENTS));
  assert.ok(v);
  assert.equal(v.id, JOB_THEME_ID);
  assert.equal(v.kind, 'technical');
  assert.equal(v.durationHintMin, JOB_THEME_MINUTES);
  assert.deepEqual(lobbyThemes(THEMES, job('j', 3)).map((t) => t.id), ['screening-call', 'star', 'sys', JOB_THEME_ID, 'mine']);
  assert.deepEqual(lobbyThemes(THEMES, job('j', 1)).map((t) => t.id), THEMES.map((t) => t.id));
  assert.deepEqual(lobbyThemes(THEMES, null).map((t) => t.id), THEMES.map((t) => t.id));
  // Changing to a job without enough requirements drops `job` from the selection.
  const chosen = ['screening-call', JOB_THEME_ID];
  assert.deepEqual(keepAvailable(chosen, lobbyThemes(THEMES, job('j', 3))), chosen);
  assert.deepEqual(keepAvailable(chosen, lobbyThemes(THEMES, job('j', 1))), ['screening-call']);
  // It counts in the max of 3 and resolves like any theme.
  const avail = lobbyThemes(THEMES, job('j', 3));
  assert.deepEqual(toggleTheme(['screening-call', 'star', JOB_THEME_ID], 'sys'), ['screening-call', 'star', JOB_THEME_ID]);
  assert.deepEqual(resolveThemeIds([JOB_THEME_ID, 'screening-call'], avail), ['screening-call', JOB_THEME_ID]);
  assert.deepEqual(resolveThemeIds([JOB_THEME_ID], THEMES), ['screening-call'], 'no job: the virtual theme is not offered');
});

test('minutes: clamp to 1..12, default to the hint, remembered only when changed', () => {
  assert.equal(clampThemeMinutes(0), 1);
  assert.equal(clampThemeMinutes(-3), 1);
  assert.equal(clampThemeMinutes(99), MAX_THEME_MINUTES);
  assert.equal(clampThemeMinutes(7.6), 8);
  assert.equal(clampThemeMinutes('9'), 9);
  assert.equal(clampThemeMinutes(''), null);
  assert.equal(clampThemeMinutes('abc'), null);
  assert.equal(clampThemeMinutes(Number.NaN), null);
  const t = THEMES[1]; // star, 8 min
  assert.equal(themeMinutesOf(t, {}), 8);
  assert.equal(themeMinutesOf(t, { star: 4 }), 4);
  assert.equal(themeMinutesOf(t, { star: 40 }), MAX_THEME_MINUTES);
  let m = setThemeMinutes({}, t, 5);
  assert.deepEqual(m, { star: 5 });
  m = setThemeMinutes(m, t, 8);
  assert.deepEqual(m, {}, 'back to the hint: entry removed');
  assert.deepEqual(setThemeMinutes({ star: 5 }, t, 'x'), {}, 'invalid: entry removed');
  const s = memory();
  saveThemeMinutes({ star: 5, sys: 12 }, s);
  assert.equal(s.data[THEME_MINUTES_STORAGE_KEY], '{"star":5,"sys":12}');
  assert.deepEqual(loadThemeMinutes(s), { star: 5, sys: 12 });
  assert.deepEqual(loadThemeMinutes(memory({ [THEME_MINUTES_STORAGE_KEY]: '{"a":3,"b":"x","c":50}' })), { a: 3, c: MAX_THEME_MINUTES });
  for (const bad of ['nope', '[]', '42', 'null']) assert.deepEqual(loadThemeMinutes(memory({ [THEME_MINUTES_STORAGE_KEY]: bad })), {}, bad);
  assert.deepEqual(loadThemeMinutes(throwing), {});
  assert.doesNotThrow(() => saveThemeMinutes({}, throwing));
});

test('minutes: total and the start request use the chosen themes only', () => {
  const avail = lobbyThemes(THEMES, job('j', 3));
  const minutes = { star: 5, sys: 3, gone: 9 };
  assert.equal(totalMinutes(['star', 'screening-call'], avail, minutes), 11);
  assert.equal(totalMinutes(['star', JOB_THEME_ID], avail, {}), 8 + JOB_THEME_MINUTES);
  assert.deepEqual(themeMinutesRequest(['star', JOB_THEME_ID, 'gone'], avail, minutes), { star: 5 }, 'only the changed, chosen themes');
  assert.deepEqual(themeMinutesRequest(['star'], avail, { star: 8 }), {}, 'equal to the hint: not sent');
  assert.deepEqual(themeMinutesRequest([], avail, minutes), {});
  assert.deepEqual(effectiveThemeMinutes(['star', JOB_THEME_ID, 'gone'], avail, minutes), { star: 5, [JOB_THEME_ID]: JOB_THEME_MINUTES });
  // A theme whose hint is above 12 and was not touched is never sent (the request would be refused).
  const long = [theme('long', 'technical', 15)];
  assert.deepEqual(themeMinutesRequest(['long'], long, {}), {});
  assert.deepEqual(effectiveThemeMinutes(['long'], long, {}), { long: 15 });
  assert.ok(totalMinutes(['screening-call', 'star', 'sys'], avail, { 'screening-call': 12, star: 12 }) > MAX_SESSION_MINUTES);
  assert.ok(sameThemeMinutes({ a: 1, b: 2 }, { b: 2, a: 1 }));
  assert.ok(!sameThemeMinutes({ a: 1 }, { a: 2 }));
  assert.ok(!sameThemeMinutes({ a: 1 }, { a: 1, b: 2 }));
});
