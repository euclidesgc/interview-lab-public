// Corrige a duração de um WebM do MediaRecorder sem ffmpeg e sem dependência (Fase 6).
//
// O MediaRecorder do Chromium grava em "modo ao vivo": o Segment tem tamanho desconhecido
// (0x01FFFFFFFFFFFFFF) e o Info não tem Duration. Sem Duration o <video> mostra duração infinita e
// não deixa buscar (seek). Este módulo:
//   1. percorre os cabeçalhos dos elementos EBML com leituras posicionais (nunca carrega o arquivo
//      inteiro): EBML > Segment > Info / Tracks / Cluster > Timecode / SimpleBlock / BlockGroup;
//   2. calcula a duração pelo maior timecode de bloco (Cluster.Timecode + tempo relativo do bloco),
//      mais o intervalo do último quadro daquela trilha;
//   3. insere (ou atualiza) Info > Duration (0x4489, float64, em unidades de TimecodeScale) e
//      corrige o tamanho do Info, mantendo a largura do vint quando cabe;
//   4. reescreve num arquivo temporário (cabeçalho corrigido + cópia do resto em pedaços de 1 MB) e
//      troca pelo original com rename. Se o Duration já existe, só sobrescreve os bytes no lugar.
//
// Diante de algo inesperado (SeekHead, que teria posições a corrigir; Info de tamanho desconhecido;
// arquivo que não começa com EBML) o arquivo fica intacto e o resultado diz por quê.
// Dá para testar com `node` direto (tipos apagáveis, sem enum).

import { closeSync, fstatSync, openSync, readSync, renameSync, rmSync, writeSync } from 'node:fs';

const ID = {
  EBML: 0x1a45dfa3,
  Segment: 0x18538067,
  SeekHead: 0x114d9b74,
  Info: 0x1549a966,
  TimecodeScale: 0x2ad7b1,
  Duration: 0x4489,
  Tracks: 0x1654ae6b,
  Cluster: 0x1f43b675,
  Cues: 0x1c53bb6b,
  Tags: 0x1254c367,
  Chapters: 0x1043a770,
  Attachments: 0x1941a469,
  Void: 0xec,
  Timecode: 0xe7,
  SimpleBlock: 0xa3,
  BlockGroup: 0xa0,
  Block: 0xa1,
} as const;

/** Filhos diretos do Segment: marcam o fim de um Cluster de tamanho desconhecido. */
const LEVEL1 = new Set<number>([
  ID.SeekHead,
  ID.Info,
  ID.Tracks,
  ID.Cluster,
  ID.Cues,
  ID.Tags,
  ID.Chapters,
  ID.Attachments,
]);

interface Header {
  id: number;
  /** null = tamanho desconhecido (todos os bits 1). */
  size: number | null;
  /** Bytes do ID + do vint de tamanho. */
  headerLen: number;
  /** Largura do vint de tamanho. */
  sizeLen: number;
  /** Onde começam os dados do elemento. */
  dataStart: number;
}

class Reader {
  readonly fd: number;
  readonly size: number;
  constructor(fd: number) {
    this.fd = fd;
    this.size = fstatSync(fd).size;
  }

  read(pos: number, len: number): Buffer {
    const n = Math.max(0, Math.min(len, this.size - pos));
    const buf = Buffer.alloc(n);
    let got = 0;
    while (got < n) {
      const r = readSync(this.fd, buf, got, n - got, pos + got);
      if (r <= 0) break;
      got += r;
    }
    return got === n ? buf : buf.subarray(0, got);
  }

  /** Cabeçalho do elemento em `pos`, ou null se o arquivo acaba antes. */
  header(pos: number): Header | null {
    const b = this.read(pos, 12);
    if (b.length < 2) return null;
    const idLen = vintLength(b[0]);
    if (idLen === 0 || idLen > 4 || b.length < idLen + 1) return null;
    let id = 0;
    for (let i = 0; i < idLen; i++) id = id * 256 + b[i];
    const sizeLen = vintLength(b[idLen]);
    if (sizeLen === 0 || b.length < idLen + sizeLen) return null;
    let size = b[idLen] & (0xff >> sizeLen);
    let allOnes = size === 0xff >> sizeLen;
    for (let i = 1; i < sizeLen; i++) {
      const byte = b[idLen + i];
      size = size * 256 + byte;
      if (byte !== 0xff) allOnes = false;
    }
    return { id, size: allOnes ? null : size, headerLen: idLen + sizeLen, sizeLen, dataStart: pos + idLen + sizeLen };
  }
}

