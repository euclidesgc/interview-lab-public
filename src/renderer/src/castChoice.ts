// Escolha do elenco no lobby (quem entrevista, quem é o coach), lembrada em `localStorage` como as outras
// preferências do lobby (`il.*`). A chamada lê a mesma escolha para pedir a sessão e escolher as vozes.
// Com dois avatares, escolher um papel define o outro: o mesmo avatar nunca fica nos dois papéis.

import { AVATARS, DEFAULT_CAST, parseCast, type AvatarId, type Cast, type CastRole } from '../../shared/avatars.ts';

export const CAST_STORAGE_KEY = 'il.cast';

/** O pedaço de `Storage` que a escolha usa (nos testes, um objeto qualquer). */
export interface CastStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStorage(): CastStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null; // armazenamento bloqueado pelo navegador
  }
}

/** A última escolha guardada; ausente, ilegível ou inválida → o padrão. Sempre uma cópia. */
export function loadCast(storage: CastStorage | null = defaultStorage()): Cast {
  let raw: string | null = null;
  try {
    raw = storage?.getItem(CAST_STORAGE_KEY) ?? null;
  } catch {
    raw = null;
  }
  if (raw === null) return { ...DEFAULT_CAST };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { ...DEFAULT_CAST };
  }
  return parseCast(value) ?? { ...DEFAULT_CAST };
}

/** Guarda a escolha (falha do armazenamento é ignorada: a escolha só não fica lembrada). */
export function saveCast(cast: Cast, storage: CastStorage | null = defaultStorage()): void {
  try {
    storage?.setItem(CAST_STORAGE_KEY, JSON.stringify({ interviewer: cast.interviewer, coach: cast.coach }));
  } catch {
    // sem espaço ou bloqueado
  }
}

/**
 * Põe `avatarId` no papel `role`. Se ele estava no outro papel, os dois trocam de lugar (com dois
 * avatares, escolher quem entrevista faz do outro o coach); senão o outro papel fica como estava.
 */
export function assignRole(cast: Cast, role: CastRole, avatarId: AvatarId): Cast {
  const other: CastRole = role === 'interviewer' ? 'coach' : 'interviewer';
  if (cast[role] === avatarId) return { ...cast };
  const next = { ...cast, [role]: avatarId } as Cast;
  if (next[other] === avatarId) next[other] = cast[role];
  return next;
}

/** Palavras com o gênero de um avatar, para os textos da interface (pt-BR). */
export interface GenderWords {
  /** "a" ou "o" (antes do nome: "a Angela", "o Michael"). */
  article: 'a' | 'o';
  /** "sua" ou "seu" (antes de "coach"). */
  possessive: 'sua' | 'seu';
  /** "Entrevistadora" ou "Entrevistador". */
  interviewerTitle: 'Entrevistadora' | 'Entrevistador';
  /** "entrevistadora" ou "entrevistador". */
  interviewerNoun: 'entrevistadora' | 'entrevistador';
}

export function genderWords(avatarId: AvatarId): GenderWords {
  const female = AVATARS[avatarId].gender === 'female';
  return female
    ? { article: 'a', possessive: 'sua', interviewerTitle: 'Entrevistadora', interviewerNoun: 'entrevistadora' }
    : { article: 'o', possessive: 'seu', interviewerTitle: 'Entrevistador', interviewerNoun: 'entrevistador' };
}

/** Primeira letra maiúscula (começo de frase: "A Angela", "O Michael"). */
export function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
