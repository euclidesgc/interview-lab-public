// Cena 3D de um participante da chamada (Fase 5): Three.js + @pixiv/three-vrm, fora do React. Não depende do
// personagem: o modelo vem pelo id (do elenco, `Cast.interviewer` ou `Cast.coach`), e o enquadramento, o olhar e a
// pose saem do esqueleto e do lookAt do próprio VRM. Ajustes por modelo, se precisar, ficam na
// tabela de avatares (src/shared/avatars.ts).
//
// Várias instâncias convivem, uma por papel (`role`: interviewer ou coach). Cada uma tem o seu canvas
// e contexto WebGL, o seu slot no frameTap e no `__ilAvatar`, a sua voz para o lip sync e os seus
// tetos de fps e DPR (rigOptions.ts). Um rig pode nascer pausado (`paused`), pagando a montagem já
// (contexto, envio à GPU, shaders) e só animando no `resume()`: montar durante uma fala congela a tela
// por 0,1 a 0,3 s (etapa 0).
//
// O componente `AvatarView` cria um `AvatarRig` por montagem e chama `dispose()` na limpeza. O
// estado da chamada chega por uma função (`inputs`) lida a cada quadro: nada de estado do React por
// quadro. O canvas é criado aqui e removido no fim, porque depois do `forceContextLoss()` o mesmo
// canvas devolveria um contexto morto na remontagem do StrictMode.
//
// Estados (prioridade): finished > speaking > thinking > listening > coach > idle.
//   idle       respira, pisca, balança a cabeça de leve e mexe os olhos de vez em quando
//   listening  o aluno fala (ou é a vez dele): cabeça inclinada, expressão atenta e simpática
//   thinking   o Claude prepara a resposta: olhos para cima e para o lado, cabeça vira um pouco
//   speaking   ela fala: boca pela energia real da voz (lipSync.ts) e um leve aceno. Só começa
//              quando o áudio começa; enquanto o TTS sintetiza, fica a pose de pensar
//   coach      pose calorosa do próprio coach (o rig do papel coach recebe `coach: true`). Na prática é um
//              modificador (a vez do aluno vence), por isso o snapshot também traz `coach`. Desde a
//              etapa 5 quem entrevista nunca recebe `coach`: com o coach na chamada, ela fica em listening
//   finished   chamada encerrada: neutra e calma

import * as THREE from 'three';
import { VRMLookAtBoneApplier, VRMUtils, type VRM, type VRMHumanBoneName } from '@pixiv/three-vrm';
import type { AvatarRigTweaks } from '../../../shared/types';
import { voiceOutput, type VoicePhase } from '../voice';
import { emitAvatarFrame } from './frameTap';
import { FPS_ACTIVE, FPS_IDLE, frameIntervalMs, pixelRatioFor, resolveRigOptions, type AvatarAudio, type AvatarRigOptions, type AvatarRole, type ResolvedRigOptions } from './rigOptions';
import { loadAvatarVrm } from './loadVrm';
import { LIP_TUNING, LipSync, VISEMES, emptyVisemes, type VisemeWeights } from './lipSync';
import type { RigSample } from '../coachStillPolicy';

/** Frames right after the loop (re)starts are not measured: mounting and resuming hitch for 0.1–0.3 s (stage 0). */
const MEASURE_WARMUP_MS = 2_000;
/** Cap on the rAF intervals kept between two drains. */
const MAX_RAF_SAMPLES = 4_000;

export type AvatarState = 'idle' | 'listening' | 'thinking' | 'speaking' | 'coach' | 'finished';
export type FallbackReason = 'webgl' | 'no-model' | 'parse-error' | 'context-lost';
export type AvatarStatus = { kind: 'loading' } | { kind: 'ready' } | { kind: 'fallback'; reason: FallbackReason };

export interface AvatarInputs {
  thinking: boolean;
  phase: VoicePhase;
  coach: boolean;
  finished: boolean;
  studentTurn: boolean;
}

/** `audioStarted`: a voz já começou a sair nesta fala (antes disso a síntese ainda está rodando). */
export function avatarState(i: AvatarInputs, audioStarted = true): AvatarState {
  if (i.finished) return 'finished';
  if (i.phase === 'speaking') return audioStarted ? 'speaking' : 'thinking';
  if (i.thinking) return 'thinking';
  if (i.studentTurn || i.phase === 'listening' || i.phase === 'hearing' || i.phase === 'transcribing') return 'listening';
  if (i.coach) return 'coach';
  return 'idle';
}

