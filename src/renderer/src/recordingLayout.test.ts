import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COACH_LIVE_GRACE_MS, coachImageSource, fitRect, recordingLayout, STAGE } from './recordingLayout.ts';

const inside = (a: { x: number; y: number; w: number; h: number }, W = 1280, H = 720) =>
  a.x >= 0 && a.y >= 0 && a.x + a.w <= W && a.y + a.h <= H;
const overlaps = (a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }) =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

test('without the coach the interviewer tile fills the 1280x720 frame', () => {
  const L = recordingLayout(false);
  assert.equal(L.coach, null);
  assert.deepEqual(L.interviewer, { x: 16, y: 16, w: 1248, h: 688, r: 26 });
  assert.deepEqual(L.self, { x: 16 + 1248 - 20 - 320, y: 36, w: 320, h: 180, r: 16 });
});

test('with the coach: a 384x216 box in the bottom-left strip and a shorter interviewer tile', () => {
  const L = recordingLayout(true);
  assert.deepEqual(L.coach, { x: 16, y: 720 - 16 - 216, w: 384, h: 216, r: STAGE.coach.r });
  assert.equal(L.interviewer.w, 1248);
  assert.equal(L.interviewer.h, 688 - 216 - 16);
  assert.equal(L.interviewer.y + L.interviewer.h + STAGE.gap, L.coach!.y);
  assert.ok(inside(L.coach!) && inside(L.interviewer) && inside(L.self));
  assert.ok(!overlaps(L.coach!, L.interviewer));
  assert.ok(!overlaps(L.coach!, L.self));
  // The self-view stays in the tile's top-right corner.
  assert.deepEqual(L.self, recordingLayout(false).self);
});

test('fitRect: contain letterboxes, cover crops, both centered', () => {
  const box = { x: 10, y: 20, w: 400, h: 200 };
  assert.deepEqual(fitRect(200, 200, box, 'contain'), { x: 110, y: 20, w: 200, h: 200 });
  assert.deepEqual(fitRect(200, 200, box, 'cover'), { x: 10, y: -80, w: 400, h: 400 });
  // A 960x540 portrait covers the 384x216 coach box exactly.
  assert.deepEqual(fitRect(960, 540, { x: 16, y: 488, w: 384, h: 216 }, 'cover'), { x: 16, y: 488, w: 384, h: 216 });
});

test('coach box source: live frame during this presence, else the portrait (after a short grace)', () => {
  assert.equal(coachImageSource({ framesThisPresence: 2, hasAnyFrame: true, msSincePresent: 5000 }), 'live');
  // Paused rig: an old frame bridges the gap until the first live one...
  assert.equal(coachImageSource({ framesThisPresence: 0, hasAnyFrame: true, msSincePresent: 50 }), 'live');
  // ...but not forever (rig lost or never resumed).
  assert.equal(coachImageSource({ framesThisPresence: 0, hasAnyFrame: true, msSincePresent: COACH_LIVE_GRACE_MS }), 'portrait');
  // No rig at all (stage 7 still fallback).
  assert.equal(coachImageSource({ framesThisPresence: 0, hasAnyFrame: false, msSincePresent: 0 }), 'portrait');
});
