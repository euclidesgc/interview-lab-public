// Tipos compartilhados entre o servidor (src/server, src/core) e a interface (src/renderer, src/web).

import type { VoiceCapabilitiesReport } from './voiceCapabilities';
import type { SttTurnReport } from './sttTelemetry';
import type { Cast, SpeakerNames } from './avatars';
import type { CefrLevel, EnglishLevelProfile } from './levelProfiles';
import type { ThemeKind } from './themes';

export interface RoteiroResumo {
  id: string;
  titulo: string;
  descricao: string;
  nivel: string;
  duracao_entrevista_min: number;
  /** Cargo e tom de quem entrevista. O nome e o personagem 3D vêm do elenco (`Cast`), não do roteiro. */
  entrevistador: { cargo: string };
  empresa_ficticia: {
    nome: string;
    setor: string;
    descricao: string;
    vaga: string;
    stack_vaga: string[];
  };
}

// ---------------------------------------------------------------------------
// Entrevista. A API não depende de texto: a fala transcrita entra pelo mesmo `send` e a fala da
// entrevistadora sai pelo mesmo evento `turn`.
// As anotações de linguagem (hidden_notes) ficam no servidor e nunca chegam aqui.

/**
 * idle → starting → interviewer_turn ↔ student_turn → ended | error.
 * - starting: esperando o agente de IA do aluno entrar e quem entrevista preparar a abertura.
 * - interviewer_turn: a entrevistadora está "pensando"; `send` é recusado.
 * - student_turn: a vez do aluno; só aqui `send` é aceito.
 * - ended / error: estados finais. Para continuar, começa-se outra sessão.
 */
export type InterviewState = 'idle' | 'starting' | 'interviewer_turn' | 'student_turn' | 'ended' | 'error';

/** interview: a entrevistadora fala em inglês. coach: ajuda em pt-BR e depois volta à mesma pergunta. */
export type InterviewMode = 'interview' | 'coach';

/**
 * Por que a sessão terminou.
 * - completed: a entrevistadora encerrou depois do último bloco.
 * - user_ended: o aluno desligou (`interview.end`).
 * - turn_limit: o app atingiu o limite de turnos do aluno.
 * - error: falha (sem resposta, o agente sumiu, erro do agente). Vem depois de um evento `error`.
 * - aborted: uma sessão nova substituiu esta, ou o servidor desligou no meio da sessão.
 */
export type InterviewEndReason = 'completed' | 'user_ended' | 'turn_limit' | 'error' | 'aborted';

export interface InterviewTurn {
  role: 'interviewer' | 'student';
  /** Para o aluno: o modo em que a entrevistadora estava quando ele falou. */
  mode: InterviewMode;
  /** O que foi dito (fala da entrevistadora ou texto/transcrição do aluno). */
  text: string;
  /** id do bloco do roteiro (ex.: "perfil"); null antes do primeiro bloco. */
  blockId: string | null;
  /** Data e hora ISO 8601. */
  at: string;
}

/** Eventos da sessão, todos com `sessionId` para a interface descartar os de sessões antigas. */
export type InterviewEvent =
  | { type: 'state'; sessionId: string; state: InterviewState }
  | { type: 'turn'; sessionId: string; turn: InterviewTurn }
  /** on=true enquanto a entrevistadora prepara a resposta. */
  | { type: 'thinking'; sessionId: string; on: boolean }
  /** Sempre o último evento da sessão. sessionDir: pasta onde o session.json foi salvo (null se falhou). */
  | { type: 'ended'; sessionId: string; reason: InterviewEndReason; sessionDir: string | null }
  /** Mensagem pronta para mostrar (pt-BR). É seguida de `state: error` e `ended` com reason "error". */
  | { type: 'error'; sessionId: string; message: string };