/**
 * Pose e expressão de cada estado. Ângulos em radianos: pitch positivo abaixa a cabeça, yaw positivo
 * vira para a direita de quem olha. gazeX/gazeY: rotação dos olhos em graus a partir do contato visual
 * (x para a direita de quem olha, y para cima).
 */
interface Pose {
  yaw: number;
  pitch: number;
  roll: number;
  happy: number;
  relaxed: number;
  gazeX: number;
  gazeY: number;
}

const POSES: Record<AvatarState, Pose> = {
  idle: { yaw: 0, pitch: 0, roll: 0, happy: 0.04, relaxed: 0.1, gazeX: 0, gazeY: 0 },
  coach: { yaw: 0, pitch: 0.02, roll: 0.035, happy: 0.2, relaxed: 0.2, gazeX: 0, gazeY: 0 },
  listening: { yaw: 0.02, pitch: 0.045, roll: 0.075, happy: 0.08, relaxed: 0.22, gazeX: 0, gazeY: 0 },
  thinking: { yaw: 0.13, pitch: -0.07, roll: -0.03, happy: 0, relaxed: 0.06, gazeX: 6, gazeY: 6 },
  speaking: { yaw: 0, pitch: 0, roll: 0.01, happy: 0.08, relaxed: 0.12, gazeX: 0, gazeY: 0 },
  finished: { yaw: 0, pitch: 0, roll: 0, happy: 0, relaxed: 0, gazeX: 0, gazeY: 0 },
};
/** No modo coach a expressão fica um pouco mais calorosa em qualquer estado (menos encerrado). */
const COACH_WARMTH = { happy: 0.1, relaxed: 0.06 };
/** O "joy" do VRoid fecha os olhos: acima disso briga com a piscada e os visemas. */
const MAX_SMILE = 0.3;

/**
 * O lookAt do VRM comprime o ângulo de entrada (rangeMap: ex. 30° → 15–20° no osso do olho). Os
 * desvios do olhar são pensados em graus de olho e multiplicados pelo ganho lido do modelo.
 */
const MAX_GAZE_DEG = 85;
const DEFAULT_ARM_DOWN = 1.22;
/** RMS que conta como "a voz começou" nesta fala. */
const AUDIO_START_RMS = 0.012;

const rand = (a: number, b: number) => a + Math.random() * (b - a);
/** Aproxima `value` de `target` com constante de tempo `tau` (s), independente do fps. */
const damp = (value: number, target: number, tau: number, dt: number) => value + (target - value) * (1 - Math.exp(-dt / tau));

export class AvatarRig {
  private readonly canvas: HTMLCanvasElement;
  private readonly opts: ResolvedRigOptions;
  /** Pausa pedida por quem usa o rig (`pause()`/`resume()`), além da janela escondida e do canvas fora da tela. */
  private held: boolean;
  private renderer: THREE.WebGLRenderer | null = null;
  private scene: THREE.Scene | null = null;
  private camera = new THREE.PerspectiveCamera(22, 1, 0.1, 20);
  private vrm: VRM | null = null;
  private lip: LipSync | null = null;
  private gazeTarget = new THREE.Object3D();
  private gazeDir = new THREE.Vector3();
  private headPos = new THREE.Vector3(0, 1.4, 0);
  /** Altura do topo da cabeça (com cabelo) acima do osso da cabeça, medida no modelo. */
  private headHeight = 0.24;
  private gazeGain = { x: 1, y: 1 };
  private tweaks: AvatarRigTweaks = {};
  private modelId: string | null = null;
  private audioStarted = false;
  private bones: Partial<Record<VRMHumanBoneName, THREE.Object3D | null>> = {};

  private disposed = false;
  private status: AvatarStatus = { kind: 'loading' };
  private raf = 0;
  private lastFrame = 0;
  private t = 0;
  private hidden = document.hidden;
  private offscreen = false;
  /** Caixa com largura ou altura 0 (ex.: a linha do coach recolhida): o IntersectionObserver ainda a dá como visível. */
  private collapsed = false;
  private reduced: MediaQueryList;
  private resizeObs: ResizeObserver;
  private visibleObs: IntersectionObserver;

  // Estado da animação.
  private state: AvatarState = 'idle';
  private stateSince = 0;
  private cur: Pose = { ...POSES.idle };
  private blinkAt = rand(1.5, 4);
  private blinkStart = -1;
  private doubleBlink = false;
  private saccadeAt = rand(1, 3);
  private saccade = new THREE.Vector2();
  private saccadeCur = new THREE.Vector2();
  private glanceUntil = 0;
  private nod = 0;

