import * as THREE from "three";
import { smooth01 } from "./noise";
import { createEnv, PALETTE_STEP } from "./environment";
import { createTerrain, terrainHeight, terrainNormal, meanderX, findStart } from "./terrain";
import { gpuHeight, gpuMeander, gpuNormal, gpuStart, buildRunBuffer, setRunBuffer } from "./gpu/heightfield";
import { createGpuRenderer, type GpuRenderer } from "./gpu/renderer";
import { createSkier } from "./skier";
import { createSpray } from "./spray";
import { SkiAudio } from "./audio";
import { createControls, type GameAction } from "./input";

const $ = (id: string) => document.getElementById(id)!;

/* ---------- 渲染路径选择：WebGPU 光线步进（致敬思路）或 three.js 传统路径 ---------- */
const GPU_MODE = !location.search.includes("legacy") &&
  !!(navigator as Navigator & { gpu?: unknown }).gpu;

// GPU 模式：物理 / 布点使用高度场 TS 镜像（与 WGSL 同式同常量）
const worldH = GPU_MODE ? gpuHeight : terrainHeight;
const worldMeander = GPU_MODE ? gpuMeander : meanderX;
const worldStart = GPU_MODE ? gpuStart : findStart;
const _wn = new THREE.Vector3();
function worldNormal(x: number, z: number): THREE.Vector3 {
  if (GPU_MODE) {
    const n = gpuNormal(x, z);
    return _wn.set(n.x, n.y, n.z);
  }
  return terrainNormal(x, z);
}

/* ---------- 渲染基线 ---------- */
const coarse = matchMedia("(pointer: coarse)").matches;
const highQuality = !coarse;
const renderer = new THREE.WebGLRenderer({
  antialias: true,
  powerPreference: "high-performance",
  preserveDrawingBuffer: true, // 隐藏页 / 截图时也能读到帧缓冲
  alpha: true,
});
renderer.setPixelRatio(Math.min(devicePixelRatio, highQuality ? 2 : 1.5));
renderer.setSize(innerWidth, innerHeight);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.shadowMap.enabled = highQuality;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
if (GPU_MODE) {
  // three 画布变为透明覆盖层，叠在 WebGPU 画布上
  renderer.domElement.style.cssText = "position:fixed;inset:0;z-index:1;";
  renderer.setClearColor(0x000000, 0);
}
document.body.appendChild(renderer.domElement);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(64, innerWidth / innerHeight, 0.1, 4000);

let gpuRenderer: GpuRenderer | null = null;
let runBufS0 = 0;
let runData: Float32Array | null = null;

/** 跑道缓冲窗口前移（玩家接近窗口尾部时重建） */
function ensureRunBuffer(playerS: number) {
  if (!GPU_MODE) return;
  if (playerS + 6000 > runBufS0 + 2048 * 8 || playerS - 2000 < runBufS0) {
    const s0 = Math.max(0, playerS - 2000);
    const rb = buildRunBuffer(s0, "bowl", runData ? { data: runData, version: 1 } : undefined);
    runData = rb.data;
    setRunBuffer(rb, s0);
    runBufS0 = s0;
    gpuRenderer?.updateRuns(rb.data);
  }
}

const env = createEnv(scene);
env.setOverlay(GPU_MODE);
const terrain = createTerrain(scene, GPU_MODE
  ? { heightFn: gpuHeight, meanderFn: gpuMeander, groundMeshes: false }
  : {});
const skierRig = createSkier(scene);
const spray = createSpray(scene);
const audio = new SkiAudio();
const ctrl = createControls(onAction);
if (ctrl.touch) $("touch").classList.remove("hidden");
env.setQuality(highQuality);

/* ---------- 滑雪物理 ---------- */
const G = 30; // 沿坡重力加速度系数
const VERT_G = 13; // 腾空垂直重力
const TURN_BASE = 1.25;
const DRAG = 0.019;
const FRICTION = 1.5;
const CRASH_TIME = 1.35;
const MAX_FWD = 62;

const sk = {
  x: 0, z: 0, y: 0,
  heading: 0,
  /** 世界系水平速度 */
  vx: 0, vz: 0,
  /** 朝向系分量（由 vx/vz 分解得出，供 HUD / 姿态 / 音频读取） */
  fwd: 0, lat: 0,
  vy: 0,
  /** 贴地跟随时的垂直速度（用于自然腾空判定） */
  vyF: 0,
  grounded: true,
  charge: 0, charging: false,
  crashT: 0,
  airTime: 0, airCount: 0,
  drop: 0, topSpeed: 0,
  startY: 0,
  pole: false,
  crashCount: 0,
};

