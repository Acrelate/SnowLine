/**
 * 程序化音频引擎：全部用 Web Audio 实时合成，无任何音频文件。
 * 风声 = 带通白噪声（随速度）；滑行 = 低通噪声；压刃 = 高通噪声；
 * 事件音（起跳 / 落地 / UI）为一次性合成。
 */
export interface AudioParams {
  speed01: number; // 0..1
  grounded: boolean;
  air01: number; // 腾空 0..1
  carve01: number; // 压刃强度
  brake01: number; // 搓雪强度
  night01: number; // 夜晚程度（氛围垫音）
}

export class SkiAudio {
  muted = false;
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private windG: GainNode | null = null;
  private windF: BiquadFilterNode | null = null;
  private slideG: GainNode | null = null;
  private slideF: BiquadFilterNode | null = null;
  private carveG: GainNode | null = null;
  private carveF: BiquadFilterNode | null = null;
  private droneG: GainNode | null = null;
  private oscA: OscillatorNode | null = null;
  private oscB: OscillatorNode | null = null;
  private noise: AudioBuffer | null = null;

  /** 必须由用户手势触发 */
  start() {
    if (this.ctx) {
      void this.ctx.resume();
      return;
    }
    const ctx = new AudioContext();
    this.ctx = ctx;
    this.master = ctx.createGain();
    this.master.gain.value = this.muted ? 0 : 1;
    this.master.connect(ctx.destination);

    // 2 秒白噪声循环
    const len = ctx.sampleRate * 2;
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    this.noise = buf;

    const loop = (filter: BiquadFilterNode, gain: GainNode) => {
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.loop = true;
      src.connect(filter).connect(gain).connect(this.master!);
      src.start();
    };

    this.windF = ctx.createBiquadFilter();
    this.windF.type = "bandpass";
    this.windF.frequency.value = 500;
    this.windF.Q.value = 0.8;
    this.windG = ctx.createGain();
    this.windG.gain.value = 0;
    loop(this.windF, this.windG);

    this.slideF = ctx.createBiquadFilter();
    this.slideF.type = "lowpass";
    this.slideF.frequency.value = 700;
    this.slideG = ctx.createGain();
    this.slideG.gain.value = 0;
    loop(this.slideF, this.slideG);

    this.carveF = ctx.createBiquadFilter();
    this.carveF.type = "highpass";
    this.carveF.frequency.value = 1600;
    this.carveG = ctx.createGain();
    this.carveG.gain.value = 0;
    loop(this.carveF, this.carveG);

    // 氛围垫音：两支失谐正弦，非常轻
    this.droneG = ctx.createGain();
    this.droneG.gain.value = 0.018;
    this.droneG.connect(this.master);
    this.oscA = ctx.createOscillator();
    this.oscA.type = "sine";
    this.oscA.frequency.value = 110;
    this.oscB = ctx.createOscillator();
    this.oscB.type = "sine";
    this.oscB.frequency.value = 164.8;
    this.oscB.detune.value = 6;
    this.oscA.connect(this.droneG);
    this.oscB.connect(this.droneG);
    this.oscA.start();
    this.oscB.start();
  }

  update(p: AudioParams) {
    const ctx = this.ctx;
    if (!ctx) return;
    const at = (node: AudioParam, v: number, tc = 0.08) => node.setTargetAtTime(v, ctx.currentTime, tc);

    const wind = 0.05 + 0.62 * p.speed01 * p.speed01 + p.air01 * 0.3;
    at(this.windG!.gain, wind);
    at(this.windF!.frequency, 380 + 1500 * p.speed01, 0.15);

    const slide = p.grounded ? 0.1 + 0.42 * p.speed01 : 0.02;
    at(this.slideG!.gain, slide);
    at(this.slideF!.frequency, 480 + 2200 * p.speed01, 0.15);

    const carve = p.grounded ? p.carve01 * (0.1 + 0.5 * p.speed01) : 0;
    at(this.carveG!.gain, carve, 0.05);
    at(
      this.carveF!.frequency,
      1200 + 1800 * p.carve01 + Math.sin(ctx.currentTime * 7.3) * 250 * p.carve01,
      0.05,
    );

    at(this.droneG!.gain, 0.012 + 0.02 * p.night01, 0.6);
    if (this.oscA) at(this.oscA.frequency, 110 - 30 * p.night01, 0.8);
  }

