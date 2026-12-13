import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addSample,
  closeWindow,
  COACH_STILL_TUNING,
  coachStillReducer,
  emptyWindow,
  expectedFps,
  initialCoachStill,
  median,
  parseCoachStillDebug,
  type CoachStillEvent,
  type CoachStillState,
  type FpsWindow,
} from './coachStillPolicy.ts';

test('parseCoachStillDebug', () => {
  assert.equal(parseCoachStillDebug(''), false);
  assert.equal(parseCoachStillDebug('?ilCoachStill'), true);
  assert.equal(parseCoachStillDebug('?x=1&ilCoachStill=1'), true);
  assert.equal(parseCoachStillDebug('?ilCoachStill=0'), false);
  assert.equal(parseCoachStillDebug('?ilCoachStill=false'), false);
  assert.equal(parseCoachStillDebug('?ilCoachStil'), false);
});

test('expectedFps follows the display refresh (stage 0 table)', () => {
  const table: [hz: number, cap60: number, cap30: number][] = [
    [50, 50, 25],
    [60, 60, 30],
    [75, 75, 25],
    [120, 60, 30],
    [144, 72, 28.8],
  ];
  for (const [hz, e60, e30] of table) {
    const raf = 1000 / hz;
    assert.ok(Math.abs(expectedFps(raf, 60) - e60) < 0.01, `${hz} Hz cap 60: ${expectedFps(raf, 60)}`);
    assert.ok(Math.abs(expectedFps(raf, 30) - e30) < 0.01, `${hz} Hz cap 30: ${expectedFps(raf, 30)}`);
  }
  assert.equal(expectedFps(0, 30), 0);
  assert.equal(expectedFps(16.7, 0), 0);
});

test('median', () => {
  assert.equal(median([]), 0);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
});

const sample = (cap: number, fps: number, ms: number, rafMs: number) => ({
  cap,
  frames: Math.round((fps * ms) / 1000),
  ms,
  raf: Array.from({ length: Math.round(ms / rafMs) }, () => rafMs),
});

test('windows fill from samples and close at windowMs', () => {
  let w = emptyWindow();
  w = addSample(w, sample(30, 30, 2000, 8.33));
  w = addSample(w, null);
  w = addSample(w, { cap: 30, frames: 0, ms: 0, raf: [] });
  assert.equal(closeWindow('coach', w), null);
  w = addSample(w, sample(30, 30, 3000, 8.33));
  const done = closeWindow('coach', w);
  assert.ok(done);
  assert.equal(done.verdict, 'ok');
  assert.equal(done.fps, 30);
  assert.equal(done.expected, 30);
  // A change of cap restarts the window.
  const other = addSample(w, sample(60, 60, 1000, 8.33));
  assert.equal(other.cap, 60);
  assert.equal(other.ms, 1000);
});

test('closeWindow verdicts are relative to the display', () => {
  const win = (cap: number, fps: number, rafMs: number) =>
    closeWindow('coach', addSample(emptyWindow(), sample(cap, fps, COACH_STILL_TUNING.windowMs, rafMs)));
  // 120 Hz, cap 30: expected 30, slow below 22.5.
  assert.equal(win(30, 23, 8.333)?.verdict, 'ok');
  assert.equal(win(30, 22, 8.333)?.verdict, 'slow');
  // 75 Hz, cap 30: expected 25, so 20 fps is fine there (it would be slow on 120 Hz).
  assert.equal(win(30, 20, 13.333)?.verdict, 'ok');
  assert.equal(win(30, 20, 8.333)?.verdict, 'slow');
  // 120 Hz, interviewer cap 60: slow below 45.
  assert.equal(win(60, 46, 8.333)?.verdict, 'ok');
  assert.equal(win(60, 44, 8.333)?.verdict, 'slow');
  // The page itself under ~28 Hz: the relative check would pass it, so it counts on its own.
  assert.equal(win(30, 25, 40)?.verdict, 'slow-page');
});

const w = (role: 'interviewer' | 'coach', verdict: FpsWindow['verdict']): CoachStillEvent => ({
  type: 'window',
  window: { role, cap: role === 'coach' ? 30 : 60, fps: 0, rafMs: 8.3, expected: 30, verdict },
});
const run = (events: CoachStillEvent[], s: CoachStillState = initialCoachStill()) => events.reduce(coachStillReducer, s);

test('forced and fallbacks switch at once', () => {
  assert.deepEqual(
    [initialCoachStill(true).still, initialCoachStill(true).reason],
    [true, 'forced'],
  );
  assert.equal(run([{ type: 'forced' }]).reason, 'forced');
  assert.equal(run([{ type: 'interviewer-fallback' }]).reason, 'interviewer-fallback');
  assert.equal(run([{ type: 'coach-fallback', reason: 'context-lost' }]).reason, 'coach-context-lost');
  assert.equal(run([{ type: 'coach-fallback', reason: 'webgl' }]).reason, 'coach-fallback');
  assert.equal(initialCoachStill().still, false);
});

test('the decision latches and keeps the first reason', () => {
  const s = run([{ type: 'coach-fallback', reason: 'context-lost' }, { type: 'interviewer-fallback' }, w('coach', 'ok')]);
  assert.equal(s.still, true);
  assert.equal(s.reason, 'coach-context-lost');
  assert.equal(s.windows.length, 0);
});

test('interviewer: one slow window before the coach enters switches; after it, interviewer windows are ignored', () => {
  assert.equal(run([w('interviewer', 'ok'), w('interviewer', 'ok')]).still, false);
  assert.equal(run([w('interviewer', 'slow')]).reason, 'interviewer-slow');
  const after = run([{ type: 'coach-entered' }, w('interviewer', 'slow'), w('interviewer', 'slow-page')]);
  assert.equal(after.still, false);
  assert.equal(after.windows.length, 0);
});

test('coach: needs two slow windows in a row', () => {
  assert.equal(run([w('coach', 'slow')]).still, false);
  assert.equal(run([w('coach', 'slow'), w('coach', 'ok'), w('coach', 'slow')]).still, false);
  const s = run([w('coach', 'slow'), w('coach', 'slow')]);
  assert.equal(s.reason, 'coach-slow');
  assert.equal(s.coachSlowStreak, 2);
});

test('slow page switches from any counted window', () => {
  assert.equal(run([w('coach', 'slow-page')]).reason, 'slow-page');
  assert.equal(run([w('interviewer', 'slow-page')]).reason, 'slow-page');
});

test('the dev history keeps only the last windows', () => {
  const s = run(Array.from({ length: 20 }, () => w('coach', 'ok')));
  assert.equal(s.windows.length, COACH_STILL_TUNING.keepWindows);
  assert.equal(s.still, false);
});