/** Largura de um vint pelo primeiro byte (0 = inválido). */
function vintLength(first: number): number {
  for (let i = 0; i < 8; i++) if (first & (0x80 >> i)) return i + 1;
  return 0;
}

/** Vint de tamanho com largura `width` (1..8); null se não cabe (o valor "todos 1" é reservado). */
function encodeSize(value: number, width: number): Buffer | null {
  if (width < 1 || width > 8) return null;
  const max = 2 ** (7 * width) - 2;
  if (value > max) return null;
  const out = Buffer.alloc(width);
  let v = value;
  for (let i = width - 1; i >= 0; i--) {
    out[i] = v % 256;
    v = Math.floor(v / 256);
  }
  out[0] |= 0x80 >> (width - 1);
  return out;
}

function encodeId(id: number): Buffer {
  const bytes: number[] = [];
  let v = id;
  while (v > 0) {
    bytes.unshift(v & 0xff);
    v = Math.floor(v / 256);
  }
  return Buffer.from(bytes);
}

function readUint(b: Buffer): number {
  let v = 0;
  for (const byte of b) v = v * 256 + byte;
  return v;
}

export interface WebmScan {
  /** Início dos dados do Segment. */
  segmentDataStart: number;
  segmentSizeKnown: boolean;
  info: { start: number; headerLen: number; sizeLen: number; size: number } | null;
  /** Nanossegundos por unidade de timecode (padrão do Matroska: 1 000 000 = 1 ms). */
  timecodeScale: number;
  /** Duration que já existe no Info: posição dos dados e largura (4 ou 8). */
  duration: { dataStart: number; width: number; value: number } | null;
  hasSeekHead: boolean;
  hasCues: boolean;
  clusters: number;
  blocks: number;
  /** Maior "timecode do último bloco + intervalo do quadro" entre as trilhas (em unidades de TimecodeScale). */
  endTimecode: number | null;
  /** O arquivo terminou no meio de um elemento (ex.: o app caiu). */
  truncated: boolean;
}

/** Lê a estrutura do WebM (só cabeçalhos e o começo dos blocos). Lança Error se não for EBML/WebM. */
export function scanWebm(file: string): WebmScan {
  const fd = openSync(file, 'r');
  try {
    return scan(new Reader(fd));
  } finally {
    closeSync(fd);
  }
}

