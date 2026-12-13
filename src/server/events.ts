// Stream de eventos por usuário (`GET /api/events`).
//
// NDJSON por fetch streaming (um JSON por linha), para funcionar com o cabeçalho Authorization (o
// EventSource não manda cabeçalhos). Cada aba aberta é um stream; todos os streams do usuário recebem
// os mesmos eventos. Batimento a cada ~20 s para proxies não fecharem a conexão parada.

import type { ServerResponse } from 'node:http';
import type { ConnectorStatus, InterviewEvent, RecordingInfo } from '../shared/types';

export type ServerEvent =
  | { type: 'hello'; at: string }
  | { type: 'ping'; at: string }
  | { type: 'interview'; event: InterviewEvent }
  | { type: 'connector'; status: ConnectorStatus }
  | { type: 'recording'; info: RecordingInfo }
  /** O login deixou de valer no meio do stream (sessão encerrada, conta desativada): a interface volta para a tela de login. */
  | { type: 'auth'; code: string; message: string };

const HEARTBEAT_MS = 20_000;
const MAX_STREAMS_PER_USER = 8;

export class EventHub {
  private streams = new Map<string, Set<ServerResponse>>();
  private timer: NodeJS.Timeout;
  private idleHooks: ((userId: string) => void)[] = [];

  constructor() {
    this.timer = setInterval(() => this.broadcastAll({ type: 'ping', at: new Date().toISOString() }), HEARTBEAT_MS);
    this.timer.unref();
  }

  /** Chamado quando o último stream de um usuário fecha (a gravação usa como sinal de que a aba sumiu). */
  onIdle(cb: (userId: string) => void) {
    this.idleHooks.push(cb);
  }

  /** Abre um stream (a resposta já tem os cabeçalhos básicos). */
  open(userId: string, res: ServerResponse, initial: ServerEvent[] = []) {
    let set = this.streams.get(userId);
    if (!set) {
      set = new Set();
      this.streams.set(userId, set);
    }
    // Abas demais (ou reconexões que não fecharam): a mais antiga sai.
    if (set.size >= MAX_STREAMS_PER_USER) {
      const oldest = set.values().next().value;
      if (oldest) {
        set.delete(oldest);
        oldest.end();
      }
    }
    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
      Connection: 'keep-alive',
    });
    res.socket?.setNoDelay(true);
    set.add(res);
    const s = set;
    res.on('close', () => {
      s.delete(res);
      if (!s.size && this.streams.get(userId) === s) {
        this.streams.delete(userId);
        for (const cb of this.idleHooks) cb(userId);
      }
    });
    this.write(res, { type: 'hello', at: new Date().toISOString() });
    for (const ev of initial) this.write(res, ev);
  }

  publish(userId: string, ev: ServerEvent) {
    const set = this.streams.get(userId);
    if (!set) return;
    for (const res of set) this.write(res, ev);
  }

  /** Manda um último evento só para este stream e fecha (ex.: o login deixou de valer). */
  kick(res: ServerResponse, ev: ServerEvent) {
    this.write(res, ev);
    res.end();
  }

  hasListeners(userId: string): boolean {
    return (this.streams.get(userId)?.size ?? 0) > 0;
  }

  closeAll() {
    clearInterval(this.timer);
    for (const set of this.streams.values()) for (const res of set) res.end();
    this.streams.clear();
  }

  private broadcastAll(ev: ServerEvent) {
    for (const set of this.streams.values()) for (const res of set) this.write(res, ev);
  }

  private write(res: ServerResponse, ev: ServerEvent) {
    if (res.writableEnded || res.destroyed) return;
    res.write(`${JSON.stringify(ev)}\n`);
  }
}
