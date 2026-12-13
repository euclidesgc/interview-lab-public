// Carrega tudo o que a entrevista precisa: roteiro completo, kit de sobrevivência,
// regras gramaticais e o perfil do aluno (se existir). Testável direto no Node.

import { readdirSync, readFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'yaml';
import type { RoteiroResumo, StudentProfile } from '../../shared/types';
import { isProfileEmpty } from '../profile.ts';
import type { EnglishLevelProfile } from '../../shared/levelProfiles.ts';
import type { ContextInput } from './context.ts';

/** Um bloco do roteiro. Só os campos que o motor usa são tipados; o resto vai inteiro para o prompt. */
export interface RoteiroBloco {
  id: string;
  titulo: string;
  pergunta: string;
  [key: string]: unknown;
}

export interface Roteiro {
  id: string;
  titulo: string;
  nivel: string;
  duracao_entrevista_min?: number;
  /** Cargo e tom de quem entrevista. O nome e o avatar vêm do elenco (`Cast`); `nome`/`avatar` antigos são ignorados. */
  entrevistador: { cargo: string; tom?: string; [key: string]: unknown };
  empresa_ficticia: Record<string, unknown> & { nome: string };
  regras_entrevistador: string[];
  regras_coach: unknown;
  blocos: RoteiroBloco[];
  exemplo_referencia?: string;
  [key: string]: unknown;
}

export interface InterviewContent {
  roteiro: Roteiro;
  kit: unknown;
  gramatica: unknown;
  /** null quando o arquivo não existe, está inválido ou vazio: o perfil é desconhecido. */
  profile: StudentProfile | null;
  /** How the interviewer and the coach talk at the student's level. Absent: the default A1 profile. */
  levelProfile?: EnglishLevelProfile;
  /**
   * The session context source (theme, packs, libraries, card). Present: the engine composes the start
   * and the block packs with src/core/interview/context.ts. Absent: the legacy prompt (buildSystemPrompt).
   */
  context?: ContextInput;
}

function readYaml(file: string): unknown {
  return parse(readFileSync(file, 'utf8'));
}

function checkRoteiro(r: unknown, file: string): Roteiro {
  const x = r as Partial<Roteiro> | null;
  const ok =
    x &&
    typeof x.id === 'string' &&
    typeof x.entrevistador?.cargo === 'string' &&
    typeof x.empresa_ficticia?.nome === 'string' &&
    Array.isArray(x.blocos) &&
    x.blocos.length > 0 &&
    x.blocos.every((b) => b && typeof b.id === 'string' && typeof b.pergunta === 'string');
  if (!ok) throw new Error(`Roteiro com formato inválido: ${path.basename(file)}`);
  const roteiro = x as Roteiro;
  if (!Array.isArray(roteiro.regras_entrevistador)) roteiro.regras_entrevistador = [];
  return roteiro;
}

/** Acha o roteiro pelo campo `id` do YAML (nunca usa o id como caminho de arquivo). */
export function loadRoteiro(contentDir: string, roteiroId: string): Roteiro {
  const dir = path.join(contentDir, 'roteiros');
  for (const f of readdirSync(dir).filter((n) => n.endsWith('.yaml'))) {
    const file = path.join(dir, f);
    const data = readYaml(file) as { id?: unknown } | null;
    if (data?.id === roteiroId) return checkRoteiro(data, file);
  }
  throw new Error('Roteiro não encontrado.');
}

/** Roteiro, kit e gramática do disco, com o perfil já lido (a versão web guarda o perfil por usuário). */
export function loadInterviewContentWith(
  contentDir: string,
  roteiroId: string,
  profile: StudentProfile | null,
): InterviewContent {
  const roteiro = loadRoteiro(contentDir, roteiroId);
  const kit = readYaml(path.join(contentDir, 'shared', 'kit-sobrevivencia.yaml'));
  const gramatica = readYaml(path.join(contentDir, 'shared', 'regras-gramaticais.yaml'));
  return { roteiro, kit, gramatica, profile: profile && !isProfileEmpty(profile) ? profile : null };
}

/** Resumo dos roteiros para a tela inicial. */
export async function listRoteiros(contentDir: string): Promise<RoteiroResumo[]> {
  const dir = path.join(contentDir, 'roteiros');
  const files = (await readdir(dir)).filter((f) => f.endsWith('.yaml'));
  const roteiros = await Promise.all(
    files.map(async (f) => parse(await readFile(path.join(dir, f), 'utf8')) as RoteiroResumo),
  );
  return roteiros.map((r) => ({
    id: r.id,
    titulo: r.titulo,
    descricao: r.descricao,
    nivel: r.nivel,
    duracao_entrevista_min: r.duracao_entrevista_min,
    entrevistador: { cargo: r.entrevistador.cargo },
    empresa_ficticia: r.empresa_ficticia,
  }));
}
