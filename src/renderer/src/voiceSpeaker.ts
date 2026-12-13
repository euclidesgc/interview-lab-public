// Who is speaking in the call audio: each agent turn goes to the sub-bus of the participant who says it.
// Pure (no WebAudio) so it can be unit-tested; voice.tsx wires it to the gain nodes.

import type { InterviewMode } from '../../shared/types';
import type { CastRole } from '../../shared/avatars';

/** The participant who says an agent turn: coach mode is the coach, everything else is the interviewer. */
export function speakerForMode(mode: InterviewMode | null | undefined): CastRole {
  return mode === 'coach' ? 'coach' : 'interviewer';
}

/** Public `speaker` of the voice state: set only while a turn is being spoken (synthesis included). */
export function visibleSpeaker(busy: boolean, current: CastRole | null): CastRole | null {
  return busy ? current : null;
}