  // Medidas para o __ilAvatar.
  private maxMouth = 0;
  private frames = 0;
  private fpsWindowStart = performance.now();
  private fps = 0;
  // Frame counters for the coach portrait policy (coachStillPolicy.ts), drained by `drainRigSample`.
  private sample: RigSample = { cap: 0, frames: 0, ms: 0, raf: [] };
  private prevTick = 0;
  private measureFrom = 0;

  constructor(
    private readonly container: HTMLElement,
    private readonly avatarId: string | undefined,
    private readonly inputs: () => AvatarInputs,
    private readonly onStatus: (s: AvatarStatus) => void,
    options: AvatarRigOptions = {},
  ) {
    this.opts = resolveRigOptions(options);
    this.held = this.opts.paused;
    this.canvas = document.createElement('canvas');
    this.canvas.className = this.opts.canvasClassName;
    this.canvas.setAttribute('aria-hidden', 'true');
    container.appendChild(this.canvas);

    this.reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
    this.resizeObs = new ResizeObserver(() => this.resize());
    this.visibleObs = new IntersectionObserver((entries) => {
      this.offscreen = !entries.some((e) => e.isIntersecting);
      this.updateLoop();
    });
    document.addEventListener('visibilitychange', this.onVisibility);
    this.canvas.addEventListener('webglcontextlost', this.onContextLost);
    rigs[this.opts.role] = this;
    void this.init();
  }

  get role(): AvatarRole {
    return this.opts.role;
  }

  /** Para o laço (o último quadro fica na tela). Não libera memória nem o contexto WebGL. */
  pause() {
    if (this.held) return;
    this.held = true;
    this.updateLoop();
  }

  /** Volta a animar (se a janela estiver visível e o canvas na tela). */
  resume() {
    if (!this.held) return;
    this.held = false;
    this.updateLoop();
  }

  get isPaused(): boolean {
    return this.held;
  }

  private onVisibility = () => {
    this.hidden = document.hidden;
    this.updateLoop();
  };

  private onContextLost = (e: Event) => {
    e.preventDefault();
    if (!this.disposed) this.fallback('context-lost');
  };

  private setStatus(s: AvatarStatus) {
    this.status = s;
    if (s.kind === 'fallback') lastFallback[this.opts.role] = s.reason;
    else if (s.kind === 'ready') lastFallback[this.opts.role] = null;
    if (!this.disposed) this.onStatus(s);
  }

  private async init() {
    try {
      this.renderer = new THREE.WebGLRenderer({ canvas: this.canvas, alpha: true, antialias: true, powerPreference: 'default' });
    } catch {
      this.fallback('webgl');
      return;
    }
    this.renderer.setPixelRatio(pixelRatioFor(window.devicePixelRatio, this.opts.maxPixelRatio));
    this.renderer.setClearColor(0x000000, 0);

    const result = await loadAvatarVrm(this.avatarId);
    if (this.disposed) {
      if (result.vrm) VRMUtils.deepDispose(result.vrm.scene);
      return;
    }
    if (!result.vrm) {
      this.fallback(result.reason);
      return;
    }
    this.modelId = result.id;
    this.tweaks = result.rig;
    this.setup(result.vrm);
  }