export interface InterviewStartRequest {
  /**
   * The themes of the call (1 to `MAX_SESSION_THEMES`, ids from `lobbyOptions()`). The server puts them in
   * the canonical interview order (screening → behavioral → technical → custom → closing) and the
   * closing block of the call goes once, at the end. Takes precedence over `roteiroId`.
   */
  themeIds?: string[];
  /** One theme (old clients; an alias such as `mock-rapido-a1` works). Ignored when `themeIds` comes. */
  roteiroId?: string;
  /** Quem entrevista e quem é o coach. Ausente: `DEFAULT_CAST`. Inválido: 400. */
  cast?: Cast;
  /** Nível CEFR só para esta sessão. Ausente: o nível salvo do aluno (`UserSettings.englishLevel`). Inválido: 400. */
  level?: CefrLevel;
  /**
   * The student's job target for this call (S9): its section goes to the start of the session and, with
   * `companyMode: 'real'`, the interviewer speaks for the posting's company. Required when `themeIds`
   * has the virtual theme `job` (JOB_THEME_ID). Unknown, archived or another user's → 404.
   */
  jobTargetId?: string | null;
  /**
   * Minutes per theme for this call only (theme id → minutes, 1 to `MAX_THEME_MINUTES`). Missing: the
   * theme's `durationHintMin`. Keys must be in `themeIds`. Invalid → 400.
   */
  themeMinutes?: Record<string, number>;
}

/** Most minutes one theme can get in the Lobby. */
export const MAX_THEME_MINUTES = 12;
/** Most minutes of a whole call (sum of the themes; the closing part is extra). Plan, section 7: about 20. */
export const MAX_SESSION_MINUTES = 20;

/** O que o navegador aplica do perfil de nível da sessão (nunca vai ao prompt). */
export interface SessionLevel {
  level: CefrLevel;
  /** Velocidade da voz de quem entrevista no Kokoro (1 = normal; A1 0,85). A voz do coach não muda. */
  ttsSpeed: number;
  captionsDefault: boolean;
}

/** A block of the call, in order. With 2+ themes the id is `themeId/blockId`. */
export interface SessionBlock {
  id: string;
  title: string;
  /** `SessionTheme.key` of the part of the call this block belongs to. */
  theme?: string;
}

/**
 * A part of the call with its own budget: one per theme, in order, plus (with 2+ themes) the closing,
 * which runs once at the end (key `closing`, themeId null).
 */
export interface SessionTheme {
  key: string;
  themeId: string | null;
  title: string;
  /** Planned minutes (the theme's duration hint). */
  minutes: number;
  /** Student turns of this part (the engine tells the agent to move on when it is spent). */
  turnBudget: number;
}

export interface InterviewStartResult {
  sessionId: string;
  /** Blocos do roteiro na ordem, para a interface mostrar o progresso. */
  blocks: SessionBlock[];
  /** The themes of the call, in the order they run (resume matches on this list). */
  themeIds: string[];
  themes: SessionTheme[];
  /** Limite de turnos do aluno; ao chegar nele o app encerra a entrevista. */
  maxStudentTurns: number;
  /** O elenco aceito pelo servidor (o pedido ou o padrão). */
  cast: Cast;
  /** Nível da sessão e o que o navegador aplica dele (velocidade da voz). */
  level: SessionLevel;
  /** The job target of the call (S9), null without one. */
  jobTargetId?: string | null;
  /** Minutes of each theme of the call (theme id → minutes, after `themeMinutes` of the request). */
  themeMinutes?: Record<string, number>;
}

/** Estado atual, para a interface se ressincronizar (ex.: depois de recarregar a página). */
export interface InterviewSnapshot {
  sessionId: string;
  roteiroId: string;
  state: InterviewState;
  mode: InterviewMode;
  blockId: string | null;
  thinking: boolean;
  studentTurns: number;
  maxStudentTurns: number;
  blocks: SessionBlock[];
  /** The themes of the call, in the order they run. */
  themeIds: string[];
  themes: SessionTheme[];
  transcript: InterviewTurn[];
  /** null enquanto a sessão está em andamento. */
  endReason: InterviewEndReason | null;
  /** Pasta onde o session.json é salvo (null se não deu para criar). */
  sessionDir: string | null;
  /** Mensagem pt-BR do erro que derrubou a sessão. */
  error: string | null;
  /** Elenco da sessão (escolhe nomes e vozes). */
  cast: Cast;
  /** Nível da sessão e o que o navegador aplica dele (velocidade da voz). */
  level: SessionLevel;
  /** The job target of the call (S9), null without one. */
  jobTargetId?: string | null;
  /** Minutes of each theme of the call (theme id → minutes, after `themeMinutes` of the request). */
  themeMinutes?: Record<string, number>;
}

