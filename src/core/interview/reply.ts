// Leitura tolerante da resposta do modelo.
//
// Formato pedido: um objeto JSON {"mode","speech","block_id","hidden_notes","end_session"}.
// Na prática pode vir com cercas de código, texto antes/depois, cortado no meio ou fora do
// formato. A ordem de tentativa é:
//   1. JSON inteiro (sem cercas);
//   2. primeiro objeto {...} balanceado que tenha "speech";
//   3. regex no valor de "speech" (para JSON cortado);
//   4. texto puro como fala — mas só se não parecer JSON nem citar hidden_notes. Caso contrário
//      a entrevistadora diz uma frase genérica e o texto bruto fica só no servidor.
// Assim as hidden_notes nunca vazam para a interface.

import type { InterviewMode } from '../../shared/types';

export type ReplyFormat = 'json' | 'recovered' | 'fallback';

export interface ParsedReply {
  mode: InterviewMode;
  speech: string;
  /** Sempre um id válido do roteiro, ou o anterior. */
  blockId: string | null;
  hiddenNotes: string;
  endSession: boolean;
  format: ReplyFormat;
}

export interface ParseContext {
  validBlockIds: string[];
  previousBlockId: string | null;
  previousMode: InterviewMode;
}

/** Fala usada quando a resposta não dá para aproveitar (em inglês: soa natural numa chamada). */
export const GENERIC_SPEECH = 'Sorry, I lost my connection for a second. Could you say that again, please?';

const MAX_SPEECH = 2000;
const MAX_NOTES = 4000;

function stripFences(s: string): string {
  const m = /```(?:json|JSON)?\s*([\s\S]*?)(?:```|$)/.exec(s);
  return m && m[1].trim() ? m[1].trim() : s;
}

/** Objetos {...} balanceados no texto, respeitando strings JSON. */
function* balancedObjects(s: string): Generator<string> {
  for (let start = s.indexOf('{'); start >= 0; start = s.indexOf('{', start + 1)) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < s.length; i++) {
      const c = s[i];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === '{') depth++;
      else if (c === '}' && --depth === 0) {
        yield s.slice(start, i + 1);
        break;
      }
    }
  }
}

function tryObject(s: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(s) as unknown;
    if (v && typeof v === 'object' && !Array.isArray(v) && typeof (v as { speech?: unknown }).speech === 'string') {
      return v as Record<string, unknown>;
    }
  } catch {
    // não é JSON válido
  }
  return null;
}

/** Valor de uma chave string, mesmo com o JSON cortado no meio do valor. */
function stringField(s: string, key: string): string | null {
  const m = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)("?)`).exec(s);
  if (!m) return null;
  let raw = m[1];
  if (raw.endsWith('\\')) raw = raw.slice(0, -1);
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    return raw.replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
}

function cleanSpeech(s: string): string {
  return s
    .replace(/\*\*|__|`/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .trim()
    .slice(0, MAX_SPEECH);
}

function pickMode(v: unknown, ctx: ParseContext): InterviewMode {
  return v === 'interview' || v === 'coach' ? v : ctx.previousMode;
}

function pickBlock(v: unknown, ctx: ParseContext): string | null {
  return typeof v === 'string' && ctx.validBlockIds.includes(v) ? v : ctx.previousBlockId;
}

function fromObject(o: Record<string, unknown>, ctx: ParseContext, format: ReplyFormat): ParsedReply {
  const speech = cleanSpeech(String(o.speech ?? ''));
  return {
    mode: pickMode(o.mode, ctx),
    speech: speech || GENERIC_SPEECH,
    blockId: pickBlock(o.block_id, ctx),
    hiddenNotes: typeof o.hidden_notes === 'string' ? o.hidden_notes.trim().slice(0, MAX_NOTES) : '',
    endSession: o.end_session === true || o.end_session === 'true',
    format,
  };
}

export function parseReply(raw: string, ctx: ParseContext): ParsedReply {
  const text = stripFences(raw.trim());

  // 1 e 2: JSON inteiro ou o primeiro objeto balanceado com "speech".
  const whole = tryObject(text);
  if (whole) return fromObject(whole, ctx, 'json');
  for (const candidate of balancedObjects(text)) {
    const o = tryObject(candidate);
    if (o) return fromObject(o, ctx, 'recovered');
  }

  // 3: JSON cortado ou mal escapado — pega os campos um a um.
  const speech = stringField(text, 'speech');
  if (speech !== null) {
    return fromObject(
      {
        speech,
        mode: stringField(text, 'mode'),
        block_id: stringField(text, 'block_id'),
        hidden_notes: stringField(text, 'hidden_notes') ?? '',
        end_session: /"end_session"\s*:\s*true/.test(text),
      },
      ctx,
      'recovered',
    );
  }

  // 4: texto puro. Se parece JSON ou cita as notas, não mostra nada dele.
  const looksStructured = /[{}]|"\s*:|hidden_notes|end_session|block_id/i.test(text);
  const plain = looksStructured
    ? ''
    : cleanSpeech(text.replace(/^\s*MODE\s*:\s*\w+\s*\n/i, '').split(/\n\s*(?:NOTES?|HIDDEN[_ ]NOTES?)\s*:/i)[0]);
  return {
    mode: ctx.previousMode,
    speech: plain || GENERIC_SPEECH,
    blockId: ctx.previousBlockId,
    hiddenNotes: '',
    endSession: false,
    format: 'fallback',
  };
}
