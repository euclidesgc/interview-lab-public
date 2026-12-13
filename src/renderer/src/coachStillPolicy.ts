// Pure rules for the coach's static portrait (stage 7, "weak machine"): when the coach shows its portrait
// PNG instead of the 3D rig. No DOM, no Three.js: testable with `node --test`.
//
// Triggers (stage 0 report, coach-second-avatar-spike.md). Any one switches to the portrait, and the
// decision holds for the rest of the call (the rig is freed and never comes back):
//   1. forced: `?ilCoachStill` in the URL;
//   2. interviewer-fallback: the interviewer's rig is already in fallback (no WebGL, lost context, no model);
//   3. coach-context-lost / coach-fallback: the coach's own rig lost its WebGL context or could not start;
//   4. interviewer-slow: before the coach's first entrance, a 5 s window of the interviewer speaking drew
//      below 75% of the expected fps;
//   5. coach-slow: with the coach on stage, two 5 s windows in a row below 75% of the expected fps;
//   6. slow-page: the page's own rAF median is so slow (under ~28 Hz) that the relative check would hide it.
//
// "Expected" depends on the display: the rig only draws once `interval - 4 ms` has passed, so a 30 fps cap
// yields 25 fps on 50/75 Hz screens and 28.8 on 144 Hz. No fixed fps threshold.

import type { FallbackReason } from './avatar/AvatarRig';

export type CoachStillReason =
  | 'forced'
  | 'interviewer-fallback'
  | 'coach-context-lost'
  | 'coach-fallback'
  | 'slow-page'
  | 'interviewer-slow'
  | 'coach-slow';

export type StillRole = 'interviewer' | 'coach';

export const COACH_STILL_TUNING = {
  /** Length of one measured window (ms of frames at the rig's top cap). */
  windowMs: 5_000,
  /** A window below this fraction of the expected fps is slow. */
  slowRatio: 0.75,
  /** Slow coach windows in a row before switching. */
  coachSlowWindows: 2,
  /** rAF median above this (page under ~28 Hz) counts as a weak machine on its own. */
  slowPageRafMs: 36,
  /** rAF slack of the rig loop (`elapsed < interval - 4` skips the tick; see AvatarRig.tick). */
  loopSlackMs: 4,
  /** Windows kept for the dev hook. */
  keepWindows: 8,
} as const;

/** `?ilCoachStill` (any value but 0/false) forces the portrait. */
export function parseCoachStillDebug(search: string): boolean {
  const q = new URLSearchParams(search);
  if (!q.has('ilCoachStill')) return false;
  const v = (q.get('ilCoachStill') ?? '').toLowerCase();
  return v !== '0' && v !== 'false';
}

/**
 * Fps the rig can actually reach with a `capFps` ceiling on a display whose rAF interval is `rafMs`:
 * it draws on the first rAF tick at least `1000/cap - 4` ms after the last frame.
 */
export function expectedFps(rafMs: number, capFps: number): number {
  if (!(rafMs > 0) || !(capFps > 0)) return 0;
  const target = 1000 / capFps - COACH_STILL_TUNING.loopSlackMs;
  // Small epsilon: a measured 8.333 ms interval must not round 29.33/8.333 up to 4 ticks.
  const ticks = Math.max(1, Math.ceil(target / rafMs - 1e-6));
  return 1000 / (rafMs * ticks);
}

export function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** What a rig measured since the last drain, only while its loop ran at its top cap (see AvatarRig). */
export interface RigSample {
  /** Top fps cap in effect while measuring (interviewer 60 speaking, coach 30). */
  cap: number;
  /** Frames drawn. */
  frames: number;
  /** Time covered by the rAF ticks counted (ms). */
  ms: number;
  /** rAF intervals seen (ms). */
  raf: number[];
}

/** A window being filled from drained samples. */
export interface PendingWindow {
  cap: number;
  frames: number;
  ms: number;
  raf: number[];
}

