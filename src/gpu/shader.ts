/**
 * 雪线 SNOW LINE —— 原创的 WebGPU 光线步进着色器。
 * 全屏三角形 + 逐像素射线对高度场求交：蜿蜒谷底、两侧山肩、
 * 周期性花岗岩山环、背景山脉、地球曲率；太阳阴影步进、
 * 立体雾霭、一层体积云、程序化星空。
 * 噪声哈希与 heightfield.ts 的 TS 镜像逐位一致（i32 回绕 + u32 位转换）。
 */

const J = (v: number) => JSON.stringify(v);

// 与 src/noise.ts 的 hash2 一致：i32 回绕乘加 + 逻辑移位（u32 位转换）
const NOISE_WGSL = /* wgsl */ `
fn hash2i(ix: i32, iy: i32) -> f32 {
  var h: i32 = ix * ${J(374761393)} + iy * ${J(668265263)};
  let ux = bitcast<u32>(h);
  h = h ^ bitcast<i32>(ux >> 13u);
  h = h * 1274126177;
  h = h ^ bitcast<i32>(bitcast<u32>(h) >> 16u);
  return f32(bitcast<u32>(h)) / 4294967296.0;
}
fn vnoise(x: f32, y: f32) -> f32 {
  let ix = i32(floor(x));
  let iy = i32(floor(y));
  let fx = x - f32(ix);
  let fy = y - f32(iy);
  let ux = fx * fx * (3.0 - 2.0 * fx);
  let uy = fy * fy * (3.0 - 2.0 * fy);
  let a = hash2i(ix, iy);
  let b = hash2i(ix + 1, iy);
  let c = hash2i(ix, iy + 1);
  let d = hash2i(ix + 1, iy + 1);
  return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
}
// 与 noise.ts 的 fbm(x, y, 2) 同式
fn fbm2(x: f32, y: f32) -> f32 {
  let n0 = vnoise(x, y) * 0.5;
  let n1 = vnoise(x * 2.03 + 19.19, y * 2.01 + 7.47) * 0.25;
  return (n0 + n1) / 0.75;
}
`;

// 与 heightfield.ts 的 ridgeOct 同式（旋转打破轴向，多倍频衰减一致）
const HEIGHT_WGSL = /* wgsl */ `
fn ridgeOct(x: f32, y: f32, freq: f32, sharp: f32, oct: i32) -> f32 {
  let cs = 0.8;
  let sn = 0.6;
  var rx = (x * freq + 0.11) * cs - (y * freq + 0.27) * sn;
  var ry = (x * freq + 0.11) * sn + (y * freq + 0.27) * cs;
  var sum = 0.0;
  var norm = 0.0;
  var amp = 0.5;
  for (var i = 0; i < oct; i = i + 1) {
    let n = 1.0 - abs(vnoise(rx, ry) * 2.0 - 1.0);
    sum = sum + pow(n * n * (3.0 - 2.0 * n), sharp) * amp;
    norm = norm + amp;
    let nx = rx * 2.02 + 1.7;
    let ny = ry * 2.03 - 0.9;
    rx = nx * cs - ny * sn;
    ry = nx * sn + ny * cs;
    amp = amp * 0.5;
  }
  return sum / norm;
}
`;

