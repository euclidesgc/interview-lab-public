// Opções do AvatarRig e os valores padrão de cada papel. Puro (sem DOM nem Three.js): testável no
// `node --test`.

/** Quem o rig mostra na chamada. Igual ao `CastRole` de src/shared/avatars.ts. */
export type AvatarRole = 'interviewer' | 'coach';

/**
 * De onde o lip sync escuta a voz:
 * - `'interviewer'` / `'coach'`: o sub-barramento do papel (`voiceOutput(role)` em voice.tsx), só a voz dele;
 * - um `AudioNode` pronto;
 * - uma função que devolve o nó (lida na montagem do modelo, quando o AudioContext já existe), como
 *   `() => voiceOutput('coach').node`.
 */
export type AvatarAudio = AvatarRole | AudioNode | (() => AudioNode | null);

export interface AvatarRigOptions {
  /** Papel do rig: escolhe o slot do frameTap e do `__ilAvatar`, e os padrões abaixo. Padrão: `interviewer`. */
  role?: AvatarRole;
  /** Voz que move a boca. Padrão: o barramento do próprio papel. */
  audio?: AvatarAudio;
  /** Teto de quadros por segundo (o laço desenha a 60 falando e a 30 parado, nunca acima disto). */
  maxFps?: number;
  /** Teto do devicePixelRatio do canvas. */
  maxPixelRatio?: number;
  /** Classe do canvas criado pelo rig (o CSS do quadro de quem entrevista depende do padrão). */
  canvasClassName?: string;
  /**
   * Nasce pausado: cria o contexto WebGL, monta o modelo e desenha um quadro (o custo da montagem
   * fica aqui), mas o laço só começa no `resume()`.
   */
  paused?: boolean;
}

export type ResolvedRigOptions = Required<Omit<AvatarRigOptions, 'paused' | 'audio'>> & {
  audio: AvatarAudio;
  paused: boolean;
};

/** Padrões por papel. O coach fica numa caixa menor: 30 fps e DPR até 1,5 (medido na etapa 0). */
export const ROLE_DEFAULTS: Record<AvatarRole, { maxFps: number; maxPixelRatio: number }> = {
  interviewer: { maxFps: 60, maxPixelRatio: 2 },
  coach: { maxFps: 30, maxPixelRatio: 1.5 },
};

export const DEFAULT_CANVAS_CLASS = 'interviewer-tile__canvas';

/** Ritmo do laço: 60 fps com movimento (fala, transição, piscada), 30 parado. */
export const FPS_ACTIVE = 60;
export const FPS_IDLE = 30;

const positive = (v: number | undefined, fallback: number) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback);

export function resolveRigOptions(o: AvatarRigOptions = {}): ResolvedRigOptions {
  const role: AvatarRole = o.role === 'coach' ? 'coach' : 'interviewer';
  const d = ROLE_DEFAULTS[role];
  return {
    role,
    audio: o.audio ?? role,
    maxFps: positive(o.maxFps, d.maxFps),
    maxPixelRatio: positive(o.maxPixelRatio, d.maxPixelRatio),
    canvasClassName: o.canvasClassName || DEFAULT_CANVAS_CLASS,
    paused: o.paused === true,
  };
}

/** Intervalo alvo entre quadros (ms), com o teto do rig. */
export function frameIntervalMs(active: boolean, maxFps: number): number {
  return 1000 / Math.min(active ? FPS_ACTIVE : FPS_IDLE, maxFps);
}

/** DPR do canvas, com o teto do rig. */
export function pixelRatioFor(devicePixelRatio: number | undefined, maxPixelRatio: number): number {
  return Math.min(devicePixelRatio || 1, maxPixelRatio);
}