const UP = new THREE.Vector3(0, 1, 0);
const upSmooth = new THREE.Vector3(0, 1, 0);
const sTurn = { v: 0 }; // 平滑后的转向输入
const sCarve = { v: 0 };
const sBrake = { v: 0 };
let shake = 0;
let lastPhaseIdx = 0;
let bestDrop = 0;
try {
  bestDrop = Number(localStorage.getItem("snowline.best") ?? 0) || 0;
} catch { /* 隐私模式忽略 */ }

function resetRun() {
  const start = worldStart(); // 雪沟里找一段持续下坡
  sk.x = start.x;
  sk.z = start.z;
  sk.y = start.y;
  sk.startY = sk.y;
  sk.heading = 0;
  sk.fwd = 8;
  sk.lat = 0;
  sk.vx = 0;
  sk.vz = -8;
  sk.vy = 0;
  sk.vyF = 0;
  sk.grounded = true;
  sk.charge = 0;
  sk.charging = false;
  sk.crashT = 0;
  sk.airTime = 0;
  sk.airCount = 0;
  sk.drop = 0;
  sk.topSpeed = 0;
  upSmooth.set(0, 1, 0);
  lastPhaseIdx = 0;
  terrain.update(sk.x, sk.z);
}

const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));

/** 穿树模式（仅调试钩子用） */
let ghost = false;

/** 发散检测与自动恢复：出现非有限值 / 越界值时拉回安全状态并记录快照 */
function sanityCheck() {
  const bad =
    ![sk.x, sk.y, sk.z, sk.vx, sk.vz, sk.vy, sk.vyF, sk.heading].every(Number.isFinite) ||
    Math.abs(sk.y) > 1e5 ||
    Math.abs(sk.x) > 5000 ||
    Math.abs(sk.z) > 1e5;
  if (!bad) return;
  const w = window as unknown as Record<string, unknown>;
  if (!w.__SNOW_ERR) {
    w.__SNOW_ERR = "divergence@ " + JSON.stringify({
      x: sk.x, y: sk.y, z: sk.z, vx: sk.vx, vz: sk.vz, vy: sk.vy, vyF: sk.vyF,
      heading: sk.heading, grounded: sk.grounded, drop: sk.drop,
    });
  }
  if (GPU_MODE) {
    const c = worldMeander(Number.isFinite(sk.z) ? sk.z : 0);
    sk.x = c + clamp(Number.isFinite(sk.x) ? sk.x - c : 0, -150, 150);
  } else {
    sk.x = clamp(Number.isFinite(sk.x) ? sk.x : 0, -232, 232);
  }
  sk.z = Number.isFinite(sk.z) ? clamp(sk.z, -1e5, 1e5) : 0;
  sk.y = worldH(sk.x, sk.z);
  sk.vx = 0;
  sk.vz = Math.min(sk.vz, -4) || -6;
  sk.vy = 0;
  sk.vyF = 0;
  sk.grounded = true;
  sk.crashT = 0;
  sk.charge = 0;
  camInit = false;
}