// ---------------------------------------------------------------------------
// Perfil do aluno (pessoal; a versão web guarda por usuário, visível só para ele).

export interface StudentProfile {
  nome: string;
  cargo: string;
  /** frontend | backend | fullstack | techlead (ou vazio). */
  perfil_tecnico: string;
  anos_experiencia: number;
  stack: string[];
  situacao_atual: string;
  /**
   * Real STAR stories (the CandidateCard's stories): at most 4; the screen asks for 2 to 4. The old
   * `projeto_star` field is read as the first story (src/core/profile.ts) and is no longer written.
   */
  stories: StarStory[];
  logistica: { inicio: string; faixa_salarial_usd_mes: string; contractor_b2b: string; fuso: string };
}

/** One real story told with the STAR method (Situation, Task, Action, Result). */
export interface StarStory {
  /** Stable id inside the profile: `story-1`, `story-2`… (lowercase, digits and dashes). */
  id: string;
  /** Short label, e.g. "Payments API migration". May be empty. */
  title: string;
  S: string;
  T: string;
  A: string;
  R: string;
}

/**
 * The short card that goes to the interview prompt (plan, section 3.3). It is a view of
 * `StudentProfile` (`candidateCardOf` in src/core/profile.ts), not a separate record: the CV and
 * LinkedIn Markdown never reach the prompt whole, only through this card.
 */
export interface CandidateCard {
  headline: string;
  yearsExperience?: number;
  stack: string[];
  stories: StarStory[];
  logistics: { availability?: string; location?: string };
}

// ---------------------------------------------------------------------------
// Student documents: CV and LinkedIn, as editable Markdown (table student_documents). The original
// file is never stored or sent: the browser extracts the text (src/renderer/src/extract) and only the
// Markdown goes up. Personal data: never logged.

export type StudentDocumentKind = 'cv' | 'linkedin';

export interface StudentDocument {
  kind: StudentDocumentKind;
  /** Editable Markdown, at most `MAX_STUDENT_DOCUMENT_BYTES` (UTF-8). */
  markdown: string;
  /** Name of the file it came from ("" when pasted). The file itself is not kept. */
  sourceName: string;
  updatedAt: string;
}

/** What the screen sends to save a document. */
export interface StudentDocumentInput {
  markdown: string;
  sourceName?: string;
}

export interface ProfileGetResult {
  /** Se o aluno já salvou um perfil. */
  exists: boolean;
  /** Perfil lido e normalizado; null se não existe ou não pôde ser lido. */
  profile: StudentProfile | null;
  /** Mensagem pt-BR quando o perfil existe mas está inválido. */
  error?: string;
}

// ---------------------------------------------------------------------------
// Voz. O servidor transcreve e sintetiza, mas nunca toca áudio: o PCM vai e volta pela rede
// (float32 na ida, int16 na volta) e a interface toca pelo WebAudio, onde o avatar e a gravação
// também pegam o áudio.

/** off: ainda não iniciado. starting: subindo/carregando. ready: pronto. error: indisponível (ver a mensagem). */
export type VoiceServiceState = 'off' | 'starting' | 'ready' | 'error';

export interface VoiceStatus {
  /** Whisper (whisper-server no servidor). Em `error`, a interface volta para a digitação. */
  stt: VoiceServiceState;
  /** Kokoro, a voz em inglês da entrevistadora. A voz da coach só é conferida quando ela fala. */
  tts: VoiceServiceState;
  /** Mensagem pt-BR pronta para mostrar quando stt = error. */
  sttError: string | null;
  /** Mensagem pt-BR pronta para mostrar quando tts = error. */
  ttsError: string | null;
}

export interface VoiceTranscribeOptions {
  /**
   * Sessão de entrevista do aluno. O prompt do Whisper sai do bloco atual dela (vocabulário da
   * pergunta). Sem sessionId usa a sessão atual do aluno; sem sessão, só uma dica bilíngue genérica.
   */
  sessionId?: string;
}

export interface VoiceTranscript {
  /** Texto normalizado (sem [BLANK_AUDIO], (silence)...). Vazio = não foi dito nada: não mande para `interview.send`. */
  text: string;
  /** "en" ou "pt" (raramente outro código ISO 639-1); null quando o áudio era silêncio e nem foi transcrito. */
  language: string | null;
  /** Tempo de transcrição no servidor, em ms. */
  ms: number;
}

