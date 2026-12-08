import { fbm } from "../noise";

/**
 * GPU 模式地形 v2 —— 跑道牌组系统（原创实现）。
 * 设计思路致谢：huiskylabs/cold-smoke (MIT) 的「跑道类型牌组」概念——
 * 跑道由洗牌决定的类型序列驱动，每段有 S 弯、宽度、树密度与特征；
 * 中心线由航向角积分而成，烘进 GPU storage buffer，物理与渲染共用。
 *
 * 单位：内部米制。玩家沿 -Z 下滑，forward s = -z。
 */

export const DECK_TYPES = [
  "bowl", "corridor", "steeps", "glade", "kickers",
  "gully", "ridge", "moguls", "powder", "rollers",
] as const;
type DeckType = (typeof DECK_TYPES)[number];

/** 慢速类型：不许连着出现 */
const SLOW: Record<string, 1> = { glade: 1, moguls: 1, rollers: 1, powder: 1 };
/** 出现两次的类型 */
const TWICE: Record<string, 1> = { steeps: 1, kickers: 1 };

/** 每类跑道的秒数 → 米（按各自典型巡航速度折算，自有取值） */
const SEC_M: Record<DeckType, number> = {
  bowl: 24, corridor: 15, steeps: 26, glade: 13, kickers: 21,
  gully: 17, ridge: 21, moguls: 9, powder: 20, rollers: 14,
};

/** 每类跑道的特征参数（自有取值）：grade 增量 / 宽度 / S弯振幅 / S弯波长 / 起伏 / 树密度 */
const PARAMS: Record<DeckType, { grade: number; width: number; wind: number; lam: number; bump: number; enc: number }> = {
  bowl:     { grade: 0.22, width: 190, wind: 0.16, lam: 520, bump: 0.4, enc: 0.0 },
  corridor: { grade: 0.3,  width: 46,  wind: 0.55, lam: 210, bump: 0.5, enc: 0.9 },
  steeps:   { grade: 0.46, width: 130, wind: 0.12, lam: 420, bump: 0.3, enc: 0.25 },
  glade:    { grade: 0.28, width: 90,  wind: 0.3,  lam: 260, bump: 0.6, enc: 0.65 },
  kickers:  { grade: 0.34, width: 110, wind: 0.1,  lam: 380, bump: 2.6, enc: 0.3 },
  gully:    { grade: 0.32, width: 55,  wind: 0.35, lam: 330, bump: 0.4, enc: 0.7 },
  ridge:    { grade: 0.36, width: 70,  wind: 0.2,  lam: 600, bump: 0.5, enc: 0.15 },
  moguls:   { grade: 0.26, width: 80,  wind: 0.25, lam: 300, bump: 1.5, enc: 0.35 },
  powder:   { grade: 0.4,  width: 160, wind: 0.14, lam: 460, bump: 0.3, enc: 0.1 },
  rollers:  { grade: 0.3,  width: 95,  wind: 0.22, lam: 240, bump: 1.9, enc: 0.3 },
};

/** 洗牌发牌（原创实现，规则同思路：慢型不相邻、重复间隔、开头 bowl 且早段有 steeps） */
function dealDeck(prevJoin: string): DeckType[] {
  const deck: DeckType[] = ["steeps", "glade", "kickers", "moguls", "gully", "rollers", "steeps", "bowl", "powder", "kickers", "ridge"];
  const hand: DeckType[] = ["bowl"];
  const dealt: DeckType[] = [];
  for (let guard = 0; guard < 800 && dealt.length < 11; guard++) {
    const pool = deck.filter((t) => t !== "bowl" || dealt.length === 0);
    // 洗牌
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    const fits = (t: DeckType, i: number): boolean => {
      const p = (i > 0 ? hand[i - 1] : dealt[dealt.length - 1] ?? prevJoin) as DeckType;
      if (SLOW[t] && SLOW[p]) return false;
      const look = TWICE[t] ? 3 : 5;
      const recent = [...dealt, ...hand].slice(-look);
      if (recent.includes(t)) return false;
      if (TWICE[t] && hand.includes(t) && i < 5) return false;
      return true;
    };
    for (const t of pool) {
      if (fits(t, hand.length)) hand.push(t);
    }
    const next = hand.shift();
    if (next && !dealt.includes(next)) dealt.push(next);
    if (hand.length && dealt.length >= 11) break;
    // 简化：一次洗牌不够就再洗
    if (guard > 700) break;
  }
  while (dealt.length < 11) dealt.push(DECK_TYPES[(dealt.length * 3 + 1) % 10] as DeckType);
  return dealt;
}

