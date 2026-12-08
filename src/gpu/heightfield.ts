import { fbm } from "../noise";

/**
 * GPU 模式地形（原始实现）：
 * 一条无尽蜿蜒的冰川河谷，两翼是山肩与周期性出现的花岗岩山环。
 * 单位：公里（渲染侧 WGSL 用同一组常量，物理侧用这里的 TS 镜像）。
 * 玩家沿 -Z 下滑，forward（前进深度）= -z / 1000 公里。
 */

export const HF = {
  /** 谷底基准海拔（公里） */
  floorY: -1.12,
  /** 谷底沿下滑方向的坡度（每前进 1km 下降的 km） */
  floorGrade: 0.3,
  /** 蜿蜒中心线振幅与频率 */
  valleyAmp1: 0.9,
  valleyFreq1: 0.14,
  valleyPh1: 0.7,
  valleyAmp2: 0.5,
  valleyFreq2: 0.31,
  valleyPh2: 2.1,
  /** 山环周期（每下滑多少公里出现一组主峰） */
  ringPeriod: 26,
  /** 域扭曲强度 */
  warpAmp: 2.6,
  /** ridged 三层频率与权重（自有取值） */
  ridgeFreq: [0.026, 0.055, 0.115] as const,
  ridgeW: [0.55, 0.3, 0.15] as const,
  /** 地球曲率系数 1/(2R)，R≈6400km */
  curvature: 0.000078,
  /** 海拔软帽系数 */
  capK: 0.165,
} as const;

/** 蜿蜒谷底中心线（公里） */
export function hfValleyX(zkm: number): number {
  return HF.valleyAmp1 * Math.sin(zkm * HF.valleyFreq1 + HF.valleyPh1) +
    HF.valleyAmp2 * Math.sin(zkm * HF.valleyFreq2 + HF.valleyPh2);
}

/** 距离最近山环中心的横向坐标（公里） */
export function hfRingCenterZ(zkm: number): number {
  const k = Math.round((zkm + 13) / HF.ringPeriod);
  return -k * HF.ringPeriod + 13;
}

function rot(qx: number, qy: number, c: number, s: number): [number, number] {
  return [qx * c - qy * s, qx * s + qy * c];
}

/** 单层 ridged 噪声：1 - |2*fbm-1| 的软倍频叠加（自有实现） */
function ridgeOct(x: number, y: number, freq: number, sharp: number, oct: number): number {
  // 旋转 37° 打破轴向对齐
  const [rx, ry] = rot(x * freq + 0.11, y * freq + 0.27, 0.8, 0.6);
  let sum = 0;
  let norm = 0;
  let amp = 0.5;
  let fx = rx;
  let fy = ry;
  for (let i = 0; i < oct; i++) {
    const n = 1 - Math.abs(fbm(fx, fy, 1) * 2 - 1);
    sum += (n * n * (3 - 2 * n)) ** sharp * amp;
    norm += amp;
    const [nx, ny] = rot(fx * 2.02 + 1.7, fy * 2.03 - 0.9, 0.8, 0.6);
    fx = nx;
    fy = ny;
    amp *= 0.5;
  }
  return sum / norm;
}