export interface VoiceAudio {
  /** PCM float (-1..1), mono. Vazio se o texto não tinha nada para falar. */
  pcm: Float32Array;
  /** Hoje sempre 24000 (Kokoro), mas use este campo. */
  sampleRate: number;
  /** Tempo de síntese, em ms. */
  ms: number;
}

/** Ajustes de um modelo quando o padrão do rig não serve (tudo opcional). */
export interface AvatarRigTweaks {
  /** Quanto abaixar os braços da pose T, em radianos (padrão 1,22). */
  armDown?: number;
  /** Desloca o enquadramento na vertical, em metros (positivo sobe). */
  frameOffsetY?: number;
}

export interface AvatarModel {
  /** Id resolvido (pode diferir do pedido com IL_AVATAR em desenvolvimento). */
  id: string;
  bytes: Uint8Array;
  rig: AvatarRigTweaks;
}

// ---------------------------------------------------------------------------
// Gravação. A interface compõe a chamada num canvas e grava com o MediaRecorder; os pedaços vão por
// HTTP para o servidor, que é o dono do arquivo: ele resolve a pasta da sessão (nunca aceita caminho
// da interface), grava gravacao.webm, corrige a duração e escreve legendas.vtt e transcricao.md no fim.

/**
 * recording: gravando (ou, com a gravação desligada, só anotando os tempos da conversa).
 * finalizing: corrigindo o arquivo e escrevendo as transcrições. ready: pronto, com vídeo.
 * off: sem vídeo (a opção "Gravar a chamada em vídeo" do aluno estava desligada); a transcrição existe.
 * error: a gravação falhou (ver `error`); a transcrição pode existir.
 */
export type RecordingState = 'recording' | 'finalizing' | 'ready' | 'off' | 'error';

export interface RecordingBeginRequest {
  /** Sessão de entrevista do aluno. null só em desenvolvimento (teste sem entrevista). */
  sessionId: string | null;
  /**
   * A interface consegue gravar vídeo e áudio (tem MediaRecorder e um formato aceito). Quem decide se
   * esta chamada é gravada é o servidor, pela opção do aluno (`UserSettings.recordVideo`) neste instante.
   */
  record: boolean;
  /** Ex.: "video/webm;codecs=vp9,opus". */
  mimeType: string | null;
}

export interface RecordingBeginResult {
  ok: boolean;
  recId?: string;
  /**
   * O servidor vai receber o vídeo desta chamada (a interface pediu e a opção do aluno estava ligada).
   * false: só a transcrição; a interface não cria o gravador e os pedaços seriam recusados.
   */
  record?: boolean;
  /**
   * Limite de duração do vídeo desta chamada, em ms (presente quando `record` é true). É o limite do
   * sistema (`SystemSettings.recordingMaxMinutes`) lido no começo da chamada e congelado nela: ao
   * chegar a ele a interface para o vídeo, e a chamada, as legendas e a transcrição seguem.
   */
  maxVideoMs?: number;
  /** O mesmo limite em minutos, para o aviso ao aluno (presente quando `record` é true). */
  maxVideoMinutes?: number;
  /** pt-BR, quando ok = false. */
  error?: string;
}

/** Tempo de uma fala, medido na interface, relativo ao início do gravador. */
export interface RecordingCue {
  /** Índice do turno na transcrição da sessão (null = fala avulsa de teste, sem entrevista). */
  turn: number | null;
  role: 'interviewer' | 'student';
  mode: InterviewMode;
  /** Para a entrevistadora, a frase tocada; para o aluno, o texto ouvido (o motor tem a versão final). */
  text: string;
  startMs: number;
  endMs: number;
}

export interface TranscriptEntry {
  /** Do início da gravação, em ms. */
  atMs: number | null;
  speaker: 'interviewer' | 'coach' | 'student';
  /** Rótulo pronto (`speakerOf(...).label`): ex.: "Angela", "Miguel (coach)" ou "Você". */
  name: string;
  text: string;
}

/** Links de download da versão web (URLs assinadas, com Content-Disposition). */
export interface RecordingDownloads {
  video: string | null;
  vtt: string | null;
  md: string | null;
}

