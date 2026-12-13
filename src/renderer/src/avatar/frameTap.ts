// Ponte entre o laço do avatar e a gravação (Fase 6).
//
// O canvas WebGL do avatar não guarda o quadro depois de mostrado (sem preserveDrawingBuffer), então
// lê-lo fora de hora pode dar uma imagem em branco. O AvatarRig chama `emitAvatarFrame` logo depois de
// cada render, no mesmo quadro, quando o buffer ainda vale; quem grava copia ali para um canvas 2D.
// Sem ninguém escutando, custa só uma comparação por quadro.
//
// Um slot por papel: o quadro do coach nunca cai no slot de quem entrevista (e vice-versa). Sem o
// papel, vale `interviewer` (o comportamento de antes, com um avatar só).
//
// Sem imports em tempo de execução: o teste roda no `node --test`.

import type { AvatarRole } from './rigOptions';

type FrameTap = (canvas: HTMLCanvasElement) => void;

const taps: Record<AvatarRole, FrameTap | null> = { interviewer: null, coach: null };

/** A gravação liga (e desliga com null) a cópia dos quadros do avatar de um papel. */
export function setAvatarFrameTap(fn: FrameTap | null, role: AvatarRole = 'interviewer') {
  taps[role] = fn;
}

/** Chamado pelo AvatarRig logo depois de `renderer.render`, com o papel do rig. */
export function emitAvatarFrame(canvas: HTMLCanvasElement, role: AvatarRole = 'interviewer') {
  const tap = taps[role];
  if (!tap) return;
  try {
    tap(canvas);
  } catch {
    // a gravação não pode derrubar o laço do avatar
  }
}
