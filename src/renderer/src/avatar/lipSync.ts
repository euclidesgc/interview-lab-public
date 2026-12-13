// Lip sync de um participante: lê a energia da voz dele no sub-barramento do papel (`voiceOutput(role)`) e transforma em
// abertura de boca e numa aproximação simples dos visemas (aa, ih, ou, ee, oh).
//
// O analisador só "escuta" o nó: `node.connect(analyser)` e nada mais. Ele nunca vai para o
// alto-falante, e a desconexão tira só esta ligação (um `node.disconnect()` sem argumento cortaria
// a voz da entrevistadora). No Chromium o AnalyserNode processa mesmo sem saída ligada.

export type Viseme = 'aa' | 'ih' | 'ou' | 'ee' | 'oh';
export const VISEMES: readonly Viseme[] = ['aa', 'ih', 'ou', 'ee', 'oh'];

export type VisemeWeights = Record<Viseme, number>;

export const emptyVisemes = (): VisemeWeights => ({ aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 });

/**
 * Ajustes do lip sync (RMS da voz em float). As vozes chegam com volumes diferentes (de uma voz do
 * Kokoro para outra), então a abertura é relativa a um pico que se adapta devagar
 * (controle automático de ganho): fala normal abre pela metade, só os picos abrem tudo.
 */
export const LIP_TUNING = {
  /** Abaixo disso de RMS é silêncio (ruído de fundo, cauda das frases): a boca fica fechada. */
  floor: 0.008,
  /** Pico de referência inicial e mínimo (evita aumentar ruído baixo até abrir a boca). */
  refStart: 0.12,
  refMin: 0.04,
  /** O pico de referência sobe rápido e desce devagar (s), só enquanto há voz. */
  refAttack: 0.05,
  refRelease: 4,
  /**
   * Nível (em frações do pico) que abriria a boca toda. Acima de 1: só o ataque de um pico novo
   * chega ao máximo. Medido com o Kokoro (e com a voz do macOS da versão desktop): boca ≥ 0,95 em 0–2% das amostras com voz.
   */
  fullAt: 1.1,
  /** Curva da abertura (<1 abre mais nos níveis médios e comprime os picos). */
  curve: 0.75,
  /** Constantes de tempo (s) da suavização: abre rápido, fecha um pouco mais devagar. */
  attack: 0.035,
  release: 0.09,
  /** Os visemas mudam mais devagar que a abertura, para a boca não "piscar" de forma. */
  shape: 0.08,
};

export class LipSync {
  private analyser: AnalyserNode;
  private time: Float32Array<ArrayBuffer>;
  private freq: Uint8Array<ArrayBuffer>;
  private binHz: number;
  private connected = true;
  /** Abertura atual (0..1), já suavizada. */
  mouth = 0;
  /** Pesos dos visemas (0..1) já multiplicados pela abertura. */
  readonly visemes: VisemeWeights = emptyVisemes();
  private shape: VisemeWeights = { aa: 1, ih: 0, ou: 0, ee: 0, oh: 0 };
  /** Pico de RMS recente (referência do ganho automático). */
  private ref = LIP_TUNING.refStart;
  /** RMS do último quadro (sem suavização), para saber se há voz agora. */
  rms = 0;

  constructor(
    context: AudioContext,
    private readonly source: AudioNode,
  ) {
    this.analyser = context.createAnalyser();
    this.analyser.fftSize = 1024;
    this.analyser.smoothingTimeConstant = 0.5;
    this.time = new Float32Array(this.analyser.fftSize);
    this.freq = new Uint8Array(this.analyser.frequencyBinCount);
    this.binHz = context.sampleRate / this.analyser.fftSize;
    source.connect(this.analyser);
  }

  /** Média da magnitude (0..255) entre duas frequências. */
  private band(fromHz: number, toHz: number): number {
    const a = Math.max(1, Math.floor(fromHz / this.binHz));
    const b = Math.min(this.freq.length - 1, Math.ceil(toHz / this.binHz));
    let sum = 0;
    for (let i = a; i <= b; i++) sum += this.freq[i];
    return sum / Math.max(1, b - a + 1);
  }

  /** Lê o áudio do quadro e atualiza `mouth` e `visemes`. `scale` reduz o movimento (movimento reduzido). */
  update(dt: number, scale = 1): void {
    if (!this.connected) return;
    this.analyser.getFloatTimeDomainData(this.time);
    let sum = 0;
    for (let i = 0; i < this.time.length; i++) sum += this.time[i] * this.time[i];
    const rms = Math.sqrt(sum / this.time.length);
    this.rms = rms;
    // Ganho automático: o pico de referência acompanha a voz atual (não muda no silêncio).
    if (rms > LIP_TUNING.floor * 2) {
      const tauRef = rms > this.ref ? LIP_TUNING.refAttack : LIP_TUNING.refRelease;
      this.ref = Math.max(LIP_TUNING.refMin, this.ref + (rms - this.ref) * (1 - Math.exp(-dt / tauRef)));
    }
    const full = Math.max(LIP_TUNING.floor * 2, this.ref * LIP_TUNING.fullAt);
    const target = Math.min(1, Math.max(0, (rms - LIP_TUNING.floor) / (full - LIP_TUNING.floor))) ** LIP_TUNING.curve * scale;
    const tau = target > this.mouth ? LIP_TUNING.attack : LIP_TUNING.release;
    this.mouth += (target - this.mouth) * (1 - Math.exp(-dt / tau));
    if (this.mouth < 0.002) this.mouth = 0;

    // Forma da boca pelo espectro: grave dominante puxa para "ou/oh", agudo para "ih/ee",
    // o meio fica no "aa". Só uma aproximação estável, não reconhecimento de fonemas.
    const want: VisemeWeights = { aa: 1, ih: 0, ou: 0, ee: 0, oh: 0 };
    if (target > 0.05) {
      this.analyser.getByteFrequencyData(this.freq);
      const low = this.band(250, 800);
      const mid = this.band(800, 1800);
      const high = this.band(1800, 4500);
      const total = low + mid + high + 1e-3;
      const lo = low / total;
      const hi = high / total;
      want.aa = 0.55;
      want.oh = Math.max(0, lo - 0.45) * 2.2;
      want.ou = Math.max(0, lo - 0.6) * 2.5;
      want.ih = Math.max(0, hi - 0.22) * 2.4;
      want.ee = Math.max(0, hi - 0.3) * 2.4;
    }
    const total = VISEMES.reduce((s, v) => s + want[v], 0) || 1;
    const k = 1 - Math.exp(-dt / LIP_TUNING.shape);
    for (const v of VISEMES) {
      this.shape[v] += (want[v] / total - this.shape[v]) * k;
      // A soma fica abaixo de 1: os visemas do VRoid somados passam do limite e deformam o rosto.
      this.visemes[v] = this.shape[v] * this.mouth * 0.9;
    }
  }

  dispose(): void {
    if (!this.connected) return;
    this.connected = false;
    try {
      this.source.disconnect(this.analyser);
    } catch {
      // já desligado
    }
    this.mouth = 0;
    for (const v of VISEMES) this.visemes[v] = 0;
  }
}