export interface RecordingInfo {
  recId: string;
  sessionId: string | null;
  state: RecordingState;
  /**
   * A chamada foi (ou está sendo) gravada em vídeo: a opção do aluno estava ligada quando ela começou.
   * false: chamada só de transcrição (o relatório não mostra a parte do vídeo).
   */
  video: boolean;
  /**
   * URL do vídeo (só em `ready`): /api/recordings/<sessão>/video com uma assinatura curta (o <video>
   * não manda o cabeçalho de login), válida até `urlExpiresAt`.
   */
  videoUrl: string | null;
  /** Downloads do vídeo, das legendas e da transcrição. */
  downloads?: RecordingDownloads;
  /** Quando as URLs assinadas deixam de valer (ms desde 1970). */
  urlExpiresAt?: number | null;
  /** Conteúdo de legendas.vtt (para `addTextTrack`), quando pronto. */
  vtt: string | null;
  transcript: TranscriptEntry[];
  durationMs: number | null;
  /** A duração foi corrigida no arquivo (o seek funciona). */
  seekable: boolean;
  /** pt-BR, em `error` (ou um aviso em `ready`). */
  error: string | null;
  /**
   * Não nulo quando o vídeo desta chamada parou no limite de duração: o valor é o limite, em minutos,
   * que valia nela. A chamada, as legendas e a transcrição continuaram depois do corte (não é um
   * erro: o estado final é `ready`, com o vídeo até o limite). Pode aparecer ainda em `recording`.
   */
  videoLimitMinutes: number | null;
}

// ---------------------------------------------------------------------------
// Conta, conector e sessões passadas. O "cérebro" é o agente do próprio aluno (Claude Code) ligado ao nosso servidor MCP
// remoto; nenhuma credencial do Claude passa pelo servidor.

/**
 * disconnected: sem token, ou o agente não chamou o servidor nos últimos minutos.
 * idle: o agente chamou há pouco (está gerando a resposta ou vai chamar de novo).
 * waiting: o agente está pendurado agora numa chamada de espera (long-poll).
 */
export type ConnectorState = 'disconnected' | 'idle' | 'waiting';

/**
 * Em que pé está a ligação do aluno, para o cartão do conector (calculado no servidor):
 * - none: nunca gerou um token;
 * - pending: há token, mas o Claude Code ainda não se conectou com ele (desde que o servidor subiu);
 * - rejected: há pouco o Claude Code tentou com um token deste aluno que não vale mais (antigo ou trocado);
 * - ready: o Claude Code já se conectou com o token atual, mas o agente não está na chamada agora;
 * - live: o agente está na chamada (chamou o Interview Lab há pouco).
 */
export type ConnectorPhase = 'none' | 'pending' | 'rejected' | 'ready' | 'live';

export interface ConnectorStatus {
  state: ConnectorState;
  /** O aluno já gerou um token (o token em si só aparece uma vez, ao gerar). */
  hasToken: boolean;
  tokenCreatedAt: string | null;
  /** Última chamada do agente (ISO 8601), null se nunca chamou desde que o servidor subiu. */
  lastSeenAt: string | null;
  /** A abertura da entrevista está esperando o agente entrar (o aluno precisa rodar o comando). */
  awaitingAgent: boolean;
  /** URL do endpoint MCP, para montar o comando `claude mcp add`. */
  mcpUrl: string;
  /** Nome do conector no Claude Code: `interview-lab` no site publicado, `interview-lab-local` em localhost. */
  serverName: string;
  /** Comando do Claude Code que começa o loop da entrevista. */
  slashCommand: string;
  phase: ConnectorPhase;
  /** Última vez que o Claude Code se conectou com o token atual (ISO 8601), null se não desde que o servidor subiu. */
  lastAuthAt: string | null;
  /** Tentativa recente recusada com um token antigo deste aluno (ISO 8601); só quando `phase` é `rejected`. */
  rejectedAt: string | null;
}

export interface ConnectorTokenResult {
  /** Mostrado uma vez só; o servidor guarda apenas o hash. */
  token: string;
  /** Endereço do MCP, para quem prefere configurar o conector à mão. */
  mcpUrl: string;
  /** Comando pronto para colar no terminal: troca qualquer conector com o mesmo nome e pode ser repetido. */
  command: string;
  status: ConnectorStatus;
}