  private setup(vrm: VRM) {
    this.vrm = vrm;
    const scene = new THREE.Scene();
    this.scene = scene;
    scene.add(vrm.scene);

    // Luz para o fundo escuro do quadro: principal quente pela frente, preenchimento frio e um
    // contorno por trás (o MToon é toon: a luz define mais o lado claro/sombra que o volume).
    const key = new THREE.DirectionalLight(0xfff4ea, 1.9);
    key.position.set(-0.6, 1.9, 2.2);
    const fill = new THREE.DirectionalLight(0xcfe6ff, 0.5);
    fill.position.set(1.2, 1.2, 1.5);
    const rim = new THREE.DirectionalLight(0x9fe3d8, 1.2);
    rim.position.set(0.4, 2.0, -2.0);
    scene.add(key, fill, rim, new THREE.AmbientLight(0xffffff, 0.4));

    const h = vrm.humanoid;
    for (const name of [
      'hips',
      'spine',
      'chest',
      'upperChest',
      'neck',
      'head',
      'leftShoulder',
      'rightShoulder',
      'leftUpperArm',
      'rightUpperArm',
      'leftLowerArm',
      'rightLowerArm',
      'leftHand',
      'rightHand',
    ] as VRMHumanBoneName[]) {
      this.bones[name] = h.getNormalizedBoneNode(name);
    }

    // Olhos seguem um alvo perto da câmera (contato visual + sacadas).
    scene.add(this.gazeTarget);
    if (vrm.lookAt) {
      vrm.lookAt.target = this.gazeTarget;
      vrm.lookAt.autoUpdate = true;
    }

    // Pose de repouso (braços para baixo) antes de medir a cabeça para o enquadramento.
    this.applyRestPose();
    vrm.update(0);
    vrm.scene.updateMatrixWorld(true);
    h.getRawBoneNode('head')?.getWorldPosition(this.headPos);
    // Topo da cabeça pela caixa do modelo (braços já abaixados): enquadra cabeças de proporções
    // diferentes (cartoon ou realista) sem número mágico por modelo.
    const box = new THREE.Box3().setFromObject(vrm.scene);
    if (Number.isFinite(box.max.y)) this.headHeight = THREE.MathUtils.clamp(box.max.y - this.headPos.y, 0.12, 0.45);

    // Ganho do olhar: entrada máxima / saída máxima do rangeMap do lookAt (só no tipo Bone).
    const applier = vrm.lookAt?.applier;
    if (applier instanceof VRMLookAtBoneApplier) {
      const ratio = (m: { inputMaxValue: number; outputScale: number }) => (m.outputScale > 0 ? m.inputMaxValue / m.outputScale : 1);
      this.gazeGain = {
        x: (ratio(applier.rangeMapHorizontalInner) + ratio(applier.rangeMapHorizontalOuter)) / 2,
        y: (ratio(applier.rangeMapVerticalUp) + ratio(applier.rangeMapVerticalDown)) / 2,
      };
    }

    // Lip sync: só escuta a voz deste rig (o AudioContext já existe ou nasce aqui, na chamada).
    try {
      const node = resolveAudio(this.opts.audio);
      if (node) this.lip = new LipSync(node.context as AudioContext, node);
    } catch (e) {
      console.warn('[avatar] lip sync indisponível:', e);
    }

    this.resizeObs.observe(this.container);
    this.visibleObs.observe(this.canvas);
    this.reduced.addEventListener('change', this.onReducedChange);
    this.resize();
    this.state = avatarState(this.inputs(), false);
    this.cur = { ...POSES[this.state] };
    this.frame(0.016);
    this.setStatus({ kind: 'ready' });
    this.updateLoop();
  }

  private onReducedChange = () => {
    // Sem animação contínua: zera os desvios acumulados.
    this.saccade.set(0, 0);
    this.glanceUntil = 0;
  };

  private fallback(reason: FallbackReason) {
    this.releaseGpu();
    this.setStatus({ kind: 'fallback', reason });
  }

  // ---------------------------------------------------------------------------
  // Tamanho e enquadramento.

  private resize() {
    const r = this.renderer;
    if (!r) return;
    const collapsed = this.container.clientWidth === 0 || this.container.clientHeight === 0;
    if (collapsed !== this.collapsed) {
      this.collapsed = collapsed;
      this.updateLoop();
    }
    const w = Math.max(1, this.container.clientWidth);
    const hgt = Math.max(1, this.container.clientHeight);
    r.setSize(w, hgt, false);
    this.camera.aspect = w / hgt;
    this.frameShot();
    // Always redraw: `setSize` clears the buffer, and the ResizeObserver runs after the frame's rAF, so
    // with the loop running a resize (e.g. the grid row animating when the coach joins) would show a
    // blank frame until the next tick.
    if (this.vrm) this.render();
  }

