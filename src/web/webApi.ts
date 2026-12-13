// InterviewLabApi da versão web: fetch para a API do servidor + um stream de eventos por usuário.
//
// O renderer React (src/renderer) fala só com `window.api`.
// - Voz: o PCM vai e volta em binário. transcribe manda float32 little-endian mono 16 kHz; speak
//   recebe Int16 little-endian (cabeçalhos X-Sample-Rate e X-Synth-Ms) e converte para float.
// - Gravação: os pedaços, os tempos e o `stop` vão numa fila só, em ordem (o recorder.ts chama sem
//   esperar), com uma nova tentativa em falha de rede; o `stop` leva quantos pedaços foram mandados.
//   Um pedaço recusado com 409 `limite_video` (o vídeo passou do limite de duração da chamada) não é
//   erro: os pedaços seguintes dessa gravação nem são mandados e o gravador é avisado (`onVideoLimit`).

import type {
  AvatarModel,
  ConnectorStatus,
  ConnectorTokenResult,
  InterviewEvent,
  InterviewLabApi,
  LevelProfileEntry,
  RecordingCue,
  RecordingInfo,
  SessionReport,
  SessionSummary,
  StudentDocument,
  SystemSettings,
  UserSettings,
  VoiceAudio,
  VoiceTranscript,
} from '../shared/types';
import type { WebAuth } from './auth';
import { themeAdminApi } from './themeAdminApi';
import { contentImportsApi } from './contentImportsApi';
import { jobTargetsApi } from './jobTargetsApi';

type ServerEvent =
  | { type: 'hello' | 'ping'; at: string }
  | { type: 'interview'; event: InterviewEvent }
  | { type: 'connector'; status: ConnectorStatus }
  | { type: 'recording'; info: RecordingInfo }
  | { type: 'auth'; code: string; message: string };

class Emitter<A extends unknown[]> {
  private set = new Set<(...args: A) => void>();
  on(cb: (...args: A) => void): () => void {
    this.set.add(cb);
    return () => this.set.delete(cb);
  }
  emit(...args: A) {
    for (const cb of this.set) {
      try {
        cb(...args);
      } catch (e) {
        console.error(e);
      }
    }
  }
}

/** Código do 409 de um pedaço recusado porque o vídeo passou do limite de duração (src/server/recording.ts). */
const VIDEO_LIMIT_CODE = 'limite_video';

/** Sem nenhum dado (nem batimento) por este tempo, a conexão é refeita. */
const STALL_MS = 45_000;