/** Uma entrevista passada do aluno ("Minhas entrevistas"). */
export interface SessionSummary {
  /** Id da sessão de entrevista (ou da gravação, num teste sem entrevista). */
  sessionId: string;
  roteiroId: string | null;
  roteiroTitle: string;
  /** ISO 8601. */
  startedAt: string;
  endedAt: string | null;
  endReason: InterviewEndReason | null;
  studentTurns: number;
  /**
   * Duração da chamada: a do vídeo quando ele cobre a chamada inteira, a da chamada quando o vídeo
   * parou no limite de duração, e fim − começo sem vídeo; null se não dá para saber.
   */
  durationMs: number | null;
  hasVideo: boolean;
}

/** Relatório de uma entrevista passada. */
export interface SessionReport {
  summary: SessionSummary;
  /** null quando a sessão não teve gravação (nem a transcrição com tempos). */
  recording: RecordingInfo | null;
  /** Transcrição do motor (sem as anotações), para quando não há `recording`. */
  transcript: InterviewTurn[];
  /** Nomes gravados na sessão; nas sessões de antes do elenco, `LEGACY_SPEAKER_NAMES`. */
  speakers: SpeakerNames;
}

export interface WebUser {
  userId: string;
  email: string;
  name: string;
  /** Admin do sistema: pode mudar a configuração do sistema (`SystemSettings`). Quem decide é o servidor. */
  admin: boolean;
}

/** Configuração do sistema, uma só para todos os alunos. Só o admin muda (`PUT /api/system-settings`). */
export interface SystemSettings {
  /**
   * Limite de duração do vídeo por chamada, em minutos (inteiro de 1 a 180; padrão 40). Vale a partir
   * da próxima chamada; ao chegar a ele o vídeo para e a chamada segue. Ver src/shared/systemSettings.ts.
   */
  recordingMaxMinutes: number;
}

/** Preferências do aluno guardadas no servidor (tela de Configurações). */
export interface UserSettings {
  /**
   * Gravar a chamada em vídeo. Desligada por padrão: só a transcrição e as legendas são guardadas.
   * Vale a partir da próxima chamada (o servidor lê no começo de cada uma); os vídeos já gravados
   * continuam guardados.
   */
  recordVideo: boolean;
  /**
   * Nível de inglês do aluno (CEFR). Padrão `DEFAULT_ENGLISH_LEVEL` (A1). Num PUT pode faltar: o nível
   * guardado continua (a tela antiga só mandava `recordVideo`).
   */
  englishLevel: CefrLevel;
}

/** Um perfil de nível como a tela de admin vê: o que vale e se é o padrão do código. */
export interface LevelProfileEntry {
  profile: EnglishLevelProfile;
  /** true = sem ajuste do admin (vale `DEFAULT_LEVEL_PROFILES`). */
  isDefault: boolean;
}