function stepPhysics(dt: number) {
  ctrl.tick(dt);
  // 输入平滑
  const kIn = 1 - Math.exp(-dt * 12);
  sTurn.v += (ctrl.turn - sTurn.v) * kIn;
  sCarve.v += (ctrl.carve - sCarve.v) * kIn;
  sBrake.v += (ctrl.brake - sBrake.v) * kIn;

  const dirX = -Math.sin(sk.heading);
  const dirZ = -Math.cos(sk.heading);
  const rightX = Math.cos(sk.heading);
  const rightZ = -Math.sin(sk.heading);

  const groundY = worldH(sk.x, sk.z);
  // 速度以世界系存储（vx, vz），按当前朝向分解出前向 / 侧向分量。
  // 这样空中转弯不会“拖拽”速度矢量，侧向速度也不会凭空累积。
  let fwd = sk.vx * dirX + sk.vz * dirZ;
  let lat = sk.vx * rightX + sk.vz * rightZ;
  const speed = Math.hypot(fwd, lat);

  /* 转向 */
  const speedK = clamp(speed / 14, 0.3, 1.15);
  const turnRate = TURN_BASE * speedK * (1 + sCarve.v * 0.45) * (sk.grounded ? 1 : 0.5);
  if (sk.crashT <= 0) sk.heading -= sTurn.v * turnRate * dt;

  const pitchF = (groundY - worldH(sk.x + dirX * 1.6, sk.z + dirZ * 1.6)) / 1.6;
  const pitchR = (groundY - worldH(sk.x + rightX * 1.6, sk.z + rightZ * 1.6)) / 1.6;

  if (sk.grounded) {
    /* 沿坡加速 / 摩擦 / 风阻 */
    fwd += G * clamp(pitchF, -1.2, 1.2) * dt;
    if (ctrl.tuck && fwd < 11) fwd += 9 * dt; // 慢速撑杖
    const fr = FRICTION + sBrake.v * (2.5 + fwd * 0.55);
    fwd -= Math.sign(fwd) * Math.min(Math.abs(fwd), fr * dt);
    fwd -= DRAG * fwd * Math.abs(fwd) * dt * (1 - 0.42 * ctrl.tuck);

    /* 侧向：立刃咬雪 + 侧坡重力侧滑 */
    const latBefore = lat;
    const latGrip = 2.6 + sCarve.v * 6 + sBrake.v * 3;
    lat *= Math.exp(-latGrip * dt);
    lat += G * 0.45 * clamp(pitchR, -1, 1) * dt;
    /* 压刃 / 搓雪把侧向速度磨掉，换成一团团雪雾 */
    const scrub = Math.abs(latBefore) * (0.35 + sCarve.v * 0.5 + sBrake.v * 0.3) * dt;
    fwd -= Math.min(Math.max(fwd, 0), scrub);

    /* 跳跃蓄力 */
    if (ctrl.jumpHeld) {
      sk.charge = clamp(sk.charge + dt / 0.65, 0, 1);
      sk.charging = true;
    } else if (sk.charging) {
      if (sk.crashT <= 0) {
        sk.vy = 5.2 + 8.2 * sk.charge;
        sk.grounded = false;
        sk.airTime = 0;
        sk.airCount++;
        audio.whoosh(0.5 + sk.charge * 0.6);
      }
      sk.charge = 0;
      sk.charging = false;
    }
  } else {
    /* 腾空：只有重力，速度保持世界方向 */
    sk.airTime += dt;
    sk.vy -= VERT_G * dt;
  }

  fwd = clamp(fwd, -12, MAX_FWD);
  lat = clamp(lat, -30, 30);

  /* 世界系速度回写 + 位移 */
  sk.vx = dirX * fwd + rightX * lat;
  sk.vz = dirZ * fwd + rightZ * lat;
  sk.fwd = fwd;
  sk.lat = lat;
  sk.x += sk.vx * dt;
  sk.z += sk.vz * dt;

  /* 谷壁软约束：缓冲区渐进减速，边界上弹回，避免沿壁面上抛
     GPU 模式雪道中心随 meander 蜿蜒，边界相对中心线计算 */
  const center = worldMeander(sk.z);
  const LIMIT = GPU_MODE ? 150 : 236;
  const SOFT = GPU_MODE ? 110 : 204;
  const ax = Math.abs(sk.x - center);
  if (ax > SOFT) {
    const wallK = smooth01((ax - SOFT) / (LIMIT - SOFT));
    const damp = Math.exp(-wallK * 7 * dt);
    sk.vx *= damp;
    sk.vz *= damp;
    sk.vx -= Math.sign(sk.x - center) * wallK * 10 * dt; // 轻轻往沟里推
  }
  if (ax > LIMIT) {
    sk.x = center + Math.sign(sk.x - center) * LIMIT;
    sk.vx *= -0.2;
    sk.vz *= 0.5;
    sk.vyF = 0;
  }

  const newGround = worldH(sk.x, sk.z);

  if (sk.grounded) {
    // 贴地轨迹与地面的间隙拉大 → 自然腾空（跳台 / 雪包凸缘）
    const gap = (sk.y + sk.vyF * dt) - newGround;
    if (gap > 0.5 && fwd > 12) {
      sk.grounded = false;
      sk.vy = clamp(sk.vyF, -18, 4);
      sk.airTime = 0;
      sk.airCount++;
    } else {
      const vyNeed = (newGround - sk.y) / dt;
      const kV = 1 - Math.exp(-dt * 14);
      sk.vyF = clamp(sk.vyF + (vyNeed - sk.vyF) * kV, -55, 25);
      sk.y = newGround;
    }
  }
  if (!sk.grounded) {
    sk.y += sk.vy * dt;
    sk.vy -= VERT_G * dt;
    if (sk.y <= newGround && sk.vy <= 0) {
      const impact = -sk.vy;
      sk.y = newGround;
      sk.grounded = true;
      sk.vyF = 0;
      landImpact(impact);
    }
  }

  /* 摔跤状态 */
  if (sk.crashT > 0) {
    sk.crashT -= dt;
    const decay = Math.exp(-2.6 * dt);
    sk.vx *= decay;
    sk.vz *= decay;
    sk.vy = Math.max(sk.vy, -6);
    if (sk.crashT <= 0) {
      sk.crashT = 0;
      $("crash-banner").classList.add("hidden");
    }
  } else {
    checkCollisions(newGround);
  }

  /* 统计 */
  sk.drop = sk.startY - sk.y;
  if (speed > sk.topSpeed) sk.topSpeed = speed;
  const phaseIdx = Math.floor(Math.max(0, sk.drop) / PALETTE_STEP);
  if (phaseIdx !== lastPhaseIdx) {
    lastPhaseIdx = phaseIdx;
    audio.chime();
    showToast(env.info().label);
    saveBest();
  }
}

