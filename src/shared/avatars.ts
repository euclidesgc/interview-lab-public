// Tabela dos avatares 3D (VRM) e o elenco da chamada (quem entrevista, quem é o coach), usados pelo
// servidor (src/server), pelo núcleo (src/core) e pela interface. Quem pede manda só ids; o arquivo, a
// voz e o nome saem sempre desta tabela.

import type { AvatarRigTweaks, InterviewMode, InterviewTurn } from './types';

/** Papel de um avatar na chamada. */
export type CastRole = 'interviewer' | 'coach';

export interface AvatarEntry {
  /** Nome do arquivo .vrm, em assets/avatar/. */
  file: string;
  /** Ajustes deste modelo, se o padrão do rig não servir. */
  rig?: AvatarRigTweaks;
  /** Gênero do personagem: escolhe a voz do Kokoro em cada papel (ver `voiceFor`). */
  gender: 'female' | 'male';
  /** Nome do personagem em cada papel (decisão do dono). */
  names: Record<CastRole, string>;
}

/** Personagens disponíveis (VTubeMe, CC BY 4.0). Ember: feminina; Nova: masculino. */
const AVATAR_TABLE = {
  ember: { file: 'Ember.vrm', gender: 'female', names: { interviewer: 'Angela Martin', coach: 'Bia' } },
  nova: { file: 'Nova.vrm', gender: 'male', names: { interviewer: 'Michael Scott', coach: 'Miguel' } },
} satisfies Record<string, AvatarEntry>;

export type AvatarId = keyof typeof AVATAR_TABLE;
export const AVATARS: Readonly<Record<AvatarId, AvatarEntry>> = AVATAR_TABLE;
export const AVATAR_IDS = Object.keys(AVATARS) as AvatarId[];
export const DEFAULT_AVATAR: AvatarId = 'ember';

export function isAvatarId(id: unknown): id is AvatarId {
  return typeof id === 'string' && Object.hasOwn(AVATARS, id);
}

/** Quem entrevista e quem é o coach. Os dois são sempre avatares diferentes. */
export interface Cast {
  interviewer: AvatarId;
  coach: AvatarId;
}

/** Padrão (decisão do dono): a Ember entrevista e o Nova é o coach. */
export const DEFAULT_CAST: Readonly<Cast> = Object.freeze({ interviewer: 'ember', coach: 'nova' });

/**
 * Lê o `cast` de um pedido. Ausente (undefined ou null) → o padrão. Formato errado, id desconhecido
 * ou o mesmo avatar nos dois papéis → null (quem chama recusa o pedido).
 */
export function parseCast(value: unknown): Cast | null {
  if (value === undefined || value === null) return { ...DEFAULT_CAST };
  if (typeof value !== 'object' || Array.isArray(value)) return null;
  const { interviewer, coach } = value as Record<string, unknown>;
  if (!isAvatarId(interviewer) || !isAvatarId(coach) || interviewer === coach) return null;
  return { interviewer, coach };
}

/**
 * Voz do Kokoro de um avatar num papel. Depende só do papel e do gênero do avatar, nunca do outro
 * participante. Quem entrevista fala inglês: af_heart (nota A) ou am_michael (nota C+, a melhor
 * masculina en-us junto com fenrir e puck; soa mais neutra numa entrevista). O coach fala pt-BR:
 * pf_dora ou pm_alex. Id desconhecido vale o avatar padrão.
 */
export function voiceFor(avatarId: string | null | undefined, role: CastRole): string {
  const male = AVATARS[isAvatarId(avatarId) ? avatarId : DEFAULT_AVATAR].gender === 'male';
  if (role === 'coach') return male ? 'pm_alex' : 'pf_dora';
  return male ? 'am_michael' : 'af_heart';
}

/** As duas vozes de um elenco, no formato da síntese (`interview` = inglês, `coach` = pt-BR). */
export function castVoices(cast: Cast): Record<InterviewMode, string> {
  return { interview: voiceFor(cast.interviewer, 'interviewer'), coach: voiceFor(cast.coach, 'coach') };
}

/** Nome completo de um avatar num papel (ex.: "Angela Martin", "Miguel"). */
export function castName(avatarId: AvatarId, role: CastRole): string {
  return AVATARS[avatarId].names[role];
}

/** Nomes dos participantes que falam por um turno do agente. */
export interface SpeakerNames {
  /** Nome completo de quem entrevista (ex.: "Angela Martin"); os rótulos usam o primeiro nome. */
  interviewer: string;
  /** Nome do coach (ex.: "Miguel"). */
  coach: string;
}

export function castSpeakerNames(cast: Cast): SpeakerNames {
  return { interviewer: castName(cast.interviewer, 'interviewer'), coach: castName(cast.coach, 'coach') };
}

/**
 * Nomes das sessões gravadas antes do elenco (sem `speakers` no session.json): a entrevistadora era
 * a Sarah e o coach não tinha nome. Elas continuam com esses rótulos.
 */
export const LEGACY_SPEAKER_NAMES: Readonly<SpeakerNames> = Object.freeze({ interviewer: 'Sarah Mitchell', coach: 'Coach' });

/** Lê os nomes guardados numa sessão; null se faltarem (sessão antiga). */
export function parseSpeakerNames(value: unknown): SpeakerNames | null {
  if (!value || typeof value !== 'object') return null;
  const { interviewer, coach } = value as Record<string, unknown>;
  if (typeof interviewer !== 'string' || !interviewer.trim() || typeof coach !== 'string' || !coach.trim()) return null;
  return { interviewer, coach };
}

export type Speaker = 'interviewer' | 'coach' | 'student';

export const firstName = (name: string): string => name.trim().split(/\s+/)[0] || name;

/**
 * Quem falou um turno. `name` é o primeiro nome (ex.: "Angela", "Miguel", "Você"); `label` é o rótulo
 * dos textos corridos (relatório, transcrição, legendas): igual ao nome, e no coach "Miguel (coach)".
 * Única fonte dos rótulos da chamada, do relatório e da transcrição.
 */
export function speakerOf(
  turn: Pick<InterviewTurn, 'role' | 'mode'>,
  names: SpeakerNames,
): { speaker: Speaker; name: string; label: string } {
  if (turn.role === 'student') return { speaker: 'student', name: 'Você', label: 'Você' };
  if (turn.mode === 'coach') {
    const name = firstName(names.coach);
    // Sessão antiga: o coach se chamava só "Coach".
    return { speaker: 'coach', name, label: name.toLowerCase() === 'coach' ? name : `${name} (coach)` };
  }
  const name = firstName(names.interviewer);
  return { speaker: 'interviewer', name, label: name };
}

/** Um VRM é um glTF binário: começa com "glTF". */
export function isGlb(bytes: Uint8Array): boolean {
  return bytes.length > 12 && bytes[0] === 0x67 && bytes[1] === 0x6c && bytes[2] === 0x54 && bytes[3] === 0x46;
}