  /** Busto: do meio do peito até um pouco acima da cabeça, com os ombros sempre dentro. */
  private frameShot() {
    const head = this.headPos;
    const hh = this.headHeight;
    const top = head.y + hh * 1.3 + (this.tweaks.frameOffsetY ?? 0);
    const bottom = head.y - hh * 1.6 + (this.tweaks.frameOffsetY ?? 0);
    const halfW = hh * 1.4;
    const halfH = Math.max((top - bottom) / 2, halfW / this.camera.aspect);
    const centerY = (top + bottom) / 2 + (halfH - (top - bottom) / 2) * 0.5;
    const dist = halfH / Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2));
    this.camera.position.set(head.x, centerY, head.z + dist);
    this.camera.lookAt(head.x, centerY, head.z);
    this.camera.updateProjectionMatrix();
  }

  // ---------------------------------------------------------------------------
  // Laço de quadros: pausa com a janela escondida, o canvas fora da tela, a caixa recolhida ou `pause()`.

  private running(): boolean {
    return this.raf !== 0;
  }

  private paused(): boolean {
    return this.disposed || this.held || this.status.kind !== 'ready' || this.hidden || this.offscreen || this.collapsed;
  }

  private updateLoop() {
    if (this.paused()) {
      if (this.raf) cancelAnimationFrame(this.raf);
      this.raf = 0;
      return;
    }
    if (!this.raf) {
      this.lastFrame = performance.now();
      this.prevTick = 0;
      this.measureFrom = this.lastFrame + MEASURE_WARMUP_MS;
      this.raf = requestAnimationFrame(this.tick);
    }
  }

  private tick = (now: number) => {
    this.raf = 0;
    if (this.paused()) return;
    this.raf = requestAnimationFrame(this.tick);
    const active =
      this.state === 'speaking' || (this.lip?.mouth ?? 0) > 0.01 || this.t - this.stateSince < 1.2 || this.blinkStart >= 0;
    const interval = frameIntervalMs(active, this.opts.maxFps);
    // Measured only at the rig's top cap (the interviewer while speaking at 60, the coach always at 30):
    // a window mixing the 60 and 30 caps would read slow on a healthy machine.
    const dt = this.prevTick ? now - this.prevTick : 0;
    this.prevTick = now;
    const top = Math.min(FPS_ACTIVE, this.opts.maxFps);
    const cap = Math.min(active ? FPS_ACTIVE : FPS_IDLE, this.opts.maxFps);
    const counting = dt > 0 && now >= this.measureFrom && cap === top && (top <= FPS_IDLE || this.state === 'speaking');
    if (counting) {
      const m = this.sample;
      if (m.cap !== top) this.sample = { cap: top, frames: 0, ms: 0, raf: [] };
      this.sample.ms += dt;
      if (this.sample.raf.length < MAX_RAF_SAMPLES) this.sample.raf.push(dt);
    }
    const elapsed = now - this.lastFrame;
    if (elapsed < interval - 4) return;
    this.lastFrame = now;
    this.frame(Math.min(elapsed / 1000, 0.1));
    if (counting) this.sample.frames++;
    this.frames++;
    if (now - this.fpsWindowStart >= 1000) {
      this.fps = Math.round((this.frames * 1000) / (now - this.fpsWindowStart));
      this.frames = 0;
      this.fpsWindowStart = now;
    }
  };

  private render() {
    if (!this.renderer || !this.scene) return;
    this.renderer.render(this.scene, this.camera);
    // Gravação (Fase 6): copia o quadro agora, enquanto o buffer do WebGL ainda vale.
    emitAvatarFrame(this.canvas, this.opts.role);
  }

  // ---------------------------------------------------------------------------
  // Animação.

  private applyRestPose() {
    const b = this.bones;
    // Ossos normalizados de um VRM 0.0 ficam no referencial dele (de frente para -Z; o rotateVRM0
    // gira a cena inteira): o braço esquerdo aponta para -X, e girar em +Z o abaixa.
    const down = this.tweaks.armDown ?? DEFAULT_ARM_DOWN;
    b.leftUpperArm?.rotation.set(0, 0, down);
    b.rightUpperArm?.rotation.set(0, 0, -down);
    // Cotovelos um pouco dobrados para a frente, mãos relaxadas.
    b.leftLowerArm?.rotation.set(0, -0.32, 0);
    b.rightLowerArm?.rotation.set(0, 0.32, 0);
    b.leftHand?.rotation.set(0, 0, 0.08);
    b.rightHand?.rotation.set(0, 0, -0.08);
  }

  private frame(dt: number) {
    const vrm = this.vrm;
    if (!vrm) return;
    this.t += dt;
    const t = this.t;
    const reduced = this.reduced.matches;
    const inp = this.inputs();

    // A fala só vira "speaking" quando a voz sai de fato (o TTS pode levar 1–2 s antes).
    if (inp.phase !== 'speaking') this.audioStarted = false;
    else if (!this.lip || this.lip.rms > AUDIO_START_RMS) this.audioStarted = true;
    const next = forcedState[this.opts.role] ?? avatarState(inp, this.audioStarted);
    if (next !== this.state) {
      this.state = next;
      this.stateSince = t;
      if (next === 'thinking') this.saccade.set(0, 0);
    }

    // Lip sync (energia real da voz). Com movimento reduzido a boca mexe menos, mas mexe.
    this.lip?.update(dt, reduced ? 0.55 : 1);
    const mouth = this.lip?.mouth ?? 0;
    if (mouth > this.maxMouth) this.maxMouth = mouth;

    // Pose alvo do estado (+ calor do modo coach).
    const target = { ...POSES[this.state] };
    if (inp.coach && this.state !== 'finished' && this.state !== 'coach') {
      target.happy += COACH_WARMTH.happy;
      target.relaxed += COACH_WARMTH.relaxed;
    }
    const tau = this.state === 'thinking' ? 0.45 : 0.35;
    const c = this.cur;
    for (const k of Object.keys(c) as (keyof Pose)[]) c[k] = damp(c[k], target[k], tau, dt);

    // Movimento contínuo (some com prefers-reduced-motion).
    const calm = this.state === 'finished' ? 0.5 : 1;
    let swayYaw = 0;
    let swayPitch = 0;
    let swayRoll = 0;
    let breath = 0;
    if (!reduced) {
      swayYaw = (0.022 * Math.sin(t * 0.47) + 0.01 * Math.sin(t * 1.13 + 1.7)) * calm;
      swayPitch = (0.014 * Math.sin(t * 0.61 + 0.4) + 0.006 * Math.sin(t * 1.7)) * calm;
      swayRoll = 0.012 * Math.sin(t * 0.37 + 2.1) * calm;
      const period = this.state === 'speaking' ? 3.6 : this.state === 'finished' ? 5 : 4.3;
      breath = Math.sin((t * Math.PI * 2) / period);
      // Aceno leve acompanhando a energia da fala.
      this.nod = damp(this.nod, mouth * 0.05, 0.12, dt);
    } else {
      this.nod = 0;
    }

    const yaw = c.yaw + swayYaw;
    // No referencial do VRM 0.0 girar em +X levanta a cabeça: o sinal inverte aqui.
    const pitch = -(c.pitch + swayPitch + this.nod);
    const roll = c.roll + swayRoll;
    const b = this.bones;
    this.applyRestPose();
    b.spine?.rotation.set(0.01 * breath, 0, 0);
    (b.upperChest ?? b.chest)?.rotation.set(-0.016 * breath, 0, 0);
    b.leftShoulder?.rotation.set(0, 0, 0.012 * breath);
    b.rightShoulder?.rotation.set(0, 0, -0.012 * breath);
    // A virada se divide entre pescoço e cabeça para não parecer um boneco.
    b.neck?.rotation.set(pitch * 0.4, yaw * 0.4, roll * 0.4);
    b.head?.rotation.set(pitch * 0.6, yaw * 0.6, roll * 0.6);

    // Olhar: alvo perto da câmera + sacadas pequenas e, às vezes, uma olhada rápida para o lado.
    if (!reduced && this.state !== 'thinking' && this.state !== 'finished' && t >= this.saccadeAt) {
      const glance = this.state === 'idle' && Math.random() < 0.12;
      if (glance) {
        this.saccade.set(rand(-1, 1) > 0 ? rand(2.5, 4) : -rand(2.5, 4), rand(-0.8, 1));
        this.glanceUntil = t + rand(0.6, 1.1);
        this.saccadeAt = this.glanceUntil + rand(0.8, 2);
      } else {
        this.saccade.set(rand(-1.2, 1.2), rand(-0.8, 0.8));
        this.saccadeAt = t + rand(0.8, 3.2);
      }
    }
    if (this.glanceUntil && t > this.glanceUntil) {
      this.glanceUntil = 0;
      this.saccade.set(0, 0);
    }
    if (reduced || this.state === 'finished') this.saccade.set(0, 0);
    // Sacadas são rápidas (quase instantâneas); o olhar de pensar vem mais devagar pelo `cur`.
    this.saccadeCur.x = damp(this.saccadeCur.x, this.saccade.x, 0.035, dt);
    this.saccadeCur.y = damp(this.saccadeCur.y, this.saccade.y, 0.035, dt);
    // Alvo numa direção (a partir da cabeça) que dá esse giro de olho: 0° = olhar para a câmera.
    const toCam = this.gazeDir.subVectors(this.camera.position, this.headPos);
    const dist = toCam.length();
    const baseYaw = Math.atan2(toCam.x, toCam.z);
    const basePitch = Math.asin(THREE.MathUtils.clamp(toCam.y / dist, -1, 1));
    const lim = THREE.MathUtils.degToRad(MAX_GAZE_DEG);
    const gy = THREE.MathUtils.clamp(baseYaw + THREE.MathUtils.degToRad((c.gazeX + this.saccadeCur.x) * this.gazeGain.x), -lim, lim);
    const gp = THREE.MathUtils.clamp(basePitch + THREE.MathUtils.degToRad((c.gazeY + this.saccadeCur.y) * this.gazeGain.y), -lim, lim);
    this.gazeTarget.position.set(
      this.headPos.x + dist * Math.sin(gy) * Math.cos(gp),
      this.headPos.y + dist * Math.sin(gp),
      this.headPos.z + dist * Math.cos(gy) * Math.cos(gp),
    );
    this.gazeTarget.updateMatrixWorld();

    // Piscadas aleatórias (às vezes duplas); continuam com movimento reduzido.
    let blink = 0;
    if (this.blinkStart < 0 && t >= this.blinkAt) {
      this.blinkStart = t;
      this.doubleBlink = Math.random() < 0.15;
    }
    if (this.blinkStart >= 0) {
      const dur = 0.17;
      const p = (t - this.blinkStart) / dur;
      if (p >= 1) {
        if (this.doubleBlink) {
          this.doubleBlink = false;
          this.blinkStart = t + 0.08;
        } else {
          this.blinkStart = -1;
          this.blinkAt = t + rand(2.2, 5.8);
        }
      } else if (p >= 0) {
        blink = p < 0.4 ? p / 0.4 : 1 - (p - 0.4) / 0.6;
      }
    }

    // Expressões: sorriso menor com a boca aberta (o "joy" fecha os olhos e deforma os visemas).
    const em = vrm.expressionManager;
    if (em) {
      const smileScale = 1 - Math.min(1, mouth * 1.4) * 0.6;
      em.setValue('happy', Math.min(MAX_SMILE, Math.max(0, c.happy)) * smileScale);
      em.setValue('relaxed', Math.min(MAX_SMILE, Math.max(0, c.relaxed)) * smileScale);
      em.setValue('blink', Math.min(1, blink));
      const v: VisemeWeights = this.lip?.visemes ?? emptyVisemes();
      for (const name of VISEMES) em.setValue(name, v[name]);
    }

    vrm.update(Math.min(dt, 0.05));
    this.render();
  }

  // ---------------------------------------------------------------------------
  // Depuração e limpeza.

  snapshot() {
    const v = this.lip?.visemes ?? emptyVisemes();
    const snap = {
      role: this.opts.role,
      loaded: this.status.kind === 'ready',
      fallback: this.status.kind === 'fallback',
      fallbackReason: this.status.kind === 'fallback' ? this.status.reason : null,
      state: this.status.kind === 'ready' ? this.state : null,
      mouth: Number((this.lip?.mouth ?? 0).toFixed(3)),
      maxMouthSinceLastSnapshot: Number(this.maxMouth.toFixed(3)),
      visemes: Object.fromEntries(VISEMES.map((k) => [k, Number(v[k].toFixed(3))])),
      fps: this.running() ? this.fps : 0,
      paused: this.status.kind === 'ready' && this.paused(),
      held: this.held,
      maxFps: this.opts.maxFps,
      pixelRatio: this.renderer ? this.renderer.getPixelRatio() : 0,
      reducedMotion: this.reduced.matches,
      lipSync: this.lip !== null,
      coach: this.inputs().coach,
      audioStarted: this.audioStarted,
      avatarId: this.modelId,
      gazeGain: { x: Number(this.gazeGain.x.toFixed(2)), y: Number(this.gazeGain.y.toFixed(2)) },
      headHeight: Number(this.headHeight.toFixed(3)),
    };
    this.maxMouth = this.lip?.mouth ?? 0;
    return snap;
  }

  /** Frames and rAF intervals measured since the last call (see `tick`), then starts over. */
  drainSample(): RigSample {
    const s = this.sample;
    this.sample = { cap: s.cap, frames: 0, ms: 0, raf: [] };
    return s;
  }

  private releaseGpu() {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.lip?.dispose();
    this.lip = null;
    if (this.vrm) {
      this.scene?.remove(this.vrm.scene);
      VRMUtils.deepDispose(this.vrm.scene);
      this.vrm = null;
    }
    this.scene = null;
    const r = this.renderer;
    this.renderer = null;
    if (r) {
      this.canvas.removeEventListener('webglcontextlost', this.onContextLost);
      r.renderLists.dispose();
      r.dispose();
      r.forceContextLoss();
    }
    this.canvas.remove();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    document.removeEventListener('visibilitychange', this.onVisibility);
    this.reduced.removeEventListener('change', this.onReducedChange);
    this.resizeObs.disconnect();
    this.visibleObs.disconnect();
    this.releaseGpu();
    if (rigs[this.opts.role] === this) rigs[this.opts.role] = null;
  }
}