function landImpact(impact: number) {
  const impactK = clamp(impact / 16, 0, 1);
  audio.thump(0.3 + impactK * 0.9);
  shake = Math.max(shake, impactK * 0.55);
  const dirX = -Math.sin(sk.heading);
  const dirZ = -Math.cos(sk.heading);
  _sv.set(sk.x - dirX * 0.5, sk.y + 0.2, sk.z - dirZ * 0.5);
  _vv.set((Math.random() - 0.5) * 4, 2.5 + impactK * 4, (Math.random() - 0.5) * 4).add(_dir.set(dirX, 0, dirZ).multiplyScalar(-3));
  spray.spawn(_sv, _vv, Math.floor(10 + impactK * 30), 0xffffff);
  if (impact > 17) {
    sk.vx *= 0.55;
    sk.vz *= 0.55;
    if (impact > 24) doCrash(true);
  }
}

function checkCollisions(groundY: number) {
  if (ghost) return;
  const airH = sk.y - groundY;
  const colliders = terrain.collidersNear(sk.x, sk.z);
  for (const c of colliders) {
    const dx = sk.x - c.x;
    const dz = sk.z - c.z;
    const rr = c.r + 0.42;
    if (dx * dx + dz * dz < rr * rr) {
      if (c.low && airH > 1.5) continue; // 跳过了矮岩石
      doCrash(false);
      return;
    }
  }
}

function doCrash(soft: boolean) {
  sk.crashT = soft ? 0.9 : CRASH_TIME;
  sk.vx *= 0.28;
  sk.vz *= 0.28;
  sk.charge = 0;
  sk.charging = false;
  sk.crashCount = (sk.crashCount ?? 0) + 1;
  audio.crash();
  shake = 0.8;
  $("crash-banner").classList.remove("hidden");
  _sv.set(sk.x, sk.y + 0.3, sk.z);
  _vv.set((Math.random() - 0.5) * 6, 3, (Math.random() - 0.5) * 6);
  spray.spawn(_sv, _vv, 26, 0xf2f6fb);
}

/* ---------- 喷雪 ---------- */
const _sv = new THREE.Vector3();
const _vv = new THREE.Vector3();
const _dir = new THREE.Vector3();

function emitCarveSpray(dt: number, speed01: number) {
  if (!sk.grounded) return;
  const dirX = -Math.sin(sk.heading);
  const dirZ = -Math.cos(sk.heading);
  const rightX = Math.cos(sk.heading);
  const rightZ = -Math.sin(sk.heading);
  const latAbs = Math.abs(sk.lat);
  const rate =
    speed01 * 7 + // 高速粉雪尾
    latAbs * 4 * (0.3 + sCarve.v) + // 侧滑擦雪
    sBrake.v * 10; // 搓雪减速
  let n = Math.floor(rate * dt + Math.random());
  n = Math.min(n, 14);
  for (let i = 0; i < n; i++) {
    const side = -Math.sign(sTurn.v || sk.lat || 1);
    _sv.set(
      sk.x - dirX * (0.5 + Math.random() * 0.5) + rightX * side * 0.25,
      sk.y + 0.15,
      sk.z - dirZ * (0.5 + Math.random() * 0.5) + rightZ * side * 0.25,
    );
    _vv.set(
      rightX * side * (1.5 + latAbs * 0.5) - dirX * 2.5,
      1 + Math.random() * 2.2,
      rightZ * side * (1.5 + latAbs * 0.5) - dirZ * 2.5,
    );
    spray.spawn(_sv, _vv, 1);
  }
}

