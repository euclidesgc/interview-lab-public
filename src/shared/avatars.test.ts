import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AVATAR_IDS,
  castSpeakerNames,
  castVoices,
  DEFAULT_CAST,
  LEGACY_SPEAKER_NAMES,
  parseCast,
  parseSpeakerNames,
  speakerOf,
  voiceFor,
} from './avatars.ts';

test('voiceFor depends only on the role and the avatar gender', () => {
  assert.equal(voiceFor('ember', 'interviewer'), 'af_heart');
  assert.equal(voiceFor('nova', 'interviewer'), 'am_michael');
  assert.equal(voiceFor('ember', 'coach'), 'pf_dora');
  assert.equal(voiceFor('nova', 'coach'), 'pm_alex');
  // Unknown or missing id: the default avatar (Ember).
  assert.equal(voiceFor('zed', 'interviewer'), 'af_heart');
  assert.equal(voiceFor(undefined, 'coach'), 'pf_dora');
  assert.equal(voiceFor('__proto__', 'coach'), 'pf_dora');
});

test('castVoices: the default cast is Ember (af_heart) interviewing and Nova (pm_alex) coaching', () => {
  assert.deepEqual(DEFAULT_CAST, { interviewer: 'ember', coach: 'nova' });
  assert.deepEqual(castVoices(DEFAULT_CAST), { interview: 'af_heart', coach: 'pm_alex' });
  assert.deepEqual(castVoices({ interviewer: 'nova', coach: 'ember' }), { interview: 'am_michael', coach: 'pf_dora' });
});

test('castSpeakerNames: names by avatar and role', () => {
  assert.deepEqual(castSpeakerNames(DEFAULT_CAST), { interviewer: 'Angela Martin', coach: 'Miguel' });
  assert.deepEqual(castSpeakerNames({ interviewer: 'nova', coach: 'ember' }), { interviewer: 'Michael Scott', coach: 'Bia' });
  assert.deepEqual(AVATAR_IDS, ['ember', 'nova']);
});

test('parseCast: missing → default; valid pairs pass; anything else → null', () => {
  assert.deepEqual(parseCast(undefined), { interviewer: 'ember', coach: 'nova' });
  assert.deepEqual(parseCast(null), { interviewer: 'ember', coach: 'nova' });
  assert.notEqual(parseCast(undefined), DEFAULT_CAST, 'returns a copy');
  assert.deepEqual(parseCast({ interviewer: 'nova', coach: 'ember' }), { interviewer: 'nova', coach: 'ember' });
  assert.deepEqual(parseCast({ interviewer: 'ember', coach: 'nova', extra: 1 }), { interviewer: 'ember', coach: 'nova' });
  for (const bad of [
    { interviewer: 'ember', coach: 'ember' },
    { interviewer: 'nova', coach: 'nova' },
    { interviewer: 'ember' },
    { coach: 'nova' },
    { interviewer: 'ember', coach: 'zed' },
    { interviewer: 'Ember', coach: 'nova' },
    { interviewer: '__proto__', coach: 'nova' },
    { interviewer: 1, coach: 2 },
    {},
    'ember',
    ['ember', 'nova'],
    42,
    true,
  ]) {
    assert.equal(parseCast(bad), null, JSON.stringify(bad));
  }
});

test('speakerOf: who spoke and the label, from the cast names', () => {
  const names = castSpeakerNames(DEFAULT_CAST);
  assert.deepEqual(speakerOf({ role: 'interviewer', mode: 'interview' }, names), { speaker: 'interviewer', name: 'Angela', label: 'Angela' });
  assert.deepEqual(speakerOf({ role: 'interviewer', mode: 'coach' }, names), { speaker: 'coach', name: 'Miguel', label: 'Miguel (coach)' });
  assert.deepEqual(speakerOf({ role: 'student', mode: 'coach' }, names), { speaker: 'student', name: 'Você', label: 'Você' });
  const other = castSpeakerNames({ interviewer: 'nova', coach: 'ember' });
  assert.equal(speakerOf({ role: 'interviewer', mode: 'interview' }, other).label, 'Michael');
  assert.equal(speakerOf({ role: 'interviewer', mode: 'coach' }, other).label, 'Bia (coach)');
});

test('old sessions keep their labels: "Sarah" and "Coach"', () => {
  assert.equal(speakerOf({ role: 'interviewer', mode: 'interview' }, LEGACY_SPEAKER_NAMES).label, 'Sarah');
  assert.equal(speakerOf({ role: 'interviewer', mode: 'coach' }, LEGACY_SPEAKER_NAMES).label, 'Coach');
});

test('parseSpeakerNames: reads the stored names, null when missing or malformed', () => {
  assert.deepEqual(parseSpeakerNames({ interviewer: 'Angela Martin', coach: 'Miguel' }), { interviewer: 'Angela Martin', coach: 'Miguel' });
  for (const bad of [undefined, null, 'x', {}, { interviewer: 'A' }, { interviewer: ' ', coach: 'B' }, { interviewer: 'A', coach: 3 }]) {
    assert.equal(parseSpeakerNames(bad), null, JSON.stringify(bad));
  }
});
