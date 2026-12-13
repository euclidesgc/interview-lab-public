// Velocidade da voz de quem entrevista no Kokoro do navegador, a partir do nível da sessão
// (`SessionLevel.ttsSpeed`, do perfil de nível). A voz do coach (pt-BR) fica sempre em 1.
//
// O servidor já valida o perfil (`LEVEL_LIMITS.ttsSpeed`, 0,7 a 1,2); aqui só há uma trava de sanidade
// para um valor estranho nunca chegar ao modelo. Sem nível conhecido (servidor antigo, sessão ainda sem
// resposta): 1.

import type { InterviewMode, SessionLevel } from '../../shared/types';

/** Faixa aceita antes de cair no padrão (a mesma do worker do Kokoro). */
export const TTS_SPEED_SANITY = Object.freeze({ min: 0.5, max: 2 });

/** A velocidade do Kokoro para uma fala no modo `mode` da sessão de nível `level`. */
export function sessionTtsSpeed(level: Pick<SessionLevel, 'ttsSpeed'> | null | undefined, mode: InterviewMode): number {
  if (mode === 'coach') return 1;
  const v = level?.ttsSpeed;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < TTS_SPEED_SANITY.min || v > TTS_SPEED_SANITY.max) return 1;
  return Math.round(v * 100) / 100;
}