/* ---------- 视角 ---------- */
const VIEWS = [
  { name: "跟拍", back: 7.8, up: 3.1, ahead: 8, fov: 64, roll: 0.3, fpv: false },
  { name: "远景", back: 16.5, up: 7.4, ahead: 13, fov: 56, roll: 0.2, fpv: false },
  { name: "第一视角", back: 0, up: 0, ahead: 0, fov: 78, roll: 0.4, fpv: true },
  { name: "自拍", back: -7.4, up: 2.7, ahead: 0, fov: 66, roll: 0.26, fpv: false },
];
let viewIdx = 0;

const camPos = new THREE.Vector3();
const camLook = new THREE.Vector3();
const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _q1 = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _tmpN = new THREE.Vector3();
let camInit = false;

function updateCamera(dt: number, t: number) {
  const view = VIEWS[viewIdx];
  const dirX = -Math.sin(sk.heading);
  const dirZ = -Math.cos(sk.heading);
  const rightX = Math.cos(sk.heading);
  const rightZ = -Math.sin(sk.heading);
  const speed01 = clamp(Math.hypot(sk.fwd, sk.lat) / 40, 0, 1);

  // 环顾角回正
  const decay = Math.exp(-2.4 * dt);
  ctrl.lookYaw *= decay;
  ctrl.lookPitch *= decay;

  let px: number, py: number, pz: number;
  let lx: number, ly: number, lz: number;

  if (view.fpv) {
    const h = skierRig.headWorld;
    px = h.x; py = h.y + 0.06; pz = h.z;
    _v1.set(dirX, 0, dirZ).applyAxisAngle(UP, ctrl.lookYaw * 0.8).normalize();
    _v2.set(rightX, 0, rightZ).applyAxisAngle(UP, ctrl.lookYaw * 0.8).normalize();
    _v1.applyAxisAngle(_v2, ctrl.lookPitch * 0.6 + 0.16);
    lx = px + _v1.x * 10; ly = py + _v1.y * 10; lz = pz + _v1.z * 10;
  } else {
    // 镜头在滑雪者身后（沿运动反方向），自拍视角 back 为负即在前方
    const bx = -dirX * view.back + rightX * Math.sin(t * 0.8) * 0.2;
    const bz = -dirZ * view.back + rightZ * Math.sin(t * 0.8) * 0.2;
    px = sk.x + bx;
    py = sk.y + view.up * (sk.grounded ? 1 : 0.72);
    pz = sk.z + bz;
    lx = sk.x + dirX * view.ahead;
    ly = sk.y + (view.back < 0 ? 2.2 : sk.grounded ? 1.3 : 0.9);
    lz = sk.z + dirZ * view.ahead;
    // 环顾：绕玩家转
    if (Math.abs(ctrl.lookYaw) > 0.01 || Math.abs(ctrl.lookPitch) > 0.01) {
      const r = Math.hypot(px - sk.x, pz - sk.z);
      const ang = Math.atan2(px - sk.x, pz - sk.z) - ctrl.lookYaw;
      px = sk.x + Math.sin(ang) * r;
      pz = sk.z + Math.cos(ang) * r;
      py += ctrl.lookPitch * 4;
      lx = sk.x; ly = sk.y + 1.2 + ctrl.lookPitch * 2; lz = sk.z;
    }
  }

  if (!camInit) {
    camPos.set(px, py, pz);
    camLook.set(lx, ly, lz);
    camInit = true;
  }
  const kp = 1 - Math.exp(-dt * 7);
  const kl = 1 - Math.exp(-dt * 10);
  camPos.lerp(_v1.set(px, py, pz), kp);
  camLook.lerp(_v2.set(lx, ly, lz), kl);

  // 防止镜头钻进雪里（腾空时贴得更低，避免被身后上坡抬走）
  const camGround = worldH(camPos.x, camPos.z);
  const minY = camGround + (sk.grounded ? 1.5 : 0.8);
  if (camPos.y < minY) camPos.y += (minY - camPos.y) * Math.min(1, dt * 10);

  // 抖动
  if (shake > 0.003) {
    camPos.x += (Math.random() - 0.5) * shake;
    camPos.y += (Math.random() - 0.5) * shake * 0.7;
    camPos.z += (Math.random() - 0.5) * shake;
  }
  shake *= Math.exp(-3.2 * dt);

  // 相机兜底：异常时重新对准滑雪者
  if (!Number.isFinite(camPos.x + camPos.y + camPos.z) || Math.abs(camPos.y) > 1e5) {
    camInit = false;
  }

  camera.position.copy(camPos);
  camera.lookAt(camLook);
  camera.rotateZ(-sTurn.v * view.roll - ctrl.lookYaw * 0.06);

  const targetFov = view.fov * (1 + speed01 * 0.1);
  if (Math.abs(camera.fov - targetFov) > 0.05) {
    camera.fov += (targetFov - camera.fov) * Math.min(1, dt * 4);
    camera.updateProjectionMatrix();
  }

  skierRig.setHeadVisible(!view.fpv);
}

