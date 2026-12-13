import { useCallback, useEffect, useState } from 'react';
import type { InterviewView } from './interview';
import type { VoiceView } from './voice';
import { COACH_LEAVE_MS, isHelpPending, nextCoachPresence, type CoachPresence, type CoachPresenceInputs } from './coachPresence';

export interface CoachPresenceView {
  presence: CoachPresence;
  /** Call before sending the help request: optimistic `joining` until the agent replies. */
  requestHelp(): void;
  /** The help request failed: drop the optimistic entry. */
  cancelHelp(): void;
}

/**
 * The coach's presence in the call (see coachPresence.ts), derived from the interview and voice state.
 * Resets to `absent` when a new session starts on the same page.
 */
export function useCoachPresence(iv: InterviewView, voice: VoiceView): CoachPresenceView {
  const agentTurns = iv.transcript.reduce((n, t) => (t.role === 'interviewer' ? n + 1 : n), 0);
  const lastAgent = [...iv.transcript].reverse().find((t) => t.role === 'interviewer');

  const [session, setSession] = useState(iv.sessionId);
  const [helpAt, setHelpAt] = useState<number | null>(null);
  const [presence, setPresence] = useState<CoachPresence>('absent');

  const inputs: CoachPresenceInputs = {
    lastAgentMode: lastAgent?.mode ?? null,
    helpPending: isHelpPending(helpAt, agentTurns),
    thinking: iv.thinking,
    speaker: voice.speaker,
    finished: iv.state === 'ended' || iv.state === 'error',
  };

  // Derived during render (no extra paint with a stale tile).
  if (session !== iv.sessionId) {
    setSession(iv.sessionId);
    setHelpAt(null);
    setPresence('absent');
  } else {
    const next = nextCoachPresence(presence, inputs);
    if (next !== presence) setPresence(next);
  }

  // The exit animation ends by time, not `transitionend` (reduced motion turns transitions off).
  useEffect(() => {
    if (presence !== 'leaving') return;
    const id = setTimeout(() => setPresence((p) => (p === 'leaving' ? 'absent' : p)), COACH_LEAVE_MS);
    return () => clearTimeout(id);
  }, [presence]);

  const requestHelp = useCallback(() => setHelpAt(agentTurns), [agentTurns]);
  const cancelHelp = useCallback(() => setHelpAt(null), []);
  return { presence, requestHelp, cancelHelp };
}
