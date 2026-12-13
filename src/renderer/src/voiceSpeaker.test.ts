import { test } from 'node:test';
import assert from 'node:assert/strict';
import { speakerForMode, visibleSpeaker } from './voiceSpeaker.ts';

test('speakerForMode sends coach turns to the coach and the rest to the interviewer', () => {
  assert.equal(speakerForMode('coach'), 'coach');
  assert.equal(speakerForMode('interview'), 'interviewer');
  assert.equal(speakerForMode(undefined), 'interviewer');
  assert.equal(speakerForMode(null), 'interviewer');
});

test('visibleSpeaker is only set while a turn is being spoken', () => {
  assert.equal(visibleSpeaker(true, 'coach'), 'coach');
  assert.equal(visibleSpeaker(true, 'interviewer'), 'interviewer');
  assert.equal(visibleSpeaker(false, 'coach'), null);
  assert.equal(visibleSpeaker(true, null), null);
});
