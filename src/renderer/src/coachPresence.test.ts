import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  coachMarks,
  coachOnStage,
  coachWanted,
  isHelpPending,
  nextCoachPresence,
  type CoachPresence,
  type CoachPresenceInputs,
} from './coachPresence.ts';

const base: CoachPresenceInputs = { lastAgentMode: 'interview', helpPending: false, thinking: false, speaker: null, finished: false };
const at = (patch: Partial<CoachPresenceInputs>): CoachPresenceInputs => ({ ...base, ...patch });

/** Runs a sequence of inputs from `start` and returns every state on the way. */
function run(steps: Partial<CoachPresenceInputs>[], start: CoachPresence = 'absent'): CoachPresence[] {
  const out: CoachPresence[] = [];
  let p = start;
  for (const s of steps) {
    p = nextCoachPresence(p, at(s));
    out.push(p);
  }
  return out;
}

test('absent while the interview goes on', () => {
  assert.deepEqual(run([{}, { thinking: true }, { speaker: 'interviewer' }, {}]), ['absent', 'absent', 'absent', 'absent']);
});

test('help button: optimistic joining, then the coach speaks and listens', () => {
  assert.deepEqual(
    run([
      { helpPending: true, thinking: true },
      { lastAgentMode: 'coach', speaker: 'coach' },
      { lastAgentMode: 'coach' },
    ]),
    ['joining', 'speaking', 'listening'],
  );
});

test('optimistic entry and the agent replies in interview mode: the coach leaves without speaking', () => {
  assert.deepEqual(run([{ helpPending: true, thinking: true }, { speaker: 'interviewer' }]), ['joining', 'leaving']);
});

test('enters on a coach turn without the button (Portuguese or "help")', () => {
  assert.deepEqual(run([{ thinking: true }, { lastAgentMode: 'coach', speaker: 'coach' }]), ['absent', 'speaking']);
});

test('stays across consecutive coach turns (help twice in a row)', () => {
  assert.deepEqual(
    run(
      [
        { lastAgentMode: 'coach', helpPending: true, thinking: true },
        { lastAgentMode: 'coach', speaker: 'coach' },
        { lastAgentMode: 'coach' },
        { lastAgentMode: 'coach', thinking: true },
        { lastAgentMode: 'coach', speaker: 'coach' },
      ],
      'listening',
    ),
    ['thinking', 'speaking', 'listening', 'thinking', 'speaking'],
  );
});

test('leaves on the first interview turn, as the interviewer starts speaking', () => {
  assert.deepEqual(run([{ lastAgentMode: 'coach', thinking: true }, { speaker: 'interviewer' }], 'listening'), ['thinking', 'leaving']);
});

test('leaves when the call ends while present, and leaving stays until the timer', () => {
  assert.deepEqual(run([{ lastAgentMode: 'coach', finished: true }, { lastAgentMode: 'coach', finished: true }], 'speaking'), [
    'leaving',
    'leaving',
  ]);
  assert.equal(coachWanted(at({ lastAgentMode: 'coach', finished: true })), false);
});

test('comes back if a coach turn arrives while leaving', () => {
  assert.equal(nextCoachPresence('leaving', at({ lastAgentMode: 'coach', speaker: 'coach' })), 'speaking');
  assert.equal(nextCoachPresence('leaving', at({ helpPending: true })), 'joining');
});

test('resuming a session whose last agent turn is coach: present at once', () => {
  assert.equal(nextCoachPresence('absent', at({ lastAgentMode: 'coach' })), 'listening');
  assert.equal(nextCoachPresence('absent', at({ lastAgentMode: null })), 'absent');
});

test('the coach speaking wins over thinking; the interviewer speaking never makes the coach speak', () => {
  assert.equal(nextCoachPresence('listening', at({ lastAgentMode: 'coach', thinking: true, speaker: 'coach' })), 'speaking');
  assert.equal(nextCoachPresence('listening', at({ lastAgentMode: 'coach', speaker: 'interviewer' })), 'listening');
});

test('coachOnStage', () => {
  assert.deepEqual(
    (['absent', 'joining', 'thinking', 'speaking', 'listening', 'leaving'] as CoachPresence[]).map(coachOnStage),
    [false, true, true, true, true, false],
  );
});

test('isHelpPending clears when a new agent turn arrives', () => {
  assert.equal(isHelpPending(null, 3), false);
  assert.equal(isHelpPending(3, 3), true);
  assert.equal(isHelpPending(3, 4), false);
});

test('coachMarks: joined/left lines around coach runs; student turns do not change presence', () => {
  const t = (role: 'interviewer' | 'student', mode: 'interview' | 'coach') => ({ role, mode });
  const transcript = [
    t('interviewer', 'interview'),
    t('student', 'interview'),
    t('interviewer', 'coach'),
    t('student', 'coach'),
    t('interviewer', 'coach'),
    t('student', 'coach'),
    t('interviewer', 'interview'),
    t('student', 'interview'),
    t('interviewer', 'coach'),
  ];
  assert.deepEqual(coachMarks(transcript, false), [
    { before: 2, kind: 'joined' },
    { before: 6, kind: 'left' },
    { before: 8, kind: 'joined' },
  ]);
  assert.deepEqual(coachMarks(transcript, true).at(-1), { before: 9, kind: 'left' });
  assert.deepEqual(coachMarks([], true), []);
  assert.deepEqual(coachMarks([t('interviewer', 'interview')], true), []);
});
