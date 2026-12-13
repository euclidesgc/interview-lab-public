// Presence of the coach in the call (stage 5): the coach is a second participant who joins in a smaller
// tile below the interviewer while the agent is in coach mode. Pure (no React or DOM) so it can be
// unit-tested; `useCoachPresence.ts` wires it to the interview and voice state.
//
// - Joins when an agent turn arrives in `mode: 'coach'` (the LLM decides: the help button, Portuguese or
//   "help" all end up there). From the help button there is an optimistic `joining` while the agent
//   thinks; if the reply comes back in interview mode, the coach leaves without having spoken.
// - Stays while the agent turns are coach turns, however many; between them it listens.
// - Leaves on the first `interview` turn (together with the interviewer's speech, without delaying it)
//   or when the call ends. `leaving` lasts COACH_LEAVE_MS (the exit animation), then `absent`.

import type { InterviewMode, InterviewTurn } from '../../shared/types.ts';
import type { CastRole } from '../../shared/avatars.ts';

export type CoachPresence = 'absent' | 'joining' | 'thinking' | 'speaking' | 'listening' | 'leaving';

/** Length of the exit animation; the hook turns `leaving` into `absent` after it (a timer, not `transitionend`). */
export const COACH_LEAVE_MS = 240;

export interface CoachPresenceInputs {
  /** Mode of the last agent turn (null before the first one). */
  lastAgentMode: InterviewMode | null;
  /** The student pressed "Pedir ajuda" and the agent has not replied yet (optimistic entry). */
  helpPending: boolean;
  /** The agent is preparing its reply. */
  thinking: boolean;
  /** Who the voice is speaking for right now (synthesis included), from `useVoice().speaker`. */
  speaker: CastRole | null;
  /** The call ended (or failed). */
  finished: boolean;
}

/** The coach should be in the call. */
export function coachWanted(i: CoachPresenceInputs): boolean {
  return !i.finished && (i.lastAgentMode === 'coach' || i.helpPending);
}

/** Next presence state from the previous one and the current inputs. */
export function nextCoachPresence(prev: CoachPresence, i: CoachPresenceInputs): CoachPresence {
  if (!coachWanted(i)) return prev === 'absent' ? 'absent' : 'leaving';
  if (i.speaker === 'coach') return 'speaking';
  // Help asked and no reply yet: still entering, or (already present) thinking about the next help.
  if (i.helpPending) return i.lastAgentMode === 'coach' ? 'thinking' : 'joining';
  if (i.thinking) return 'thinking';
  return 'listening';
}

/** The coach tile is on stage (row open, rig running): every state but `absent` and `leaving`. */
export function coachOnStage(p: CoachPresence): boolean {
  return p !== 'absent' && p !== 'leaving';
}

/** Pending optimistic help: asked when the agent had said `agentTurnsAtRequest` turns, and no new one came since. */
export function isHelpPending(agentTurnsAtRequest: number | null, agentTurnsNow: number): boolean {
  return agentTurnsAtRequest !== null && agentTurnsNow <= agentTurnsAtRequest;
}

/** Short status shown in the coach tile's name pill (pt-BR). */
export function coachStatusText(p: CoachPresence): string {
  switch (p) {
    case 'joining':
      return 'Entrando…';
    case 'thinking':
      return 'Pensando…';
    case 'speaking':
      return 'Falando';
    case 'listening':
      return 'Ouvindo';
    case 'leaving':
      return 'Saindo…';
    default:
      return '';
  }
}

export interface CoachMark {
  /** Index of the transcript turn this line goes before (`transcript.length`: after the last one). */
  before: number;
  kind: 'joined' | 'left';
}

/**
 * System lines "X (coach) entrou/saiu da chamada" in the conversation, derived from the runs of agent
 * turns in coach mode (so they survive a reload). Student turns do not change presence. With `ended`,
 * a coach still present at the end leaves after the last turn.
 */
export function coachMarks(transcript: readonly Pick<InterviewTurn, 'role' | 'mode'>[], ended: boolean): CoachMark[] {
  const marks: CoachMark[] = [];
  let present = false;
  transcript.forEach((t, i) => {
    if (t.role !== 'interviewer') return;
    const coach = t.mode === 'coach';
    if (coach && !present) marks.push({ before: i, kind: 'joined' });
    if (!coach && present) marks.push({ before: i, kind: 'left' });
    present = coach;
  });
  if (ended && present) marks.push({ before: transcript.length, kind: 'left' });
  return marks;
}