export const RAYMARCH_WGSL = /* wgsl */ `
struct U {
  camPos:  vec4f,
  camRight: vec4f,
  camUp:   vec4f,
  camFwd:  vec4f,
  params0: vec4f,  // tanHalfFov, aspect, time, exposure
  sunDir:  vec4f,  // xyz 方向, w 强度
  sunColor: vec4f,
  skyTop:  vec4f,
  skyMid:  vec4f,
  skyBot:  vec4f,
  hazeCol: vec4f,
  params1: vec4f,  // stars, night, cloudAmt, fogDensity
  params2: vec4f,  // resX, resY, _, _
};
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var<storage, read> runs: array<vec4f>;

${NOISE_WGSL}
${HEIGHT_WGSL}

// 跑道缓冲采样（与 heightfield.ts 同式）：每个采样点两个 vec4
fn sampleRunA(s: f32) -> vec4f {  // cx, width, grade, bump
  let f = (s - u.params2.z) / 8.0;
  let i = u32(clamp(floor(f), 0.0, 2047.0));
  let t = clamp(f - f32(i), 0.0, 1.0);
  return mix(runs[i * 2u], runs[(i + 1u) * 2u], t);
}
fn sampleRunB(s: f32) -> vec4f {  // enc, wall, ridgeMark, 0
  let f = (s - u.params2.z) / 8.0;
  let i = u32(clamp(floor(f), 0.0, 2047.0));
  let t = clamp(f - f32(i), 0.0, 1.0);
  return mix(runs[i * 2u + 1u], runs[(i + 1u) * 2u + 1u], t);
}

fn smooth01(a: f32, b: f32, x: f32) -> f32 {
  let t = clamp((x - a) / (b - a), 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}

// 高度场（米）：s = -z 沿跑道下滑，中心线 / 宽度 / 坡度 / 起伏读跑道缓冲
fn terrainH(x: f32, z: f32) -> f32 {
  let s = -z;
  let A = sampleRunA(s);
  let B = sampleRunB(s);
  let cx = A.x;
  let width = A.y;
  let grade = A.z;
  let bump = A.w;
  let wall = B.y;
  let ridgeMark = B.z;

  let u0 = x - cx;
  let au = abs(u0);
  let skm = s / 1000.0;

  // 谷底 + 段落坡度
  var h = -1120.0 - s * (0.22 + grade);

  // 雪道横向：中心微凹；出道渐起坡（窄道 U 形墙更高）
  let bank = smooth01(width * 0.55, width * 1.6, au) * select(10.0, 26.0, wall > 0.5) * smooth01(2.0, 10.0, au + 4.0);
  let dip = -0.06 * max(0.0, 1.0 - au / width) * width * 0.08;
  h = h + bank + dip;

  // 起伏：kickers 少而大 / rollers 波浪 / moguls 密集
  if (bump > 0.8) {
    var freq = 0.30;
    var amp = 1.7;
    if (bump > 1.2) { freq = 0.16; amp = 2.6; }
    if (bump > 2.0) { freq = 0.10; amp = 3.4; }
    h = h + (sin(s * freq) * 0.5 + 0.5) * amp * smooth01(20.0, 60.0, s);
  }
  // 山脊段：一道横越跑道的缓棱
  if (ridgeMark > 0.5) {
    h = h + exp(-pow((s % 700.0) - 350.0, 2.0) / 4000.0) * 9.0;
  }

  // 细节噪声
  h = h + (fbm2(x * 0.012 + 1.3, z * 0.012 + 2.9) - 0.5) * 5.2;

  // 远景山环（视觉层次）
  let rcS = round((skm + 13.0) / 26.0) * 26.0 - 13.0;
  let r = length(vec2f(x / 1000.0, skm - rcS));
  let az = atan2(x / 1000.0, skm - rcS);
  let ridgeV = (vnoise(x / 1000.0 * 0.026 + 0.11, skm / 1000.0 * 0.026 + 0.27) * 0.5
    + vnoise((x / 1000.0 * 0.026 + 0.11) * 2.03 + 19.19, (skm / 1000.0 * 0.026 + 0.27) * 2.01 + 7.47) * 0.25
    + vnoise(((x / 1000.0 * 0.026 + 0.11) * 2.03 + 19.19) * 2.03 + 19.19, ((skm / 1000.0 * 0.026 + 0.27) * 2.01 + 7.47) * 2.01 + 7.47) * 0.125) / 0.875;
  let spurEnv = smooth01(0.85, 5.2, au / 1000.0) * smooth01(1.4, 4.6, r);
  let dA = (az + 0.20) / 0.18;
  let dB = (az - 0.27) / 0.17;
  let dC = (az + 0.58) / 0.21;
  let dP = (az - 0.02) / 0.09;
  let spireEnv = 0.35 + 0.85 * exp(-dA * dA) + 0.70 * exp(-dB * dB)
               + 0.45 * exp(-dC * dC) - 0.26 * exp(-dP * dP);
  let horn = pow(max(ridgeV, 0.001), 1.2) * 6.5;
  let massif = smooth01(9.5, 20.5, r) * spireEnv * horn * 4.2;
  let dBack = az / 0.4;
  let backEnv = 0.5 + 0.5 * exp(-dBack * dBack);
  let backRange = smooth01(20.0, 33.0, r) * backEnv * pow(max(ridgeV, 0.001), 1.3) * 13.8;
  h = h + spurEnv * 300.0 * pow(max(ridgeV, 0.001), 1.2) + max(massif, backRange);
  h = h - r * r * 78.0;

  let maxH = r * 165.0;
  if (h > maxH) { h = maxH + (h - maxH) * 0.14; }
  return h;
}

fn terrainNormal(x: f32, z: f32, eps: f32) -> vec3f {
  let hL = terrainH(x - eps, z);
  let hR = terrainH(x + eps, z);
  let hD = terrainH(x, z - eps);
  let hU = terrainH(x, z + eps);
  return normalize(vec3f(hL - hR, 2.0 * eps, hD - hU));
}

// 朝太阳的软阴影步进（12 步，步长递增）
fn sunShadow(p: vec3f, sunDir: vec3f) -> f32 {
  if (sunDir.y <= 0.02) { return 0.35; }
  var t = 0.03;
  var sh = 1.0;
  for (var i = 0; i < 12; i = i + 1) {
    let sp = p + sunDir * t;
    let d = sp.y - terrainH(sp.x, sp.z);
    if (d < -0.004) { return 0.0; }
    sh = min(sh, clamp(d * 300.0 + 0.55, 0.0, 1.0));
    t = t * 1.6 + 0.02;
    if (t > 2.4) { break; }
  }
  return sh;
}

// 空气透视：距离雾把远处山体融进大气（密度压低保留层次，雾色掺天空蓝）
fn applyHaze(col: vec3f, dist: f32, dirY: f32, hazeC: vec3f, density: f32) -> vec3f {
  let hc = mix(hazeC, u.skyMid.rgb, 0.35);
  let d = 1.0 - exp(-dist * density * 0.4);
  let dd = min(d, 1.0);
  return mix(col, hc, dd);
}

// 体积云：板层 10 步采样，返回 vec4(颜色, 遮挡)
fn clouds(ro: vec3f, rd: vec3f, tMax: f32, sunDir: vec3f, sunC: vec3f, amt: f32, time: f32, night: f32) -> vec4f {
  if (amt < 0.02 || rd.y <= 0.001) { return vec4f(0.0); }
  let y0 = 2.0;
  let y1 = 3.1;
  var tA = max((y0 - ro.y) / rd.y, 0.0);
  var tB = min((y1 - ro.y) / rd.y, min(tMax, 55.0));
  if (tB <= tA) { return vec4f(0.0); }
  var acc = 0.0;
  var litSum = vec3f(0.0);
  let steps = 10.0;
  for (var i = 0.0; i < steps; i = i + 1.0) {
    let tt = mix(tA, tB, (i + 0.5) / steps);
    let sp = ro + rd * tt;
    let q = vec2f(sp.x + time * 0.008, sp.z - time * 0.005);
    let qa = q * 1.7 + vec2f(time * 0.01, 0.0);
    let qb = q * 4.3 + vec2f(2.7, time * 0.02);
    let den = vnoise(qa.x, qa.y) * 0.6 + vnoise(qb.x, qb.y) * 0.4;
    let shape = smooth01(0.55, 0.8, den)
              * smooth01(y0, y0 + 0.3, sp.y)
              * (1.0 - smooth01(y1 - 0.3, y1, sp.y));
    if (shape > 0.001) {
      acc = acc + shape * 0.085;
      let sh = clamp(0.4 + 0.6 * (sp.y - terrainH(sp.x, sp.z)), 0.0, 1.0);
      litSum = litSum + sunC * shape * sh;
    }
  }
  let a = clamp(acc, 0.0, 0.9) * amt * clamp(rd.y * 2.4 + 0.35, 0.0, 1.0);
  if (a < 0.003) { return vec4f(0.0); }
  let mean = litSum / max(acc, 0.001);
  let base = mix(vec3f(0.98, 0.99, 1.02), vec3f(0.2, 0.25, 0.36), night);
  let edge = smooth01(0.0, 0.5, acc); // 厚处更实
  let col = mix(base * (0.55 + 0.45 * clamp(sunC.r, 0.0, 1.0)), mean * 0.85, 0.55 * edge + 0.2);
  return vec4f(col, a);
}

fn skyColor(rd: vec3f, sunDir: vec3f, sunC: vec3f, stars: f32) -> vec3f {
  let h = rd.y;
  var col = mix(u.skyBot.rgb, u.skyMid.rgb, smooth01(-0.08, 0.14, h));
  col = mix(col, u.skyTop.rgb, smooth01(0.14, 0.62, h));
  let sd = max(dot(rd, sunDir), 0.0);
  col = col + sunC * (pow(sd, 1200.0) * 2.4 + pow(sd, 18.0) * 0.22);
  if (stars > 0.01 && h > 0.02) {
    let sp = floor(rd * 230.0);
    let seed = fract(sin(dot(sp, vec3f(12.9898, 78.233, 45.164))) * 43758.5453);
    let tw = step(0.9974, seed);
    col = col + vec3f(0.9, 0.95, 1.0) * tw * (0.6 + 0.4 * fract(seed * 91.7)) * stars * smooth01(0.02, 0.3, h);
  }
  return col;
}

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  var p = array<vec2f, 3>(vec2f(-1.0, -3.0), vec2f(3.0, 1.0), vec2f(-1.0, 1.0));
  return vec4f(p[i], 0.0, 1.0);
}

struct FO { @location(0) color: vec4f }

@fragment fn fs(@builtin(position) fragPos: vec4f) -> FO {
  let res = u.params2.xy;
  // WebGPU 帧缓冲坐标 y 朝下（与 WebGL 相反），翻转回「上为正」
  let uv = vec2f((fragPos.x / res.x) * 2.0 - 1.0, 1.0 - (fragPos.y / res.y) * 2.0);
  let time = u.params0.z;
  let expo = u.params0.w;
  let tanHalf = u.params0.x;
  let aspect = u.params0.y;

  let dir = normalize(
    u.camFwd.xyz
    + u.camRight.xyz * (uv.x * tanHalf * aspect)
    + u.camUp.xyz * (uv.y * tanHalf)
  );

  let ro = u.camPos.xyz;
  let sunDir = normalize(u.sunDir.xyz);
  let fogD = u.params1.w;

  // ---- 主射线：高度场步进（自适应步长） ----
  let tMax = 34.0;
  var tPrev = 0.0;
  var t = 0.0006;
  var hit = false;
  var steps = 0;
  while (t < tMax && steps < 160) {
    let sp = ro + dir * t;
    let d = sp.y - terrainH(sp.x, sp.z);
    if (d < 0.00025 * max(t, 0.4)) {
      hit = true;
      break;
    }
    tPrev = t;
    t = t + max(d * 0.72, 0.0007 + t * 0.0065);
    steps = steps + 1;
  }

  var th = t;
  if (hit) {
    // 二分细化 4 步
    var lo = tPrev;
    var hi = t;
    for (var i = 0; i < 4; i = i + 1) {
      let mid = (lo + hi) * 0.5;
      let pm = ro + dir * mid;
      if (pm.y - terrainH(pm.x, pm.z) < 0.0) { hi = mid; } else { lo = mid; }
    }
    th = (lo + hi) * 0.5;
  }

  // ---- 天空底色（含太阳与星空） ----
  var col = skyColor(dir, sunDir, u.sunColor.rgb, u.params1.x);

  if (hit) {
    let p = ro + dir * th;
    let eps = max(0.00035 * th, 0.00012);
    let n = terrainNormal(p.x, p.z, eps);

    let sunI = clamp(u.sunDir.w, 0.0, 2.5);
    let sh = sunShadow(p + vec3f(0.0, 0.005, 0.0), sunDir);

    // 坡度决定雪 / 岩
    let slope = 1.0 - clamp(n.y, 0.0, 1.0);
    let rockAmt = smooth01(0.42, 0.72, slope);
    let albedo = mix(vec3f(0.86, 0.905, 0.96), vec3f(0.36, 0.385, 0.42), rockAmt);

    // 沟壑 AO（山脊二阶差分近似）
    let ridge2 = terrainH(p.x + 0.006, p.z) + terrainH(p.x - 0.006, p.z) - 2.0 * terrainH(p.x, p.z);
    let ao = clamp(1.0 - 6.0 * max(ridge2, 0.0), 0.35, 1.0);

    let sunL = max(dot(n, sunDir), 0.0) * sh;
    let skyAmb = mix(vec3f(0.52, 0.6, 0.74), vec3f(0.24, 0.28, 0.4), u.params1.y);
    // 谷底反照：背阴坡也能吃到对面雪坡弹回来的光
    let bounce = u.sunColor.rgb * 0.16 * (1.0 - clamp(n.y, 0.0, 1.0)) * clamp(1.2 - sh, 0.0, 1.0);
    var lit = albedo * (u.sunColor.rgb * sunL * sunI * ao + skyAmb * (0.38 + 0.5 * n.y) * (1.0 - rockAmt * 0.5) + bounce);
    // 阴影区冷调（轻微）
    lit = mix(lit * vec3f(0.88, 0.93, 1.04), lit, clamp(sh * 1.2, 0.0, 1.0));

    // 雪面晶体闪光（稀疏一点，别抢戏）
    if (rockAmt < 0.5) {
      let hv = normalize(dir + sunDir);
      let spec = pow(max(dot(n, hv), 0.0), 90.0);
      let gl = step(0.9987, fract(sin(dot(floor(p * 9000.0), vec3f(17.3, 31.7, 11.1))) * 43758.5));
      lit = lit + u.sunColor.rgb * spec * 0.22 * sh + vec3f(1.0) * gl * spec * 0.8 * sh;
    }

    col = applyHaze(lit, th, dir.y, u.hazeCol.rgb, fogD);
  }

  // ---- 体积云（按射线深度自然遮挡） ----
  let cl = clouds(ro, dir, select(tMax, th, hit), sunDir, u.sunColor.rgb, u.params1.z, time, u.params1.y);
  col = col * (1.0 - cl.a) + cl.rgb * cl.a;

  // 曝光 + sRGB
  col = pow(clamp(col * expo, vec3f(0.0), vec3f(1.7)), vec3f(1.0 / 2.2));
  return FO(vec4f(col, 1.0));
}
`;