/* ---------- 标题页漫游镜头 ---------- */
function titleCamera(t: number) {
  const gy = worldH(sk.x, sk.z);
  const a = t * 0.14;
  camera.position.set(sk.x + Math.cos(a) * 26, gy + 12 + Math.sin(t * 0.3) * 2, sk.z + Math.sin(a) * 26);
  camera.lookAt(sk.x, gy + 2, sk.z);
}

/* ---------- 状态机 ---------- */
type State = "title" | "ride" | "pause";
let state: State = "title";
let helpOpen = false;

const hudEl = $("hud");
const titleEl = $("title");
const pauseEl = $("pause");
const helpEl = $("help");

function startRide() {
  audio.start();
  audio.click();
  resetRun();
  state = "ride";
  titleEl.classList.add("hidden");
  pauseEl.classList.add("hidden");
  hudEl.classList.remove("hidden");
  camInit = false;
}

function pause() {
  if (state !== "ride") return;
  state = "pause";
  audio.click();
  saveBest();
  $("run-drop").textContent = `${Math.max(0, Math.round(sk.drop))} m`;
  $("run-top").textContent = `${Math.round(sk.topSpeed * 3.6)} km/h`;
  $("run-air").textContent = `${sk.airCount} 次`;
  $("run-best").textContent = `${Math.round(bestDrop)} m`;
  pauseEl.classList.remove("hidden");
}

function resume() {
  if (state !== "pause") return;
  audio.click();
  state = "ride";
  pauseEl.classList.add("hidden");
  helpEl.classList.add("hidden");
  helpOpen = false;
}

function backToTitle() {
  state = "title";
  pauseEl.classList.add("hidden");
  hudEl.classList.add("hidden");
  titleEl.classList.remove("hidden");
}

function resetToTop() {
  audio.click();
  resetRun();
  camInit = false;
  if (state === "pause") resume();
  showToast("回到山顶");
}

function toggleHelp() {
  helpOpen = !helpOpen;
  helpEl.classList.toggle("hidden", !helpOpen);
  if (helpOpen && state === "ride") pause();
}

function saveBest() {
  if (sk.drop > bestDrop) {
    bestDrop = sk.drop;
    try {
      localStorage.setItem("snowline.best", String(Math.round(bestDrop)));
    } catch { /* 忽略 */ }
  }
}

function cycleView(d: number) {
  if (state === "title") return;
  viewIdx = (viewIdx + d + VIEWS.length) % VIEWS.length;
  $("view-name").textContent = VIEWS[viewIdx].name;
  showToast(`视角 · ${VIEWS[viewIdx].name}`);
  audio.click();
}

let toastTimer = 0;
function showToast(text: string) {
  const el = $("toast");
  el.textContent = text;
  el.classList.add("on");
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.classList.remove("on"), 1600);
}

function onAction(a: GameAction) {
  switch (a) {
    case "help":
      toggleHelp();
      break;
    case "pause":
      if (helpOpen) toggleHelp();
      else if (state === "ride") pause();
      else if (state === "pause") resume();
      break;
    case "confirm":
      if (helpOpen) toggleHelp();
      else if (state === "title") startRide();
      else if (state === "pause") resume();
      break;
    case "view": cycleView(1); break;
    case "viewBack": cycleView(-1); break;
    case "mute": {
      const muted = audio.toggleMute();
      $("sound-name").textContent = muted ? "关" : "开";
      showToast(muted ? "声音 关" : "声音 开");
      break;
    }
    case "fs":
      if (document.fullscreenElement) void document.exitFullscreen();
      else void document.documentElement.requestFullscreen().catch(() => {});
      break;
    case "reset":
      if (state !== "title") resetToTop();
      break;
  }
}