export const emptyWindow = (): PendingWindow => ({ cap: 0, frames: 0, ms: 0, raf: [] });

/** Adds a sample. A change of cap starts a new window (the numbers would not compare). */
export function addSample(w: PendingWindow, s: RigSample | null): PendingWindow {
  if (!s || s.ms <= 0) return w;
  const base = w.cap === s.cap ? w : emptyWindow();
  return { cap: s.cap, frames: base.frames + s.frames, ms: base.ms + s.ms, raf: base.raf.concat(s.raf) };
}

export interface FpsWindow {
  role: StillRole;
  cap: number;
  /** Measured fps (frames / time). */
  fps: number;
  /** Median rAF interval in the window (ms). */
  rafMs: number;
  expected: number;
  verdict: 'ok' | 'slow' | 'slow-page';
}

/** Closes a full window (null while it is still under `windowMs`). */
export function closeWindow(role: StillRole, w: PendingWindow): FpsWindow | null {
  if (w.ms < COACH_STILL_TUNING.windowMs || w.cap <= 0) return null;
  const fps = (w.frames * 1000) / w.ms;
  const rafMs = median(w.raf);
  const expected = expectedFps(rafMs, w.cap);
  const verdict =
    rafMs > COACH_STILL_TUNING.slowPageRafMs ? 'slow-page' : fps < COACH_STILL_TUNING.slowRatio * expected ? 'slow' : 'ok';
  const r = (n: number) => Math.round(n * 10) / 10;
  return { role, cap: w.cap, fps: r(fps), rafMs: r(rafMs), expected: r(expected), verdict };
}

export interface CoachStillState {
  still: boolean;
  reason: CoachStillReason | null;
  /** The coach already entered the call once (the interviewer windows stop counting). */
  coachEntered: boolean;
  /** Slow coach windows in a row. */
  coachSlowStreak: number;
  /** Last windows judged (dev hook). */
  windows: FpsWindow[];
}

export type CoachStillEvent =
  | { type: 'forced' }
  | { type: 'interviewer-fallback' }
  | { type: 'coach-fallback'; reason: FallbackReason }
  | { type: 'coach-entered' }
  | { type: 'window'; window: FpsWindow };

export function initialCoachStill(forced = false): CoachStillState {
  return { still: forced, reason: forced ? 'forced' : null, coachEntered: false, coachSlowStreak: 0, windows: [] };
}

const goStill = (s: CoachStillState, reason: CoachStillReason): CoachStillState => ({ ...s, still: true, reason });

/** One step of the decision. Once still, it stays still (the first reason is kept). */
export function coachStillReducer(s: CoachStillState, e: CoachStillEvent): CoachStillState {
  if (e.type === 'coach-entered') return s.coachEntered ? s : { ...s, coachEntered: true };
  if (s.still) return s;
  switch (e.type) {
    case 'forced':
      return goStill(s, 'forced');
    case 'interviewer-fallback':
      return goStill(s, 'interviewer-fallback');
    case 'coach-fallback':
      return goStill(s, e.reason === 'context-lost' ? 'coach-context-lost' : 'coach-fallback');
    case 'window': {
      const w = e.window;
      // Interviewer windows only count before the coach's first entrance (then the coach is measured).
      if (w.role === 'interviewer' && s.coachEntered) return s;
      const next = { ...s, windows: [...s.windows, w].slice(-COACH_STILL_TUNING.keepWindows) };
      if (w.verdict === 'slow-page') return goStill(next, 'slow-page');
      if (w.role === 'interviewer') return w.verdict === 'slow' ? goStill(next, 'interviewer-slow') : next;
      const streak = w.verdict === 'slow' ? s.coachSlowStreak + 1 : 0;
      return streak >= COACH_STILL_TUNING.coachSlowWindows
        ? goStill({ ...next, coachSlowStreak: streak }, 'coach-slow')
        : { ...next, coachSlowStreak: streak };
    }
  }
}