/**
 * O nó que o lip sync escuta: o sub-barramento do papel (`voiceOutput`), só a voz daquele participante.
 * Assim a boca de quem entrevista fica parada enquanto o coach fala, e vice-versa.
 */
function resolveAudio(audio: AvatarAudio): AudioNode | null {
  if (typeof audio === 'function') return audio();
  if (typeof audio === 'string') return voiceOutput(audio).node;
  return audio;
}

// ---------------------------------------------------------------------------
// Gancho de teste (só em desenvolvimento), para o IL_SCRIPT: `{"eval":"window.__ilAvatar.snapshot()"}`.
// snapshot(role = 'interviewer') devolve { mounted, role, loaded, fallback, fallbackReason, state
// (idle|listening|thinking|speaking|coach|finished), mouth (0..1 agora), maxMouthSinceLastSnapshot
// (zera a cada leitura), visemes (aa/ih/ou/ee/oh), fps, paused (laço parado por qualquer motivo), held
// (pause() pedido), maxFps, pixelRatio, reducedMotion, lipSync, coach (modo coach ligado),
// audioStarted, avatarId, gazeGain, headHeight }. Sem o rig do papel, `mounted: false`. Sem argumento,
// é sempre quem entrevista (os scripts e e2e de antes seguem valendo).
// Por papel: `__ilAvatar.interviewer` e `__ilAvatar.coach` têm snapshot(), forceState(), pause() e
// resume(); `roles()` lista os rigs montados. tune({ fullAt, ... }) muda os ajustes do lip sync na hora
// (LIP_TUNING, comuns a todos) e devolve os valores atuais. forceState('thinking', role?) prende um
// estado (para prints); forceState(null, role?) solta.