/* ---------- 跑道缓冲：每 STEP 米一个采样点，两个 vec4 ---------- */
export const STEP = 8;               // 采样步长（米）
export const ENTRIES = 2048;         // 缓冲覆盖 2048*8 = 16 km
const DECK_LEN_M = 11 * 700;         // 一副牌约 7.7 km，然后重新洗牌

export interface RunBuffer {
  data: Float32Array;   // ENTRIES * 2 * 4
  version: number;
}

let rngSeed = 1234567;
function rnd(): number {
  rngSeed = (rngSeed * 1103515245 + 12345) & 0x7fffffff;
  return rngSeed / 0x7fffffff;
}

/** 构建跑道窗口缓冲：从 s0 开始向前 ENTRIES*STEP 米 */
export function buildRunBuffer(s0: number, prevJoin: string, buf?: RunBuffer): RunBuffer {
  const data = buf?.data ?? new Float32Array(ENTRIES * 8);
  // 发牌 → 段列表 [type, 起始s, 结束s]
  let deckJoin = prevJoin;
  let cursor = s0;
  const segs: Array<{ t: DeckType; s0: number; s1: number; ph: number }> = [];
  while (cursor < s0 + ENTRIES * STEP) {
    const deck = dealDeck(deckJoin);
    for (const t of deck) {
      const len = SEC_M[t] * (0.85 + rnd() * 0.3);
      segs.push({ t, s0: cursor, s1: cursor + len, ph: rnd() * Math.PI * 2 });
      cursor += len;
      if (cursor >= s0 + ENTRIES * STEP) break;
    }
    deckJoin = segs.length ? segs[segs.length - 1].t : deckJoin;
  }

  // 积分航向得中心线，逐采样点写参数
  let cx = 0;           // 当前中心线世界坐标（相对 s0 原点）
  let heading = 0;
  const segAt = (s: number) => {
    for (const sg of segs) if (s >= sg.s0 && s < sg.s1) return sg;
    return segs[segs.length - 1];
  };
  let sg = segAt(s0);
  for (let i = 0; i < ENTRIES; i++) {
    const s = s0 + i * STEP;
    while (s >= segs[segs.indexOf(sg) + 1]?.s0 && segs.indexOf(sg) + 1 < segs.length) sg = segs[segs.indexOf(sg) + 1];
    const P = PARAMS[sg.t];
    const d0 = s - sg.s0;
    const d1 = sg.s1 - s;
    const env = Math.min(1, d0 / 60) * Math.min(1, d1 / 60); // 弯在段首尾淡入淡出
    const bend = P.wind * Math.sin((Math.PI * 2 * (s - sg.s0)) / P.lam + sg.ph) * env;
    const wander = 0.28 * fbm(s / 560 + 3.7, 61.7, 1) - 0.14 + 0.1 * fbm(s / 190 + 1.3, 12.3, 1) - 0.05;
    heading += (bend + wander) * (STEP / 100);
    cx += Math.sin(heading) * STEP; // 航向为相对下滑方向的偏角，+x 为正

    const o = i * 8;
    data[o] = cx;
    data[o + 1] = P.width;
    data[o + 2] = P.grade;
    data[o + 3] = P.bump;
    data[o + 4] = P.enc;
    data[o + 5] = P.wind > 0.3 ? 1 : 0;  // U 墙标记（窄道）
    data[o + 6] = sg.t === "ridge" ? 1 : 0;
    data[o + 7] = 0;
  }
  return { data, version: (buf?.version ?? 0) + 1 };
}

/* ---------- TS 侧高度场（与 shader 同式，读同一缓冲） ---------- */