/* ---------- UI 绑定 ---------- */
$("btn-start").addEventListener("click", startRide);
$("btn-help").addEventListener("click", () => { toggleHelp(); });
$("btn-help-back").addEventListener("click", () => { if (helpOpen) toggleHelp(); });
$("btn-resume").addEventListener("click", resume);
$("btn-top").addEventListener("click", resetToTop);
$("btn-view").addEventListener("click", () => cycleView(1));
$("btn-sound").addEventListener("click", () => onAction("mute"));
$("btn-fs").addEventListener("click", () => onAction("fs"));
$("btn-help2").addEventListener("click", () => { if (!helpOpen) toggleHelp(); });

document.addEventListener("visibilitychange", () => {
  if (document.hidden && state === "ride") pause();
});

window.addEventListener("resize", () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});

/* ---------- HUD ---------- */
const speedEl = $("speed");
const dropEl = $("drop");
const clockEl = $("clock");
const weatherEl = $("weather");
const airEl = $("air");
const chargeEl = $("charge");
const chargeBar = chargeEl.querySelector("i") as HTMLElement;

function updateHud() {
  const speed = Math.hypot(sk.fwd, sk.lat);
  const kmh = Math.max(0, Math.round(speed * 3.6));
  speedEl.textContent = String(kmh);
  speedEl.parentElement?.classList.toggle("hot", kmh >= 120);
  dropEl.textContent = String(Math.max(0, Math.round(sk.drop)));
  const info = env.info();
  clockEl.textContent = info.clock;
  weatherEl.textContent = info.label;
  airEl.textContent = Math.max(0, sk.grounded ? 0 : sk.airTime).toFixed(1);
  chargeEl.classList.toggle("on", sk.charging);
  chargeBar.style.width = `${Math.round(sk.charge * 100)}%`;
}

/* ---------- 主循环 ---------- */
let last = performance.now();
let t = 0;

function frame(now: number) {
  requestAnimationFrame(frame);
  try {
    tickFrame(now);
  } catch (err) {
    (window as unknown as Record<string, unknown>).__SNOW_ERR = String(err);
    console.error(err);
  }
}

function tickFrame(now: number) {
  const dt = Math.min(0.033, (now - last) / 1000 || 0.016);
  last = now;
  t += dt;
  ctrl.tick(dt);

  if (state === "ride") {
    stepPhysics(dt);
    sanityCheck();
    emitCarveSpray(dt, clamp(Math.hypot(sk.fwd, sk.lat) / 40, 0, 1));
  }

  terrain.update(sk.x, sk.z);
  terrain.pump(state === "title" ? 14 : 5);

  // 滑雪者姿态与朝向
  const groundY = worldH(sk.x, sk.z);
  const speed = Math.hypot(sk.fwd, sk.lat);
  const pose = {
    crouch: clamp(0.18 + sBrake.v * 0.28 + sCarve.v * 0.22 + (1 - clamp(speed / 30, 0, 1)) * 0.12, 0, 0.85),
    lean: sTurn.v * (0.55 + sCarve.v * 0.45),
    edge: sTurn.v * sCarve.v * 1.4 + sBrake.v * 0.2,
    charge: sk.charge,
    air: !sk.grounded,
    land: sk.grounded ? clamp(Math.abs(sk.lat) / 10, 0, 0.4) : 0,
    pole: sk.grounded && ctrl.tuck && speed < 11 ? 1 : 0,
    crash: sk.crashT > 0 ? 0.3 + 0.7 * (1 - sk.crashT / CRASH_TIME) : 0,
    speed01: clamp(speed / 40, 0, 1),
  };
  skierRig.update(pose, dt, t);

  // 贴地 + 朝向（上方向平滑贴住坡面）
  _tmpN.copy(worldNormal(sk.x, sk.z));
  const alignK = sk.grounded ? 1 - Math.exp(-dt * 9) : 1 - Math.exp(-dt * 0.9);
  upSmooth.lerp(_tmpN, alignK).normalize();
  _q1.setFromUnitVectors(UP, upSmooth);
  _q2.setFromAxisAngle(UP, sk.heading);
  skierRig.group.quaternion.copy(_q1).multiply(_q2);
  const poseCrouch = pose.crouch + pose.charge * 0.35;
  skierRig.group.position.set(
    sk.x,
    (sk.grounded ? groundY : sk.y) + 0.34 + poseCrouch * 0.3 + (pose.crash > 0 ? 0.15 : 0),
    sk.z,
  );

  env.update(dt, t, skierRig.group.position, Math.max(0, sk.drop));
  renderer.toneMappingExposure = env.exposure();
  spray.update(dt);

  if (state === "ride") {
    updateCamera(dt, t);
    updateHud();
    audio.update({
      speed01: clamp(speed / 40, 0, 1),
      grounded: sk.grounded,
      air01: sk.grounded ? 0 : 1,
      carve01: sCarve.v * (0.3 + 0.7 * Math.abs(sTurn.v)) + sBrake.v * 0.5,
      brake01: sBrake.v,
      night01: env.night(),
    });
  } else if (state === "title") {
    titleCamera(t);
    audio.update({ speed01: 0, grounded: true, air01: 0, carve01: 0, brake01: 0, night01: env.night() });
  }
  // pause：画面定格，只继续渲染

  // WebGPU 光线步进画面（three.js 内容画在其上的透明层）
  if (gpuRenderer && state !== "pause") {
    ensureRunBuffer(-sk.z);
    camera.updateMatrixWorld();
    const e = camera.matrixWorld.elements;
    const gu = env.gpuUniforms();
    gpuRenderer.frame({
      // 高度场以公里为单位：相机位置换算（m → km）
      camPos: { x: camera.position.x / 1000, y: camera.position.y / 1000, z: camera.position.z / 1000 },
      camRight: { x: e[0], y: e[1], z: e[2] },
      camUp: { x: e[4], y: e[5], z: e[6] },
      camFwd: { x: -e[8], y: -e[9], z: -e[10] },
      tanHalfFov: Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2),
      aspect: camera.aspect,
      time: t,
      exposure: gu.exposure,
      sunDir: { x: gu.sunDir.x, y: gu.sunDir.y, z: gu.sunDir.z },
      sunI: gu.sunI,
      sunColor: gu.sunColor,
      skyTop: gu.skyTop,
      skyMid: gu.skyMid,
      skyBot: gu.skyBot,
      haze: gu.haze,
      stars: gu.stars,
      night: gu.night,
        cloudAmt: Math.min(1, gu.snow * 0.42),
        fogDensity: gu.fogDensity,
        runS0: runBufS0,
      }, innerWidth, innerHeight);
  }

  renderer.render(scene, camera);
}