const ROLES: readonly AvatarRole[] = ['interviewer', 'coach'];
const rigs: Record<AvatarRole, AvatarRig | null> = { interviewer: null, coach: null };
const lastFallback: Record<AvatarRole, FallbackReason | null> = { interviewer: null, coach: null };
/** Só dev: força um estado por papel (prints e testes); null volta ao normal. */
const forcedState: Record<AvatarRole, AvatarState | null> = { interviewer: null, coach: null };

/** What the `role` rig measured since the last drain (null without a rig). Only for the coach portrait policy. */
export function drainRigSample(role: AvatarRole): RigSample | null {
  return rigs[role]?.drainSample() ?? null;
}

const roleOf = (role: unknown): AvatarRole => (role === 'coach' ? 'coach' : 'interviewer');

function snapshotOf(role: AvatarRole) {
  const rig = rigs[role];
  if (rig) return { mounted: true, ...rig.snapshot() };
  return {
    mounted: false,
    role,
    loaded: false,
    fallback: lastFallback[role] !== null,
    fallbackReason: lastFallback[role],
    state: null,
    mouth: 0,
    maxMouthSinceLastSnapshot: 0,
    visemes: emptyVisemes(),
    fps: 0,
    paused: true,
    reducedMotion: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    lipSync: false,
    coach: false,
    audioStarted: false,
    avatarId: null,
  };
}

