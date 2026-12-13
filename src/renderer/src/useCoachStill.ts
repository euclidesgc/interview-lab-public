// Feeds the coach portrait policy (coachStillPolicy.ts) during a call: the rigs' statuses, the coach's
// first entrance and 5 s fps windows drained from the rigs. The decision latches for the whole call.

import { useEffect, useReducer, useRef } from 'react';
import { drainRigSample, type AvatarStatus } from './avatar/AvatarRig';
import {
  addSample,
  closeWindow,
  coachStillReducer,
  emptyWindow,
  initialCoachStill,
  parseCoachStillDebug,
  type CoachStillState,
  type PendingWindow,
  type StillRole,
} from './coachStillPolicy';

/** How often the rigs' counters are drained (the windows themselves are 5 s of measured frames). */
const SAMPLE_EVERY_MS = 500;

/** `?ilCoachStill` forces the portrait (also outside dev: a manual switch for a weak machine). */
const forcedByUrl = typeof window !== 'undefined' && parseCoachStillDebug(window.location.search);

let lastDecision: CoachStillState = initialCoachStill(forcedByUrl);

interface Inputs {
  /** Status of the interviewer's rig. */
  interviewer: AvatarStatus;
  /** Status of the coach's rig (only meaningful while it is mounted). */
  coach: AvatarStatus;
  /** The coach is in the call now (joining, thinking, speaking). */
  coachOnStage: boolean;
  /** The call is over: stop measuring. */
  finished: boolean;
}

export function useCoachStill({ interviewer, coach, coachOnStage, finished }: Inputs): CoachStillState {
  const [state, dispatch] = useReducer(coachStillReducer, forcedByUrl, initialCoachStill);
  const stillRef = useRef(state.still);
  const enteredRef = useRef(state.coachEntered);
  const onStageRef = useRef(coachOnStage);
  stillRef.current = state.still;
  enteredRef.current = state.coachEntered;
  onStageRef.current = coachOnStage;

  useEffect(() => {
    if (interviewer.kind === 'fallback') dispatch({ type: 'interviewer-fallback' });
  }, [interviewer]);
  useEffect(() => {
    // The rig's cleanup reports `loading` when it unmounts: only a real fallback counts.
    if (coach.kind === 'fallback') dispatch({ type: 'coach-fallback', reason: coach.reason });
  }, [coach]);
  useEffect(() => {
    if (coachOnStage) dispatch({ type: 'coach-entered' });
  }, [coachOnStage]);

  useEffect(() => {
    if (state.still || finished) return;
    const pending: Record<StillRole, PendingWindow> = { interviewer: emptyWindow(), coach: emptyWindow() };
    const id = setInterval(() => {
      if (stillRef.current) return;
      for (const role of ['interviewer', 'coach'] as const) {
        const sample = drainRigSample(role);
        // Interviewer: only before the coach's first entrance. Coach: only while on stage (paused, it draws nothing).
        const counts = role === 'interviewer' ? !enteredRef.current : onStageRef.current;
        if (!counts || document.hidden) {
          pending[role] = emptyWindow();
          continue;
        }
        pending[role] = addSample(pending[role], sample);
        const window = closeWindow(role, pending[role]);
        if (window) {
          pending[role] = emptyWindow();
          dispatch({ type: 'window', window });
        }
      }
    }, SAMPLE_EVERY_MS);
    return () => clearInterval(id);
  }, [state.still, finished]);

  useEffect(() => {
    const before = lastDecision;
    lastDecision = state;
    if (state.still && !before.still) console.info(`[coach-still] portrait: ${state.reason}`);
  }, [state]);

  return state;
}

// Dev hook: `__ilCoachStill.decision()` → { still, reason, coachEntered, coachSlowStreak, windows }.
if (import.meta.env.DEV && typeof window !== 'undefined') {
  (window as unknown as { __ilCoachStill: unknown }).__ilCoachStill = {
    decision: () => ({ ...lastDecision, forcedByUrl }),
  };
}