function smoothstep(a: number, b: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

let currentBuf: RunBuffer | null = null;
let bufS0 = 0;

export function setRunBuffer(buf: RunBuffer, s0: number) {
  currentBuf = buf;
  bufS0 = s0;
}

/** 采样跑道参数：返回 [cx, width, grade, bump, enc, wall, ridge] */
export function sampleRun(s: number): [number, number, number, number, number, number, number] {
  const buf = currentBuf;
  if (!buf) return [0, 190, 0.22, 0.4, 0, 0, 0];
  const f = (s - bufS0) / STEP;
  const i = Math.max(0, Math.min(ENTRIES - 2, Math.floor(f)));
  const t = Math.max(0, Math.min(1, f - i));
  const a = i * 8;
  const b = a + 8;
  const lerp = (k: number) => buf.data[a + k] * (1 - t) + buf.data[b + k] * t;
  return [lerp(0), lerp(1), lerp(2), lerp(3), lerp(4), lerp(5), lerp(6)];
}

/** 高度场（米）。z 减小 → s = -z 增大 → 沿跑道下滑 */
export function gpuHeight(xm: number, zm: number): number {
  const s = -zm;
  const [cx, width, grade, bump, , wall, ridgeM] = sampleRun(s);
  const u = xm - cx;
  const au = Math.abs(u);
  const skm = s / 1000;

  // 谷底 + 段落坡度
  let h = -1.12 * 1000 - s * (0.22 + grade);

  // 雪道横向：中心微凹，出道渐起坡（窄道加 U 形墙）
  const w = width;
  const bank = smoothstep(w * 0.55, w * 1.6, au) * (wall > 0.5 ? 26 : 10) * smoothstep(2, 10, au + 4);
  h += -0.06 * Math.max(0, 1 - au / w) * width * 0.08 + bank;

  // 起伏：kickers 少而大 / rollers 波浪 / moguls 密集
  if (bump > 0.8) {
    const freq = bump > 2 ? 0.10 : bump > 1.2 ? 0.16 : 0.30;
    const amp = bump > 2 ? 3.4 : bump > 1.2 ? 2.6 : 1.7;
    h += (Math.sin(s * freq) * 0.5 + 0.5) * amp * smoothstep(20, 60, s);
  }
  // 山脊段：一道横越跑道的缓棱
  if (ridgeM > 0.5) h += Math.exp(-(((s % 700) - 350) ** 2) / 4000) * 9;

  // 细节噪声
  h += (fbm(xm * 0.012 + 1.3, zm * 0.012 + 2.9, 2) - 0.5) * 5.2;

  // 远景山环（与视线前方 13km 的周期山环，纯视觉层次）
  const rcS = Math.round((skm + 13) / 26) * 26 - 13;
  const r = Math.hypot(xm / 1000, skm - rcS);
  const az = Math.atan2(xm / 1000, skm - rcS);
  const ridgeV = fbm(xm / 1000 * 0.026 + 0.11, skm / 1000 * 0.026 + 0.27, 3);
  const spurEnv = smoothstep(0.85, 5.2, au / 1000) * smoothstep(1.4, 4.6, r);
  const dA = (az + 0.2) / 0.18;
  const dB = (az - 0.27) / 0.17;
  const dC = (az + 0.58) / 0.21;
  const dP = (az - 0.02) / 0.09;
  const spireEnv = 0.35 + 0.85 * Math.exp(-dA * dA) + 0.7 * Math.exp(-dB * dB) + 0.45 * Math.exp(-dC * dC) - 0.26 * Math.exp(-dP * dP);
  const horn = Math.pow(Math.max(ridgeV, 0.001), 1.2) * 6.5;
  const massif = smoothstep(9.5, 20.5, r) * spireEnv * horn * 4.2;
  const dBack = az / 0.4;
  const backEnv = 0.5 + 0.5 * Math.exp(-dBack * dBack);
  const backRange = smoothstep(20, 33, r) * backEnv * Math.pow(Math.max(ridgeV, 0.001), 1.3) * 4.6 * 3.0;
  h += spurEnv * 300 * Math.pow(Math.max(ridgeV, 0.001), 1.2) + Math.max(massif, backRange);
  h -= r * r * 0.000078 * 1000;

  const maxH = r * 165 + skm * 0;
  if (h > maxH) h = maxH + (h - maxH) * 0.14;
  return h;
}

export function gpuMeander(zm: number): number {
  return sampleRun(-zm)[0];
}

const _n = { x: 0, y: 0, z: 0 };
export function gpuNormal(xm: number, zm: number, out: { x: number; y: number; z: number } = _n) {
  const e = 1.5;
  const hL = gpuHeight(xm - e, zm);
  const hR = gpuHeight(xm + e, zm);
  const hD = gpuHeight(xm, zm - e);
  const hU = gpuHeight(xm, zm + e);
  out.x = hL - hR;
  out.y = 2 * e;
  out.z = hD - hU;
  const l = Math.hypot(out.x, out.y, out.z);
  out.x /= l;
  out.y /= l;
  out.z /= l;
  return out;
}

export function gpuStart(): { x: number; z: number; y: number } {
  return { x: sampleRun(0)[0], z: 0, y: gpuHeight(sampleRun(0)[0], 0) };
}