function forceStateOf(state: AvatarState | null, role: AvatarRole) {
  forcedState[role] = state && state in POSES ? state : null;
  return forcedState[role];
}

if (import.meta.env.DEV) {
  const perRole = (role: AvatarRole) => ({
    snapshot: () => snapshotOf(role),
    forceState: (state: AvatarState | null) => forceStateOf(state, role),
    pause: () => (rigs[role]?.pause(), snapshotOf(role)),
    resume: () => (rigs[role]?.resume(), snapshotOf(role)),
  });
  (window as unknown as { __ilAvatar: unknown }).__ilAvatar = {
    interviewer: perRole('interviewer'),
    coach: perRole('coach'),
    roles: () => ROLES.filter((r) => rigs[r] !== null),
    snapshot: (role?: AvatarRole) => snapshotOf(roleOf(role)),
    /** Força um estado (idle|listening|thinking|speaking|coach|finished) ou null para voltar ao normal. */
    forceState: (state: AvatarState | null, role?: AvatarRole) => forceStateOf(state, roleOf(role)),
    tune: (patch: Partial<typeof LIP_TUNING> = {}) => {
      for (const [k, v] of Object.entries(patch)) {
        if (k in LIP_TUNING && typeof v === 'number') (LIP_TUNING as Record<string, number>)[k] = v;
      }
      return { ...LIP_TUNING };
    },
  };
}