/* ---------- 启动 ---------- */
(async () => {
  if (GPU_MODE) {
    gpuRenderer = await createGpuRenderer(document.body);
    if (!gpuRenderer) {
      // 无 WebGPU：回退传统渲染路径
      location.replace(location.pathname + "?legacy");
      return;
    }
    ensureRunBuffer(0);
  }
  resetRun();
  terrain.update(0, 0);
  terrain.pump(120); // 首帧多建几块，避免标题页空地面
  requestAnimationFrame(frame);
})();

// 调试钩子（供自动化测试读取状态；隐藏标签页中 RAF 被节流时可用 step 手动推帧）
(window as unknown as Record<string, unknown>).__SNOW = {
  state: () => state,
  sk,
  view: () => VIEWS[viewIdx].name,
  skierPos: () => skierRig.group.position.toArray(),
  camPos: () => camera.position.toArray(),
  renderInfo: () => ({
    calls: renderer.info.render.calls,
    tris: renderer.info.render.triangles,
  }),
  start: () => startRide(),
  ghost: (v: boolean) => (ghost = v),
  /** 调试用：回到某 z 处的雪沟中心 */
  center: (z: number) => worldMeander(z),
  /** 调试用：世界高度采样 */
  h: (x: number, z: number) => worldH(x, z),
  /** 逐帧轨迹（每 6 帧采样一次，step 时记录） */
  hist: [] as Array<{ z: number; fwd: number; lat: number; g: boolean; crash: number; crashN: number }>,
  step: (n = 60) => {
    const hist = (window as unknown as { __SNOW: { hist: unknown[] } }).__SNOW.hist;
    hist.length = 0;
    let fake = performance.now();
    for (let i = 0; i < n; i++) {
      fake += 16.7;
      tickFrame(fake);
      if (i % 6 === 0) {
        hist.push({
          z: +sk.z.toFixed(2),
          fwd: +sk.fwd.toFixed(2),
          lat: +sk.lat.toFixed(2),
          g: sk.grounded,
          crash: +sk.crashT.toFixed(2),
          crashN: sk.crashCount ?? 0,
        });
      }
    }
    return true;
  },
  key: (code: string, down: boolean) => {
    window.dispatchEvent(new KeyboardEvent(down ? "keydown" : "keyup", { code, bubbles: true }));
  },
};