/** Conta, conector de IA, reconexão e sessões passadas. */
export interface WebExtras {
  user: WebUser | null;
  /** Preferências do aluno (`GET` e `PUT /api/settings`). */
  settings: {
    get(): Promise<UserSettings>;
    /** Grava e devolve o que ficou guardado. */
    save(settings: UserSettings): Promise<UserSettings>;
  };
  /**
   * Configuração do sistema (`GET` e `PUT /api/system-settings`). Ler: qualquer aluno. Gravar: só o
   * admin (`user.admin`); para os outros o servidor responde 403 e a chamada rejeita.
   */
  systemSettings: {
    get(): Promise<SystemSettings>;
    /** Grava e devolve o que ficou guardado. */
    save(settings: SystemSettings): Promise<SystemSettings>;
  };
  /**
   * Perfis de nível A1..C2 (`GET /api/level-profiles`, qualquer aluno; `PUT` e `DELETE
   * /api/level-profiles/:level`, só o admin, senão 403). `reset` volta ao padrão do código.
   */
  levelProfiles: {
    list(): Promise<LevelProfileEntry[]>;
    save(profile: EnglishLevelProfile): Promise<LevelProfileEntry>;
    reset(level: CefrLevel): Promise<LevelProfileEntry>;
  };
  /** Encerra a sessão (no login central, quando é ele o login) e recarrega a página na raiz. */
  logout(): Promise<void>;
  connector: {
    status(): Promise<ConnectorStatus>;
    /** Cria ou troca o token do conector. O anterior deixa de valer na hora. */
    createToken(): Promise<ConnectorTokenResult>;
    onStatus(cb: (status: ConnectorStatus) => void): () => void;
  };
  /** O stream de eventos caiu e voltou: eventos podem ter se perdido (ressincronize). */
  onReconnect(cb: () => void): () => void;
  /** "Minhas entrevistas": as sessões passadas do aluno (privadas). */
  sessions: {
    list(): Promise<SessionSummary[]>;
    get(sessionId: string): Promise<SessionReport>;
  };
  /** Editor de temas ("Conteúdo"): só o admin; para os outros o servidor responde 403. */
  themes: import('./themeAdmin').ThemeAdminApi;
  /** Importing content (theme, level pack) drafted by the user's own Claude. */
  contentImports: import('./contentImportsApi').ContentImportsApi;
  /** The student's job targets (`/api/jobs`). Private to the student. */
  jobs: import('./jobTargetsApi').JobTargetsApi;
  /** CV and LinkedIn as Markdown (`GET`/`PUT`/`DELETE /api/documents/:kind`). Private to the student. */
  documents: {
    /** The saved document, or null if there is none. */
    get(kind: StudentDocumentKind): Promise<StudentDocument | null>;
    /** Validates and saves; rejects with a pt-BR message (e.g. too long). */
    save(kind: StudentDocumentKind, data: StudentDocumentInput): Promise<StudentDocument>;
    /** Deletes it (no error if there was none). */
    remove(kind: StudentDocumentKind): Promise<void>;
  };
}

/**
 * O contrato entre a interface e o servidor, instalado em `window.api` por src/web/webApi.ts
 * (fetch + stream de eventos NDJSON). Erros: as chamadas rejeitam com mensagem pt-BR.
 */
/** Most themes in one call (plan, section 7). */
export const MAX_SESSION_THEMES = 3;

/** A published theme the student can pick in the Lobby (`GET /api/lobby`). */
export interface LobbyTheme {
  id: string;
  title: string;
  summary: string;
  kind: ThemeKind;
  durationHintMin: number;
  interviewerRole: string;
}

/** The practice company of the call: separate from the themes (a job target replaces it in S9). */
export interface LobbyCompany {
  id: string;
  name: string;
  sector: string;
  description: string;
  role: string;
  stack: string[];
}

export interface LobbyOptions {
  /**
   * Published themes, already in the canonical interview order. The virtual theme `job`
   * ("Requisitos da vaga", kind technical) is NOT in this list: the Lobby adds it when a job with
   * enough requirements is picked (`jobs`).
   */
  themes: LobbyTheme[];
  company: LobbyCompany | null;
  maxThemes: number;
  /** The student's job targets that are not archived (newest first). */
  jobs: import('./jobTargets').LobbyJob[];
}

