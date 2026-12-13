// Budget per theme in a multi-theme call (plan, sections 5.3 and 7).
//
// The call is split in parts (`ContextSegment`, from src/core/interview/context.ts): one per theme and
// a closing part at the end. Each part gets a share of the student turns (proportional to its minutes)
// and its minutes of wall time. The engine asks the tracker, before each student message, which <app>
// notices go with it:
//
// - THEME_CHANGED: the agent's `block_id` moved into another part. Goes with the next student message,
//   independent of the block packs (a resume that already took the new pack does not swallow it).
// - THEME_TIME_UP: the current part spent its turns or its minutes, and there is a part after it. Once
//   per part. It names the first block of the next part, so the agent knows where to go.
//
// With one part (a single theme) the tracker says nothing: the call works as before S7.
// Pure module: the clock is injected.

import type { SessionTheme } from '../../shared/types';
import { CLOSING_SEGMENT, type ContextSegment } from './context.ts';

/** Turns the closing part keeps at least (the candidate's question and the goodbye). */
const MIN_PART_TURNS = 2;

/** Each part's share of `maxStudentTurns`, proportional to its minutes (at least `MIN_PART_TURNS`). */
export function turnBudgets(segments: readonly ContextSegment[], maxStudentTurns: number): number[] {
  if (segments.length === 1) return [maxStudentTurns];
  const total = segments.reduce((n, s) => n + Math.max(1, s.minutes), 0);
  return segments.map((s) => Math.max(MIN_PART_TURNS, Math.floor((maxStudentTurns * Math.max(1, s.minutes)) / total)));
}

/** The parts as the interface sees them. */
export function sessionThemes(segments: readonly ContextSegment[], maxStudentTurns: number): SessionTheme[] {
  const budgets = turnBudgets(segments, maxStudentTurns);
  return segments.map((s, i) => ({ key: s.key, themeId: s.themeId, title: s.title, minutes: s.minutes, turnBudget: budgets[i] }));
}

export interface ThemeNotice {
  kind: 'changed' | 'time_up';
  /** The part it is about (for the log: ids only). */
  key: string;
  text: string;
}

export class ThemeTracker {
  private readonly budgets: number[];
  /** Part the agent is in (index), from its last `block_id`. */
  private current = 0;
  /** Part the agent was last told about (the first part needs no notice: the plan starts there). */
  private announced = 0;
  private turnsInPart = 0;
  /** When the agent entered the current part (null until its first reply: joining can take minutes). */
  private partStartedAt: number | null = null;
  private readonly timeUpSent = new Set<number>();
  private readonly segments: readonly ContextSegment[];
  private readonly now: () => number;

  constructor(segments: readonly ContextSegment[], maxStudentTurns: number, now: () => number = Date.now) {
    this.segments = segments;
    this.now = now;
    this.budgets = turnBudgets(segments, maxStudentTurns);
  }

  get multi(): boolean {
    return this.segments.length > 1;
  }

  /** Index of the part a session block id belongs to (-1 if none). */
  partOf(blockId: string | null): number {
    if (!blockId) return -1;
    return this.segments.findIndex((s) => s.blocks.some((b) => b.id === blockId));
  }

  /** The segment key of a block (for `SessionBlock.theme`). */
  keyOf(blockId: string): string | null {
    const i = this.partOf(blockId);
    return i < 0 ? null : this.segments[i].key;
  }

  /** After each agent reply: the block it is in now. A move to another part restarts that part's count. */
  agentBlock(blockId: string | null): void {
    const i = this.partOf(blockId);
    if (this.partStartedAt === null) this.partStartedAt = this.now(); // the opening: the clock starts here
    if (i < 0 || i === this.current) return;
    this.current = i;
    this.turnsInPart = 0;
    this.partStartedAt = this.now();
  }

  /**
   * Before a student message: counts the turn in the current part and returns the notices that go with
   * it. `quiet` (the global "N turns left"/"Time is over" warnings are going): only bookkeeping.
   */
  beforeStudentMessage(quiet = false): ThemeNotice[] {
    if (!this.multi) return [];
    this.turnsInPart++;
    if (quiet) {
      this.announced = this.current;
      return [];
    }
    const out: ThemeNotice[] = [];
    if (this.current !== this.announced) {
      this.announced = this.current;
      out.push({ kind: 'changed', key: this.segments[this.current].key, text: this.changedText(this.current) });
    }
    const next = this.current + 1;
    const spent =
      this.turnsInPart >= this.budgets[this.current] ||
      (this.partStartedAt !== null && this.now() - this.partStartedAt >= this.segments[this.current].minutes * 60_000);
    if (next < this.segments.length && spent && !this.timeUpSent.has(this.current)) {
      this.timeUpSent.add(this.current);
      out.push({ kind: 'time_up', key: this.segments[this.current].key, text: this.timeUpText(this.current, next) });
    }
    return out;
  }

  private changedText(i: number): string {
    const s = this.segments[i];
    const part = `part ${i + 1} of ${this.segments.length}`;
    if (s.key === CLOSING_SEGMENT) {
      return `<app>THEME_CHANGED: you are now in the closing of the interview (${part}). It runs once: after its blocks, say goodbye.</app>`;
    }
    return `<app>THEME_CHANGED: you are now in theme "${s.key}" (${s.title}), ${part}, about ${s.minutes} min / ${this.budgets[i]} candidate turns. Its support packs arrive as you move through its blocks.</app>`;
  }

  private timeUpText(i: number, next: number): string {
    const n = this.segments[next];
    const where = n.key === CLOSING_SEGMENT ? 'the closing' : `theme "${n.key}"`;
    return `<app>THEME_TIME_UP: the time for theme "${this.segments[i].key}" is over. Finish this point in one short sentence and move to ${where}: ask the main question of block "${n.blocks[0].id}".</app>`;
  }
}
