// Configuração do sistema (uma só, para todos os alunos), mudada pelo admin numa tela do app.
// Os limites ficam aqui para o servidor (validação) e a interface (campo da tela) usarem os mesmos.

import type { SystemSettings } from './types';

/** Limite de duração do vídeo por chamada, em minutos: faixa aceita e o padrão. */
export const RECORDING_MAX_MINUTES = Object.freeze({ min: 1, max: 180, default: 40 });

/** O que vale enquanto o admin não mudou nada (ou se a configuração guardada não pôde ser lida). */
export const DEFAULT_SYSTEM_SETTINGS: Readonly<SystemSettings> = Object.freeze({ recordingMaxMinutes: RECORDING_MAX_MINUTES.default });

/** Um limite de duração do vídeo aceito: inteiro de 1 a 180. */
export function validRecordingMaxMinutes(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= RECORDING_MAX_MINUTES.min && v <= RECORDING_MAX_MINUTES.max;
}
