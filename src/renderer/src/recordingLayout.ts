// Layout of the recorded call (recorder.ts draws it on a fixed 1280x720 canvas). Pure, so it can be
// tested under `node --test` without the DOM.
//
// - Alone, the interviewer tile fills the frame (16 px margin) and the student's self-view sits in
//   its top-right corner.
// - While the coach is on stage, the coach gets its own 384x216 box in the bottom-left strip and the
//   interviewer tile shrinks to make room for that strip (plan 3.6). The self-view follows the tile.

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
  /** Corner radius. */
  r: number;
}

export interface RecordingLayout {
  interviewer: Rect;
  /** null while the coach is not on stage. */
  coach: Rect | null;
  self: Rect;
}

export const STAGE = {
  width: 1280,
  height: 720,
  margin: 16,
  gap: 16,
  tileRadius: 26,
  coach: { w: 384, h: 216, r: 18 },
  self: { w: 320, h: 180, r: 16, m: 20 },
} as const;

export function recordingLayout(coachPresent: boolean, width: number = STAGE.width, height: number = STAGE.height): RecordingLayout {
  const m = STAGE.margin;
  const fullH = height - 2 * m;
  const coach: Rect | null = coachPresent
    ? { x: m, y: height - m - STAGE.coach.h, w: STAGE.coach.w, h: STAGE.coach.h, r: STAGE.coach.r }
    : null;
  const interviewer: Rect = {
    x: m,
    y: m,
    w: width - 2 * m,
    h: coach ? fullH - STAGE.coach.h - STAGE.gap : fullH,
    r: STAGE.tileRadius,
  };
  const s = STAGE.self;
  const self: Rect = { x: interviewer.x + interviewer.w - s.m - s.w, y: interviewer.y + s.m, w: s.w, h: s.h, r: s.r };
  return { interviewer, coach, self };
}

/** Destination of a `src` image fitted inside `box` (contain) or covering it (cover), centered. */
export function fitRect(srcW: number, srcH: number, box: { x: number; y: number; w: number; h: number }, mode: 'contain' | 'cover') {
  if (!srcW || !srcH) return { x: box.x, y: box.y, w: box.w, h: box.h };
  const scale = mode === 'contain' ? Math.min(box.w / srcW, box.h / srcH) : Math.max(box.w / srcW, box.h / srcH);
  const w = srcW * scale;
  const h = srcH * scale;
  return { x: box.x + (box.w - w) / 2, y: box.y + (box.h - h) / 2, w, h };
}

/**
 * Which image the coach box shows: the live frame from the coach rig (frameTap slot `coach`), or the
 * still portrait when no live frame came during this presence (no rig, rig failed, stage 7 still
 * fallback). Right after the coach joins, the paused rig's last frame is kept for a short grace while
 * the first live frame is on its way, instead of flashing the portrait.
 */
export const COACH_LIVE_GRACE_MS = 500;
export function coachImageSource(opts: {
  framesThisPresence: number;
  hasAnyFrame: boolean;
  msSincePresent: number;
}): 'live' | 'portrait' {
  if (opts.framesThisPresence > 0) return 'live';
  if (opts.hasAnyFrame && opts.msSincePresent < COACH_LIVE_GRACE_MS) return 'live';
  return 'portrait';
}
