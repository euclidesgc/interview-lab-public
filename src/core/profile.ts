// Perfil do aluno: validação e normalização. A versão web guarda o perfil por usuário
// (src/server/storage.ts); aqui só a regra do formato.
//
// O perfil é PESSOAL. Nada daqui vai para o console: nem o conteúdo, nem trechos dele em
// mensagens de erro.
//
// Histórias STAR (`stories`, o CandidateCard): até 4. O campo antigo `projeto_star` é lido como a
// 1ª história quando o perfil ainda não tem `stories` (migração na leitura, nos dois armazenamentos;
// a próxima gravação já sai no formato novo). O texto vai para a abertura da chamada dentro de
// <app>…</app>, então as marcas do protocolo são tiradas aqui (stripProtocolTags).

import { stripProtocolTags } from '../shared/studentDocuments.ts';
import type { CandidateCard, StarStory, StudentProfile } from '../shared/types';

const MAX_TEXT = 600;
const MAX_STACK = 30;
export const MAX_STORIES = 4;
const STORY_ID_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

function text(value: unknown, field: string, max = MAX_TEXT): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'number') value = String(value);
  if (typeof value !== 'string') throw new Error(`Campo "${field}" deve ser texto.`);
  const v = stripProtocolTags(value).trim();
  if (v.length > max) throw new Error(`Campo "${field}" passou de ${max} caracteres.`);
  return v;
}

function object(value: unknown, field: string): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error(`Campo "${field}" tem formato inválido.`);
  return value as Record<string, unknown>;
}

const storyIsEmpty = (s: StarStory) => !s.title && !s.S && !s.T && !s.A && !s.R;

/** As histórias, já validadas; histórias vazias saem; ids repetidos ou ausentes viram `story-N`. */
function stories(d: Record<string, unknown>): StarStory[] {
  let raw: unknown[];
  if (d.stories !== undefined && d.stories !== null) {
    if (!Array.isArray(d.stories)) throw new Error('Campo "stories" deve ser uma lista.');
    raw = d.stories;
  } else {
    // Perfil antigo: o projeto_star vira a 1ª história.
    const star = object(d.projeto_star, 'projeto_star');
    raw = [{ id: 'story-1', title: '', S: star.situacao, T: star.tarefa, A: star.acao, R: star.resultado }];
  }
  const out: StarStory[] = [];
  raw.forEach((item, i) => {
    const s = object(item, `stories[${i}]`);
    const story: StarStory = {
      id: typeof s.id === 'string' ? s.id.trim() : '',
      title: text(s.title, `stories[${i}].title`, 120),
      S: text(s.S, `stories[${i}].S`),
      T: text(s.T, `stories[${i}].T`),
      A: text(s.A, `stories[${i}].A`),
      R: text(s.R, `stories[${i}].R`),
    };
    if (!storyIsEmpty(story)) out.push(story);
  });
  if (out.length > MAX_STORIES) throw new Error(`O perfil pode ter no máximo ${MAX_STORIES} histórias.`);
  const used = new Set<string>();
  for (const s of out) {
    if (!STORY_ID_RE.test(s.id) || s.id.length > 40 || used.has(s.id)) {
      let n = 1;
      while (used.has(`story-${n}`) || out.some((o) => o !== s && o.id === `story-${n}`)) n++;
      s.id = `story-${n}`;
    }
    used.add(s.id);
  }
  return out;
}

/** Confere e normaliza o perfil. Lança Error com mensagem pt-BR (sem repetir os dados). */
export function validateProfile(data: unknown): StudentProfile {
  const d = object(data, 'perfil');

  let anos = d.anos_experiencia ?? 0;
  if (typeof anos === 'string' && anos.trim() !== '') anos = Number(anos.replace(',', '.'));
  if (anos === '') anos = 0;
  if (typeof anos !== 'number' || !Number.isFinite(anos) || anos < 0 || anos > 60) {
    throw new Error('Anos de experiência deve ser um número entre 0 e 60.');
  }

  const rawStack = d.stack ?? [];
  if (!Array.isArray(rawStack)) throw new Error('Campo "stack" deve ser uma lista.');
  if (rawStack.length > MAX_STACK) throw new Error(`A stack pode ter no máximo ${MAX_STACK} itens.`);
  const stack = rawStack.map((s, i) => text(s, `stack[${i}]`, 60)).filter(Boolean);

  const log = object(d.logistica, 'logistica');

  return {
    nome: text(d.nome, 'nome', 120),
    cargo: text(d.cargo, 'cargo', 120),
    perfil_tecnico: text(d.perfil_tecnico, 'perfil_tecnico', 60),
    anos_experiencia: Math.round(anos * 10) / 10,
    stack,
    situacao_atual: text(d.situacao_atual, 'situacao_atual'),
    stories: stories(d),
    logistica: {
      inicio: text(log.inicio, 'logistica.inicio', 120),
      faixa_salarial_usd_mes: text(log.faixa_salarial_usd_mes, 'logistica.faixa_salarial_usd_mes', 120),
      contractor_b2b: text(log.contractor_b2b, 'logistica.contractor_b2b', 200),
      fuso: text(log.fuso, 'logistica.fuso', 60),
    },
  };
}

/** true quando o aluno não preencheu nada que sirva para a entrevista. */
export function isProfileEmpty(p: StudentProfile): boolean {
  const values = [
    p.nome, p.cargo, p.perfil_tecnico, p.situacao_atual, ...p.stack,
    p.logistica.inicio, p.logistica.faixa_salarial_usd_mes, p.logistica.contractor_b2b,
  ];
  return p.anos_experiencia === 0 && p.stories.length === 0 && values.every((v) => !v);
}

/** O cartão curto do candidato (plano, seção 3.3), tirado do perfil. */
export function candidateCardOf(p: StudentProfile): CandidateCard {
  const headline = [p.cargo, p.perfil_tecnico].filter(Boolean).join(' · ');
  const logistics: CandidateCard['logistics'] = {};
  if (p.logistica.inicio) logistics.availability = p.logistica.inicio;
  if (p.logistica.fuso) logistics.location = p.logistica.fuso;
  return {
    headline,
    ...(p.anos_experiencia ? { yearsExperience: p.anos_experiencia } : {}),
    stack: [...p.stack],
    stories: p.stories.map((s) => ({ ...s })),
    logistics,
  };
}