function smoothstep(a: number, b: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

/**
 * 高度场（公里）。forward 深度 d = -zkm 越大越深入河谷；
 * 谷底缓降 + 两侧山肩 + 周期山环（近距山肩 / 主峰 / 背景山脉）+ 冰碛丘陵 + 地球曲率 + 海拔软帽。
 */
export function hfHeight(xkm: number, zkm: number): number {
  const cz = hfValleyX(zkm);
  const u = xkm - cz;
  const au = Math.abs(u);
  const rcz = hfRingCenterZ(zkm);
  const r = Math.hypot(xkm, zkm - rcz);
  // 以「从山环指向下滑方向」为零方位：垭口在正前，主峰分列两侧
  const az = Math.atan2(xkm, zkm - rcz);

  // 域扭曲（解析噪声，与 WGSL 同式）
  const w = (fbm(xkm * 0.011 + 0.17, zkm * 0.011 + 0.63, 1) - 0.5) * HF.warpAmp;
  const wv = (fbm(xkm * 0.011 + 1.3, zkm * 0.011 + 2.9, 1) - 0.5) * HF.warpAmp;
  const qx = xkm + w;
  const qy = zkm + wv;

  const r0 = ridgeOct(qx, qy, HF.ridgeFreq[0], 1.5, 3);
  const w1 = Math.min(1, r0 * 1.75 + 0.18);
  const [q1x, q1y] = rot(qx, qy, 0.8, 0.6);
  const r1 = ridgeOct(q1x, q1y, HF.ridgeFreq[1], 1.0, 2) * w1;
  const w2 = Math.min(1, r1 * 1.85 + 0.14);
  const [q2x, q2y] = rot(qx, qy, 0.6, -0.8);
  const r2 = ridgeOct(q2x, q2y, HF.ridgeFreq[2], 0.5, 2) * w2;
  const ridge = r0 * HF.ridgeW[0] + r1 * HF.ridgeW[1] + r2 * HF.ridgeW[2];

  // 谷底：基准 + 前进深度缓降
  const floorY = HF.floorY - (-zkm) * HF.floorGrade;

  // 层 1：近处林线山肩（横向漂出雪道后地面开始隆起）
  const spurEnv = smoothstep(0.85, 5.2, au) * smoothstep(1.4, 4.6, r);
  const sideWall = spurEnv * (0.45 + 1.15 * Math.pow(Math.max(ridge, 0.001), 1.3));

  // 层 2：周期性主峰群（自有天际线布局：三峰 + 中部垭口）
  const dA = (az + 0.2) / 0.18;
  const dB = (az - 0.27) / 0.17;
  const dC = (az + 0.58) / 0.21;
  const dP = (az - 0.02) / 0.09;
  const spireEnv =
    0.35 +
    0.85 * Math.exp(-dA * dA) +
    0.7 * Math.exp(-dB * dB) +
    0.45 * Math.exp(-dC * dC) -
    0.26 * Math.exp(-dP * dP);
  const horn = Math.pow(Math.max(ridge, 0.001), 1.2);
  const massif = smoothstep(9.5, 20.5, r) * spireEnv * horn * 4.2;

  // 层 3：垭口后的背景山脉
  const dBack = az / 0.4;
  const backEnv = 0.5 + 0.5 * Math.exp(-dBack * dBack);
  const backRange = smoothstep(20, 33, r) * backEnv * Math.pow(Math.max(ridge, 0.001), 1.3) * 4.6;

  // 谷底冰碛丘陵
  const valleyMask = 1 - smoothstep(0.35, 1.6, au);
  const moraine = valleyMask * (fbm(xkm * 0.09 + 0.31, zkm * 0.09 + 0.77, 1) - 0.45) * 0.12;

  const hRaw =
    floorY + sideWall + Math.max(massif, backRange) + moraine -
    r * r * HF.curvature;

  // 软海拔帽，尖峰收进天空里
  const maxH = r * HF.capK;
  return hRaw > maxH ? maxH + (hRaw - maxH) * 0.14 : hRaw;
}

/** 米制接口（供物理 / 树木布点使用） */
export function gpuHeight(xm: number, zm: number): number {
  return hfHeight(xm / 1000, zm / 1000) * 1000;
}

/** 雪道中心（米） */
export function gpuMeander(zm: number): number {
  return hfValleyX(zm / 1000) * 1000;
}

/** 有限差分法线（米） */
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

/** 找一段顺沟下坡作为起点 */
export function gpuStart(): { x: number; z: number; y: number } {
  for (let z = 0; z > -3000; z -= 60) {
    const x = gpuMeander(z);
    const h0 = gpuHeight(x, z);
    const h1 = gpuHeight(x, z - 80);
    if ((h0 - h1) / 80 > 0.6) return { x, z, y: h0 };
  }
  return { x: gpuMeander(0), z: 0, y: gpuHeight(gpuMeander(0), 0) };
}