  /** 起跳 / 低空掠过 */
  whoosh(v = 1) {
    const ctx = this.ctx;
    if (!ctx || this.muted) return;
    const t = ctx.currentTime;
    const src = ctx.createBufferSource();
    src.buffer = this.noise;
    const f = ctx.createBiquadFilter();
    f.type = "bandpass";
    f.Q.value = 1.4;
    f.frequency.setValueAtTime(500, t);
    f.frequency.exponentialRampToValueAtTime(2600, t + 0.28);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.3 * v, t + 0.07);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.4);
    src.connect(f).connect(g).connect(this.master!);
    src.start(t);
    src.stop(t + 0.45);
  }

  /** 落地闷响 + 压雪 */
  thump(v = 1) {
    const ctx = this.ctx;
    if (!ctx || this.muted) return;
    const t = ctx.currentTime;
    const osc = ctx.createOscillator();
    osc.type = "sine";
    osc.frequency.setValueAtTime(150, t);
    osc.frequency.exponentialRampToValueAtTime(42, t + 0.22);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.55 * v, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.26);
    osc.connect(g).connect(this.master!);
    osc.start(t);
    osc.stop(t + 0.3);

    const src = ctx.createBufferSource();
    src.buffer = this.noise;
    const f = ctx.createBiquadFilter();
    f.type = "lowpass";
    f.frequency.value = 900;
    const ng = ctx.createGain();
    ng.gain.setValueAtTime(0.3 * v, t);
    ng.gain.exponentialRampToValueAtTime(0.001, t + 0.18);
    src.connect(f).connect(ng).connect(this.master!);
    src.start(t);
    src.stop(t + 0.2);
  }

  /** 撞树 */
  crash() {
    this.thump(1.4);
    const ctx = this.ctx;
    if (!ctx || this.muted) return;
    const t = ctx.currentTime;
    const osc = ctx.createOscillator();
    osc.type = "sawtooth";
    osc.frequency.setValueAtTime(220, t);
    osc.frequency.exponentialRampToValueAtTime(60, t + 0.35);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.22, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.4);
    const f = ctx.createBiquadFilter();
    f.type = "lowpass";
    f.frequency.value = 1200;
    osc.connect(f).connect(g).connect(this.master!);
    osc.start(t);
    osc.stop(t + 0.45);
  }

  click() {
    const ctx = this.ctx;
    if (!ctx || this.muted) return;
    const t = ctx.currentTime;
    const osc = ctx.createOscillator();
    osc.type = "square";
    osc.frequency.value = 740;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.12, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.07);
    osc.connect(g).connect(this.master!);
    osc.start(t);
    osc.stop(t + 0.08);
  }

  /** 越过时段 / 里程碑的一声风铃 */
  chime() {
    const ctx = this.ctx;
    if (!ctx || this.muted) return;
    const t = ctx.currentTime;
    [880, 1174.7, 1567].forEach((f, i) => {
      const osc = ctx.createOscillator();
      osc.type = "sine";
      osc.frequency.value = f;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t + i * 0.09);
      g.gain.exponentialRampToValueAtTime(0.14, t + i * 0.09 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + i * 0.09 + 0.9);
      osc.connect(g).connect(this.master!);
      osc.start(t + i * 0.09);
      osc.stop(t + i * 0.09 + 1);
    });
  }

  toggleMute(): boolean {
    this.muted = !this.muted;
    if (this.master && this.ctx) {
      this.master.gain.setTargetAtTime(this.muted ? 0 : 1, this.ctx.currentTime, 0.03);
    }
    return this.muted;
  }
}