function scan(r: Reader): WebmScan {
  const ebml = r.header(0);
  if (!ebml || ebml.id !== ID.EBML || ebml.size === null) throw new Error('não é um arquivo EBML');
  const segPos = ebml.dataStart + ebml.size;
  const seg = r.header(segPos);
  if (!seg || seg.id !== ID.Segment) throw new Error('Segment não encontrado');

  const out: WebmScan = {
    segmentDataStart: seg.dataStart,
    segmentSizeKnown: seg.size !== null,
    info: null,
    timecodeScale: 1_000_000,
    duration: null,
    hasSeekHead: false,
    hasCues: false,
    clusters: 0,
    blocks: 0,
    endTimecode: null,
    truncated: false,
  };
  const segEnd = seg.size === null ? r.size : Math.min(r.size, seg.dataStart + seg.size);
  const last = new Map<number, { tc: number; delta: number }>();
  let maxTc = -Infinity;
  let maxTrack = -1;

  const noteBlock = (pos: number, end: number, clusterTc: number) => {
    // Bloco: número da trilha (vint) + timecode relativo (int16 big-endian) + flags.
    const b = r.read(pos, Math.min(12, end - pos));
    const len = b.length ? vintLength(b[0]) : 0;
    if (len === 0 || b.length < len + 2) return;
    let track = b[0] & (0xff >> len);
    for (let i = 1; i < len; i++) track = track * 256 + b[i];
    const tc = clusterTc + b.readInt16BE(len);
    out.blocks++;
    const prev = last.get(track);
    last.set(track, { tc, delta: prev && tc > prev.tc ? tc - prev.tc : (prev?.delta ?? 0) });
    if (tc >= maxTc) {
      maxTc = tc;
      maxTrack = track;
    }
  };

  let pos = seg.dataStart;
  while (pos < segEnd) {
    const h = r.header(pos);
    if (!h) {
      out.truncated = pos < r.size;
      break;
    }
    if (h.id === ID.Cluster) {
      out.clusters++;
      const end = h.size === null ? segEnd : Math.min(segEnd, h.dataStart + h.size);
      if (h.size !== null && h.dataStart + h.size > r.size) out.truncated = true;
      let clusterTc = 0;
      let p = h.dataStart;
      while (p < end) {
        const c = r.header(p);
        if (!c) {
          out.truncated = p < r.size;
          p = r.size;
          break;
        }
        // Cluster de tamanho desconhecido acaba no próximo elemento de nível 1.
        if (h.size === null && LEVEL1.has(c.id)) break;
        if (c.size === null) {
          // Filho de tamanho desconhecido num cluster: não dá para continuar com segurança.
          p = r.size;
          break;
        }
        const cEnd = c.dataStart + c.size;
        if (cEnd > r.size) out.truncated = true;
        if (c.id === ID.Timecode) clusterTc = readUint(r.read(c.dataStart, Math.min(8, c.size)));
        else if (c.id === ID.SimpleBlock) noteBlock(c.dataStart, Math.min(cEnd, r.size), clusterTc);
        else if (c.id === ID.BlockGroup) {
          let q = c.dataStart;
          const gEnd = Math.min(cEnd, r.size);
          while (q < gEnd) {
            const g = r.header(q);
            if (!g || g.size === null) break;
            if (g.id === ID.Block) noteBlock(g.dataStart, Math.min(g.dataStart + g.size, r.size), clusterTc);
            q = g.dataStart + g.size;
          }
        }
        p = cEnd;
      }
      pos = p;
      continue;
    }
    if (h.size === null) break; // outro elemento de tamanho desconhecido: para aqui
    if (h.id === ID.SeekHead) out.hasSeekHead = true;
    if (h.id === ID.Cues) out.hasCues = true;
    if (h.id === ID.Info) {
      out.info = { start: pos, headerLen: h.headerLen, sizeLen: h.sizeLen, size: h.size };
      let p = h.dataStart;
      const end = Math.min(r.size, h.dataStart + h.size);
      while (p < end) {
        const c = r.header(p);
        if (!c || c.size === null) break;
        if (c.id === ID.TimecodeScale) out.timecodeScale = readUint(r.read(c.dataStart, Math.min(8, c.size))) || 1_000_000;
        if (c.id === ID.Duration && (c.size === 4 || c.size === 8)) {
          const b = r.read(c.dataStart, c.size);
          out.duration = { dataStart: c.dataStart, width: c.size, value: c.size === 8 ? b.readDoubleBE(0) : b.readFloatBE(0) };
        }
        p = c.dataStart + c.size;
      }
    }
    if (h.dataStart + h.size > r.size) {
      out.truncated = true;
      break;
    }
    pos = h.dataStart + h.size;
  }

  // Fim = o maior "último bloco + intervalo do quadro" entre as trilhas (áudio e vídeo).
  if (maxTrack >= 0) out.endTimecode = Math.max(maxTc, ...[...last.values()].map((t) => t.tc + t.delta));
  return out;
}

export interface PatchResult {
  /** O arquivo agora tem Duration (seek funciona no <video>). */
  patched: boolean;
  /** Duração gravada no arquivo, em ms (null se não deu para corrigir). */
  durationMs: number | null;
  /** De onde veio a duração: dos blocos do arquivo ou do valor medido na interface. */
  source: 'blocks' | 'fallback' | null;
  /** Motivo, quando não corrigiu. */
  reason?: string;
  scan?: WebmScan;
}