export function createWebApi(auth: WebAuth): { api: InterviewLabApi; startEvents(): void } {
  const interviewEvents = new Emitter<[InterviewEvent]>();
  const connectorEvents = new Emitter<[ConnectorStatus]>();
  const reconnects = new Emitter<[]>();
  const recordingEvents = new Emitter<[RecordingInfo]>();
  const videoLimitEvents = new Emitter<[string]>();

  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    let r: Response;
    try {
      r = await fetch(path, {
        method,
        headers: {
          ...auth.headers(),
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new Error('Sem conexão com o servidor do Interview Lab.');
    }
    // Sessão encerrada (401) leva ao login; conta sem cadastro (403 `sem_acesso`), à tela de sem acesso.
    await auth.check(r);
    const data = (await r.json().catch(() => null)) as { error?: string; code?: string } | null;
    // The error code (e.g. `sem_cv`) rides on the Error so a screen can react to it.
    if (!r.ok) throw Object.assign(new Error(data?.error ?? `O servidor respondeu ${r.status}.`), data?.code ? { code: data.code } : {});
    return data as T;
  }

  // --- stream de eventos --------------------------------------------------------
  let started = false;
  function startEvents() {
    if (started) return;
    started = true;
    let attempt = 0;
    let first = true;
    const loop = async () => {
      for (;;) {
        // A página está indo ao login (ou recarregando): não reconecta.
        if (auth.leaving) return;
        const ctrl = new AbortController();
        let stall = window.setTimeout(() => ctrl.abort(), STALL_MS);
        const bump = () => {
          window.clearTimeout(stall);
          stall = window.setTimeout(() => ctrl.abort(), STALL_MS);
        };
        try {
          const r = await fetch('/api/events', { headers: auth.headers(), signal: ctrl.signal });
          await auth.check(r);
          if (r.ok && r.body) {
            attempt = 0;
            if (!first) reconnects.emit();
            first = false;
            const reader = r.body.getReader();
            const dec = new TextDecoder();
            let buf = '';
            for (;;) {
              const { value, done } = await reader.read();
              if (done) break;
              bump();
              buf += dec.decode(value, { stream: true });
              let nl: number;
              while ((nl = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, nl).trim();
                buf = buf.slice(nl + 1);
                if (!line) continue;
                let ev: ServerEvent;
                try {
                  ev = JSON.parse(line) as ServerEvent;
                } catch {
                  continue;
                }
                if (ev.type === 'interview') interviewEvents.emit(ev.event);
                else if (ev.type === 'connector') connectorEvents.emit(ev.status);
                else if (ev.type === 'recording') recordingEvents.emit(ev.info);
                else if (ev.type === 'auth') {
                  // O servidor encerrou o stream: a sessão acabou no login central (vai ao login) ou a
                  // conta deixou de ter acesso (tela de sem acesso).
                  auth.lost(ev.code);
                }
              }
            }
          }
        } catch {
          // caiu ou travou: tenta de novo
        } finally {
          window.clearTimeout(stall);
          ctrl.abort();
        }
        first = false;
        attempt++;
        await new Promise((res) => setTimeout(res, Math.min(15_000, 500 * 2 ** Math.min(attempt, 5))));
      }
    };
    void loop();
  }

  /** fetch com o login (cookie, ou `Bearer dev` em desenvolvimento). Lança Error pt-BR em falha de rede. */
  async function authed(path: string, init: RequestInit = {}): Promise<Response> {
    let r: Response;
    try {
      r = await fetch(path, { ...init, headers: { ...(init.headers ?? {}), ...auth.headers() } });
    } catch {
      throw new Error('Sem conexão com o servidor do Interview Lab.');
    }
    await auth.check(r);
    return r;
  }

  async function failure(r: Response): Promise<Error> {
    const data = (await r.json().catch(() => null)) as { error?: string } | null;
    return new Error(data?.error ?? `O servidor respondeu ${r.status}.`);
  }

  // --- gravação: uma fila só, em ordem ------------------------------------------
  let recQueue: Promise<void> = Promise.resolve();
  const chunkCount = new Map<string, number>();
  /** Gravações cujo vídeo o servidor fechou no limite de duração: os pedaços delas não são mais mandados. */
  const videoClosed = new Set<string>();
  /** Tenta de novo uma vez em falha de rede ou 502/503/504. `send` devolve null se não havia o que mandar. */
  async function sendWithRetry(what: string, send: () => Promise<Response | null>) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const r = await send();
        if (!r || r.ok) return;
        if (attempt === 0 && r.status >= 502 && r.status <= 504) continue;
        console.warn(`[gravação] ${what}: ${(await failure(r)).message}`);
        return;
      } catch (e) {
        if (attempt === 1) console.warn(`[gravação] ${what}: ${(e as Error).message}`);
      }
      await new Promise((res) => setTimeout(res, 500));
    }
  }
  function recEnqueue(what: string, send: () => Promise<Response | null>) {
    recQueue = recQueue.then(() => sendWithRetry(what, send)).catch(() => {});
  }
  const postJson = (path: string, body: unknown) => () =>
    authed(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const recordingInfo = () => call<RecordingInfo | null>('GET', '/api/recording/info');
  // O stream voltou: um estado da gravação pode ter se perdido.
  reconnects.on(() => {
    void recordingInfo()
      .then((i) => i && recordingEvents.emit(i))
      .catch(() => {});
  });

  const api: InterviewLabApi = {
    listRoteiros: () => call('GET', '/api/roteiros'),
    lobbyOptions: () => call('GET', '/api/lobby'),
    interview: {
      start: (req) => call('POST', '/api/interview/start', req),
      send: async (sessionId, text) => {
        await call('POST', '/api/interview/send', { sessionId, text });
      },
      end: async (sessionId) => {
        await call('POST', '/api/interview/end', { sessionId });
      },
      current: () => call('GET', '/api/interview/current'),
      onEvent: (cb) => interviewEvents.on(cb),
    },
    voice: {
      warmup: () => call('POST', '/api/voice/warmup'),
      status: () => call('GET', '/api/voice/status'),
      phonemes: async (text) => (await call<{ chunks: string[] }>('POST', '/api/voice/phonemes', { text })).chunks,
      reportCapabilities: async (report) => {
        await call('POST', '/api/voice/capabilities', report);
      },
      sttPrompt: (opts) => call('GET', `/api/voice/stt-prompt${opts?.sessionId ? `?sessionId=${encodeURIComponent(opts.sessionId)}` : ''}`),
      reportSttTurn: async (report) => {
        await call('POST', '/api/voice/stt-turn', report);
      },
      transcribe: async (audio, opts): Promise<VoiceTranscript> => {
        const q = opts?.sessionId ? `?sessionId=${encodeURIComponent(opts.sessionId)}` : '';
        // Float32Array do navegador: little-endian (todas as plataformas atuais).
        const body = new Uint8Array(audio.buffer, audio.byteOffset, audio.byteLength) as Uint8Array<ArrayBuffer>;
        const r = await authed(`/api/voice/transcribe${q}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body,
        });
        if (!r.ok) throw await failure(r);
        return (await r.json()) as VoiceTranscript;
      },
      speak: async (text, mode): Promise<VoiceAudio> => {
        const r = await authed('/api/voice/speak', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text, mode }),
        });
        if (!r.ok) throw await failure(r);
        const bytes = await r.arrayBuffer();
        const view = new DataView(bytes);
        const pcm = new Float32Array(bytes.byteLength >> 1);
        for (let i = 0; i < pcm.length; i++) pcm[i] = view.getInt16(i * 2, true) / 0x8000;
        return {
          pcm,
          sampleRate: Number(r.headers.get('X-Sample-Rate')) || 24_000,
          ms: Number(r.headers.get('X-Synth-Ms')) || 0,
        };
      },
    },
    avatar: {
      load: async (id) => {
        try {
          const r = await authed(`/api/avatar/${encodeURIComponent(id || 'default')}`);
          if (!r.ok) return null;
          let rig = {};
          try {
            rig = JSON.parse(r.headers.get('X-Avatar-Rig') ?? '{}') as AvatarModel['rig'];
          } catch {
            // sem ajustes
          }
          return { id: r.headers.get('X-Avatar-Id') ?? id ?? '', bytes: new Uint8Array(await r.arrayBuffer()), rig };
        } catch {
          return null;
        }
      },
    },
    recording: {
      begin: (req) => call('POST', '/api/recording/begin', req),
      started: (recId, epochMs) => recEnqueue('started', postJson('/api/recording/started', { recId, epochMs })),
      chunk: (recId: string, seq: number, data: Uint8Array) => {
        chunkCount.set(recId, Math.max(chunkCount.get(recId) ?? 0, seq + 1));
        const q = `?recId=${encodeURIComponent(recId)}&seq=${seq}`;
        recEnqueue(`pedaço ${seq}`, async () => {
          // Pedaço que estava na fila quando o servidor fechou o vídeo no limite: não adianta mandar.
          if (videoClosed.has(recId)) return null;
          const r = await authed(`/api/recording/chunk${q}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: data as Uint8Array<ArrayBuffer>,
          });
          if (r.status === 409) {
            const body = (await r
              .clone()
              .json()
              .catch(() => null)) as { code?: string } | null;
            if (body?.code === VIDEO_LIMIT_CODE) {
              // O vídeo passou do limite de duração: não é erro. O gravador para o vídeo e a chamada segue.
              videoClosed.add(recId);
              videoLimitEvents.emit(recId);
              return null;
            }
          }
          return r;
        });
      },
      videoLimitReached: (recId, videoMs) => recEnqueue('limite do vídeo', postJson('/api/recording/video-limit', { recId, videoMs })),
      onVideoLimit: (cb) => videoLimitEvents.on(cb),
      cue: (recId: string, cue: RecordingCue) => recEnqueue('fala', postJson('/api/recording/cue', { recId, cue })),
      stop: (recId, measuredMs) =>
        recEnqueue('stop', postJson('/api/recording/stop', { recId, measuredMs, chunks: chunkCount.get(recId) ?? 0 })),
      info: recordingInfo,
      onState: (cb) => recordingEvents.on(cb),
      // Só testes: bytes do último vídeo pronto (pela URL assinada).
      devRead: async () => {
        const i = await recordingInfo().catch(() => null);
        if (!i?.videoUrl) return null;
        const r = await fetch(i.videoUrl);
        return r.ok ? new Uint8Array(await r.arrayBuffer()) : null;
      },
    },
    profile: {
      get: () => call('GET', '/api/profile'),
      save: (data) => call('PUT', '/api/profile', data),
    },
    web: {
      get user() {
        return auth.user;
      },
      settings: {
        get: () => call<UserSettings>('GET', '/api/settings'),
        save: (settings) => call<UserSettings>('PUT', '/api/settings', settings),
      },
      systemSettings: {
        get: () => call<SystemSettings>('GET', '/api/system-settings'),
        save: (settings) => call<SystemSettings>('PUT', '/api/system-settings', settings),
      },
      // Ler: qualquer aluno. Gravar e restaurar: só o admin (os outros recebem 403 `somente_admin`, e a
      // chamada rejeita com a mensagem pt-BR do servidor).
      levelProfiles: {
        list: () => call<LevelProfileEntry[]>('GET', '/api/level-profiles'),
        save: (profile) => call<LevelProfileEntry>('PUT', `/api/level-profiles/${encodeURIComponent(profile.level)}`, profile),
        reset: (level) => call<LevelProfileEntry>('DELETE', `/api/level-profiles/${encodeURIComponent(level)}`),
      },
      logout: () => auth.logout(),
      connector: {
        status: () => call<ConnectorStatus>('GET', '/api/connector'),
        createToken: () => call<ConnectorTokenResult>('POST', '/api/connector/token'),
        onStatus: (cb) => connectorEvents.on(cb),
      },
      onReconnect: (cb) => reconnects.on(cb),
      sessions: {
        list: () => call<SessionSummary[]>('GET', '/api/sessions'),
        get: (sessionId) => call<SessionReport>('GET', `/api/sessions/${encodeURIComponent(sessionId)}`),
      },
      themes: themeAdminApi(call),
      contentImports: contentImportsApi(call),
      jobs: jobTargetsApi(call),
      documents: {
        get: (kind) => call<StudentDocument | null>('GET', `/api/documents/${encodeURIComponent(kind)}`),
        save: (kind, data) => call<StudentDocument>('PUT', `/api/documents/${encodeURIComponent(kind)}`, data),
        remove: async (kind) => {
          await call<{ ok: true }>('DELETE', `/api/documents/${encodeURIComponent(kind)}`);
        },
      },
    },
  };
  return { api, startEvents };
}
