import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sessionTtsSpeed } from './ttsSpeed.ts';

test('interviewer uses the session speed', () => {
  assert.equal(sessionTtsSpeed({ ttsSpeed: 0.85 }, 'interview'), 0.85);
  assert.equal(sessionTtsSpeed({ ttsSpeed: 1.2 }, 'interview'), 1.2);
});

test('coach always speaks at 1', () => {
  assert.equal(sessionTtsSpeed({ ttsSpeed: 0.85 }, 'coach'), 1);
});

test('unknown or odd level falls back to 1', () => {
  assert.equal(sessionTtsSpeed(null, 'interview'), 1);
  assert.equal(sessionTtsSpeed(undefined, 'interview'), 1);
  assert.equal(sessionTtsSpeed({ ttsSpeed: Number.NaN }, 'interview'), 1);
  assert.equal(sessionTtsSpeed({ ttsSpeed: 0 }, 'interview'), 1);
  assert.equal(sessionTtsSpeed({ ttsSpeed: 5 }, 'interview'), 1);
});

test('rounds to 2 decimals', () => {
  assert.equal(sessionTtsSpeed({ ttsSpeed: 0.8500001 }, 'interview'), 0.85);
});