/**
 * Insere/atualiza o Duration do WebM. `fallbackMs` (medido na interface) só vale se o arquivo não
 * tiver nenhum bloco legível. Síncrono de propósito: também roda no desligamento do servidor, onde
 * não dá para esperar promessas. Cópia em pedaços de 1 MB (nunca o arquivo inteiro).
 */
export function patchWebmDuration(file: string, fallbackMs?: number | null): PatchResult {
  let s: WebmScan;
  try {
    s = scanWebm(file);
  } catch (e) {
    return { patched: false, durationMs: null, source: null, reason: (e as Error).message };
  }
  if (!s.info) return { patched: false, durationMs: null, source: null, reason: 'Info não encontrado', scan: s };
  if (s.hasSeekHead && !s.duration)
    return { patched: false, durationMs: null, source: null, reason: 'SeekHead presente (posições teriam de ser corrigidas)', scan: s };

  const msPerUnit = s.timecodeScale / 1_000_000;
  let units: number;
  let source: 'blocks' | 'fallback';
  if (s.endTimecode !== null && s.endTimecode > 0) {
    units = s.endTimecode;
    source = 'blocks';
  } else if (fallbackMs && fallbackMs > 0) {
    units = fallbackMs / msPerUnit;
    source = 'fallback';
  } else {
    return { patched: false, durationMs: null, source: null, reason: 'sem blocos nem duração medida', scan: s };
  }
  const durationMs = Math.round(units * msPerUnit);

  // Já tem Duration: sobrescreve no lugar.
  if (s.duration) {
    const b = Buffer.alloc(s.duration.width);
    if (s.duration.width === 8) b.writeDoubleBE(units, 0);
    else b.writeFloatBE(units, 0);
    const fd = openSync(file, 'r+');
    try {
      writeSync(fd, b, 0, b.length, s.duration.dataStart);
    } finally {
      closeSync(fd);
    }
    return { patched: true, durationMs, source, scan: s };
  }

  // Monta o Info novo: os filhos originais + Duration (float64) no fim.
  const info = s.info;
  const fd = openSync(file, 'r');
  const tmp = `${file}.tmp`;
  let out = -1;
  try {
    const r = new Reader(fd);
    const children = r.read(info.start + info.headerLen, info.size);
    if (children.length !== info.size) throw new Error('Info cortado');
    const dur = Buffer.alloc(11);
    encodeId(ID.Duration).copy(dur, 0);
    dur[2] = 0x88; // tamanho 8
    dur.writeDoubleBE(units, 3);
    const newSize = info.size + dur.length;
    const sizeVint = encodeSize(newSize, info.sizeLen) ?? encodeSize(newSize, info.sizeLen + 1);
    if (!sizeVint) throw new Error('tamanho do Info não cabe');
    const infoHeader = Buffer.concat([encodeId(ID.Info), sizeVint]);
    const head = r.read(0, info.start); // EBML + cabeçalho do Segment (+ o que vier antes do Info)
    const restStart = info.start + info.headerLen + info.size;

    out = openSync(tmp, 'w');
    for (const part of [head, infoHeader, children, dur]) writeSync(out, part);
    const chunk = Buffer.alloc(1 << 20);
    let p = restStart;
    while (p < r.size) {
      const n = readSync(fd, chunk, 0, chunk.length, p);
      if (n <= 0) break;
      writeSync(out, chunk, 0, n);
      p += n;
    }
    closeSync(out);
    out = -1;
    renameSync(tmp, file); // o original ainda aberto para leitura; o finally fecha uma vez só
    return { patched: true, durationMs, source, scan: s };
  } catch (e) {
    if (out >= 0) closeSync(out);
    rmSync(tmp, { force: true });
    return { patched: false, durationMs: null, source: null, reason: (e as Error).message, scan: s };
  } finally {
    closeSync(fd);
  }
}
