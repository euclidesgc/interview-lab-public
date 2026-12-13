import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emitAvatarFrame, setAvatarFrameTap } from './frameTap.ts';
import { frameIntervalMs, pixelRatioFor, resolveRigOptions } from './rigOptions.ts';

// Canvas falsos: o tap só repassa a referência.
const canvas = (name: string) => ({ name }) as unknown as HTMLCanvasElement;

test('frame taps keep one slot per role and never mix', () => {
  const interviewer = canvas('interviewer');
  const coach = canvas('coach');
  const seen = { interviewer: [] as unknown[], coach: [] as unknown[] };
  setAvatarFrameTap((c) => seen.interviewer.push(c), 'interviewer');
  setAvatarFrameTap((c) => seen.coach.push(c), 'coach');
  try {
    emitAvatarFrame(interviewer, 'interviewer');
    emitAvatarFrame(coach, 'coach');
    emitAvatarFrame(coach, 'coach');
    emitAvatarFrame(interviewer); // sem papel: quem entrevista
    assert.deepEqual(seen.interviewer, [interviewer, interviewer]);
    assert.deepEqual(seen.coach, [coach, coach]);

    // Desligar um slot não mexe no outro.
    setAvatarFrameTap(null, 'coach');
    emitAvatarFrame(coach, 'coach');
    emitAvatarFrame(interviewer, 'interviewer');
    assert.equal(seen.coach.length, 2);
    assert.equal(seen.interviewer.length, 3);
  } finally {
    setAvatarFrameTap(null, 'interviewer');
    setAvatarFrameTap(null, 'coach');
  }
});

test('setAvatarFrameTap without a role is the interviewer slot (recorder keeps working)', () => {
  const got: unknown[] = [];
  setAvatarFrameTap((c) => got.push(c));
  try {
    emitAvatarFrame(canvas('coach'), 'coach');
    assert.equal(got.length, 0);
    const c = canvas('interviewer');
    emitAvatarFrame(c, 'interviewer');
    assert.deepEqual(got, [c]);
  } finally {
    setAvatarFrameTap(null);
  }
});

test('a throwing tap does not break the avatar loop', () => {
  setAvatarFrameTap(() => {
    throw new Error('boom');
  }, 'coach');
  try {
    assert.doesNotThrow(() => emitAvatarFrame(canvas('coach'), 'coach'));
  } finally {
    setAvatarFrameTap(null, 'coach');
  }
});

test('rig options default per role', () => {
  assert.deepEqual(resolveRigOptions(), {
    role: 'interviewer',
    audio: 'interviewer',
    maxFps: 60,
    maxPixelRatio: 2,
    canvasClassName: 'interviewer-tile__canvas',
    paused: false,
  });
  const coach = resolveRigOptions({ role: 'coach', paused: true });
  assert.equal(coach.audio, 'coach');
  assert.equal(coach.maxFps, 30);
  assert.equal(coach.maxPixelRatio, 1.5);
  assert.equal(coach.paused, true);
  // Valores inválidos voltam ao padrão do papel.
  const bad = resolveRigOptions({ role: 'coach', maxFps: 0, maxPixelRatio: Number.NaN });
  assert.equal(bad.maxFps, 30);
  assert.equal(bad.maxPixelRatio, 1.5);
  const getter = () => null;
  assert.equal(resolveRigOptions({ audio: getter }).audio, getter);
});

test('frame interval and pixel ratio respect the caps', () => {
  assert.equal(frameIntervalMs(true, 60), 1000 / 60);
  assert.equal(frameIntervalMs(false, 60), 1000 / 30);
  assert.equal(frameIntervalMs(true, 30), 1000 / 30);
  assert.equal(frameIntervalMs(false, 24), 1000 / 24);
  assert.equal(pixelRatioFor(2, 1.5), 1.5);
  assert.equal(pixelRatioFor(1, 1.5), 1);
  assert.equal(pixelRatioFor(undefined, 2), 1);
  assert.equal(pixelRatioFor(3, 2), 2);
});