export interface InterviewLabApi {
  listRoteiros(): Promise<RoteiroResumo[]>;
  /** Themes and company for the Lobby (`GET /api/lobby`). */
  lobbyOptions(): Promise<LobbyOptions>;
  web: WebExtras;
  interview: {
    /**
     * Começa uma sessão: quando o agente de IA do aluno entra, a entrevistadora abre a chamada sozinha
     * (cumprimento + 1ª pergunta), que chega por `onEvent`. Assine `onEvent` ANTES de chamar. Uma
     * sessão nova encerra a anterior.
     */
    start(req: InterviewStartRequest): Promise<InterviewStartResult>;
    /**
     * Fala do aluno (texto digitado ou transcrição). Recusada fora de `student_turn`.
     * Resolve assim que a fala é aceita; a resposta da entrevistadora chega por `onEvent`.
     */
    send(sessionId: string, text: string): Promise<void>;
    /** O aluno desliga. Salva a sessão e termina com reason "user_ended". */
    end(sessionId: string): Promise<void>;
    /** Sessão atual do aluno, ou null. */
    current(): Promise<InterviewSnapshot | null>;
    onEvent(cb: (event: InterviewEvent) => void): () => void;
  };
  voice: {
    /**
     * Sobe o whisper-server e carrega o Kokoro no servidor (uma vez para todos). Idempotente e nunca
     * rejeita: devolve o status (com as mensagens de erro). Chame ao entrar no lobby, antes da chamada.
     */
    warmup(): Promise<VoiceStatus>;
    status(): Promise<VoiceStatus>;
    /**
     * Fala do aluno: PCM float mono em 16 kHz (no máximo 120 s). Silêncio (ou menos de 0,25 s)
     * volta com text "" sem chamar o Whisper. Se o STT não estiver pronto, espera o warmup.
     */
    transcribe(audio: Float32Array, opts?: VoiceTranscribeOptions): Promise<VoiceTranscript>;
    /**
     * Fala da entrevistadora no modo do turno: 'interview' → Kokoro (inglês), 'coach' → pt-BR (Kokoro com
     * fonemas do espeak-ng, voz do gênero oposto ao da entrevistadora).
     * Aceita uma frase (o ideal: a interface quebra em frases e encadeia) ou o texto inteiro.
     */
    speak(text: string, mode: InterviewMode): Promise<VoiceAudio>;
    /** Fonemas pt-BR de uma frase da coach (um item por geração), para sintetizar no navegador. */
    phonemes(text: string): Promise<string[]>;
    /** Telemetria do aquecimento: capacidades de voz do navegador e a escolha por peça (só contagens no servidor). */
    reportCapabilities(report: VoiceCapabilitiesReport): Promise<void>;
    /**
     * Para a transcrição no navegador: o prompt do Whisper (do bloco atual da sessão, como o servidor
     * monta no `transcribe`) e a janela do encoder do servidor.
     */
    sttPrompt(opts?: VoiceTranscribeOptions): Promise<{ prompt: string; audioCtx: number }>;
    /** Telemetria de uma fala com a transcrição no navegador (só contagens no servidor). */
    reportSttTurn(report: SttTurnReport): Promise<void>;
  };
  avatar: {
    /**
     * Modelo VRM do personagem `id` (de `Cast`; sem id, o padrão), lido de
     * assets/avatar/ no servidor. O id é conferido numa tabela. Nunca rejeita: id desconhecido,
     * arquivo ausente ou que não é glTF binário devolve null.
     */
    load(id?: string): Promise<AvatarModel | null>;
  };
  recording: {
    /** Começa a gravação (ou só o registro de tempos) da sessão. Uma por vez por aluno. */
    begin(req: RecordingBeginRequest): Promise<RecordingBeginResult>;
    /** O MediaRecorder começou: Date.now() da interface (base dos tempos das falas digitadas). */
    started(recId: string, epochMs: number): void;
    /** Pedaço do WebM, em ordem (`seq` começa em 0). */
    chunk(recId: string, seq: number, data: Uint8Array): void;
    /** Tempo de uma fala (mandado assim que ela termina, para sobreviver a uma queda). */
    cue(recId: string, cue: RecordingCue): void;
    /**
     * O vídeo chegou ao limite de duração da chamada (`RecordingBeginResult.maxVideoMs`) e a interface
     * parou o gravador; o último pedaço já foi mandado. `videoMs`: quanto de vídeo foi gravado. O
     * servidor fecha o vídeo e a chamada segue (os tempos das falas continuam valendo).
     */
    videoLimitReached(recId: string, videoMs: number): void;
    /**
     * O servidor recusou um pedaço porque o vídeo passou do limite de duração (a interface não parou a
     * tempo): os pedaços seguintes dessa gravação nem são mandados. Não é um erro da gravação.
     */
    onVideoLimit(cb: (recId: string) => void): () => void;
    /**
     * Fim: o último pedaço já foi mandado. O servidor finaliza o arquivo. `measuredMs`: duração do
     * vídeo medida na interface (a do corte, se ele parou no limite), não a da chamada.
     */
    stop(recId: string, measuredMs: number | null): void;
    /** Última gravação do aluno (null se não houve). */
    info(): Promise<RecordingInfo | null>;
    onState(cb: (info: RecordingInfo) => void): () => void;
    /** Só testes: bytes do último vídeo pronto (pela URL assinada). */
    devRead(): Promise<Uint8Array | null>;
  };
  profile: {
    get(): Promise<ProfileGetResult>;
    /** Valida e grava o perfil do aluno. Rejeita com mensagem pt-BR se o formato for inválido. */
    save(data: StudentProfile): Promise<StudentProfile>;
  };
}
