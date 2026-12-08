import * as THREE from "three";
import { clamp01, hash3, lerp } from "./noise";
import { makeDotTexture } from "./spray";

/**
 * 环境与时段：天空穹顶着色器 + 远山 / 城市剪影 + 降雪 + 光照。
 * 下落一定距离后时段切换：上午 → 黄昏 → 夜 → 风雪，循环。
 */

export interface Palette {
  time: string;
  weather: string;
  clockMin: number; // 当日分钟
  skyTop: number;
  skyMid: number;
  skyBot: number;
  fog: number;
  fogDensity: number;
  sun: number;
  sunI: number;
  sunDir: THREE.Vector3;
  hemiSky: number;
  hemiGround: number;
  hemiI: number;
  snow: number; // 降雪量 0..1.5
  stars: number;
  ridge: number; // 远山颜色
  ridgeNear: number;
  city: number; // 城市楼体
  windows: number; // 城市灯窗 0..1
  backdrop: number;
  exposure: number;
}

const P = (p: Palette) => p;

export const PALETTES: Palette[] = [
  P({
    time: "上午", weather: "小雪", clockMin: 9 * 60 + 40,
    skyTop: 0x5f9bd4, skyMid: 0xa8cdec, skyBot: 0xeef5fb,
    fog: 0xdce8f2, fogDensity: 0.0030,
    sun: 0xfff2dc, sunI: 1.6, sunDir: new THREE.Vector3(-0.42, 0.58, -0.5).normalize(),
    hemiSky: 0xcfe2f5, hemiGround: 0x9db2c6, hemiI: 0.85,
    snow: 0.55, stars: 0,
    ridge: 0xa9c3dd, ridgeNear: 0xc4d7e8, city: 0x8fa2b8, windows: 0.12,
    backdrop: 0xd7e3ee, exposure: 1.0,
  }),
  P({
    time: "黄昏", weather: "晴", clockMin: 18 * 60 + 10,
    skyTop: 0x2e3a68, skyMid: 0xd7895f, skyBot: 0xf6c493,
    fog: 0xd9a892, fogDensity: 0.0027,
    sun: 0xff9d5c, sunI: 1.25, sunDir: new THREE.Vector3(0.3, 0.16, -0.72).normalize(),
    hemiSky: 0xd9a08c, hemiGround: 0x5c5668, hemiI: 0.6,
    snow: 0.3, stars: 0.18,
    ridge: 0x7d6a88, ridgeNear: 0xa98a90, city: 0x5a5570, windows: 0.55,
    backdrop: 0xc9a2a0, exposure: 1.0,
  }),
  P({
    time: "夜", weather: "大雪", clockMin: 21 * 60 + 30,
    skyTop: 0x070d1e, skyMid: 0x16223e, skyBot: 0x2a3854,
    fog: 0x1e2a44, fogDensity: 0.0032,
    sun: 0xbdd4ff, sunI: 0.55, sunDir: new THREE.Vector3(0.35, 0.72, -0.3).normalize(),
    hemiSky: 0x2c3a63, hemiGround: 0x141a2c, hemiI: 0.42,
    snow: 1.0, stars: 1,
    ridge: 0x2e3d5e, ridgeNear: 0x3b4d72, city: 0x1b2334, windows: 1,
    backdrop: 0x2a3550, exposure: 1.12,
  }),
  P({
    time: "正午", weather: "风雪", clockMin: 13 * 60 + 20,
    skyTop: 0x8f9aa8, skyMid: 0xb9c3cd, skyBot: 0xd9dfe5,
    fog: 0xc4cdd5, fogDensity: 0.0044,
    sun: 0xe2e8ee, sunI: 0.7, sunDir: new THREE.Vector3(0.1, 0.6, -0.4).normalize(),
    hemiSky: 0xc4ccd4, hemiGround: 0x8d97a0, hemiI: 0.8,
    snow: 1.5, stars: 0,
    ridge: 0xb4bfc9, ridgeNear: 0xc2ccd4, city: 0x8b96a2, windows: 0.2,
    backdrop: 0xccd4db, exposure: 0.96,
  }),
];

/** 每滑降多少米切换时段 */
export const PALETTE_STEP = 1150;

const skyVert = /* glsl */ `
varying vec3 vDir;
void main() {
  vDir = position;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
}
`;

const skyFrag = /* glsl */ `
uniform vec3 cTop;
uniform vec3 cMid;
uniform vec3 cBot;
uniform vec3 sunDir;
uniform vec3 sunColor;
uniform float stars;
varying vec3 vDir;

float hash(vec3 p) {
  return fract(sin(dot(p, vec3(12.9898, 78.233, 45.164))) * 43758.5453);
}

void main() {
  vec3 d = normalize(vDir);
  float h = d.y;
  vec3 col = mix(cBot, cMid, smoothstep(-0.08, 0.14, h));
  col = mix(col, cTop, smoothstep(0.14, 0.62, h));

  // 太阳 / 月亮：小亮核 + 大光晕
  float sd = max(dot(d, normalize(sunDir)), 0.0);
  float core = pow(sd, 1400.0) * 2.6;
  float halo = pow(sd, 22.0) * 0.28;
  col += sunColor * (core + halo);

  // 星星（夜间）
  if (stars > 0.01 && h > 0.02) {
    vec3 sp = floor(d * 220.0);
    float s = hash(sp);
    float tw = step(0.9975, s);
    float flick = 0.6 + 0.4 * hash(sp + 1.7);
    col += vec3(0.9, 0.95, 1.0) * tw * flick * stars * smoothstep(0.02, 0.3, h);
  }

  gl_FragColor = vec4(col, 1.0);
}
`;

export interface Env {
  update(dt: number, t: number, player: THREE.Vector3, drop: number): void;
  /** 当前插值后的时段信息（给 HUD） */
  info(): { clock: string; label: string };
  paletteAt(drop: number): { a: Palette; b: Palette; t: number };
  setQuality(high: boolean): void;
  /** GPU 模式：隐藏 three.js 的天空 / 远景 / 城市（由光线步进着色器绘制） */
  setOverlay(on: boolean): void;
  /** GPU 模式每帧读取的当前调色状态 */
  gpuUniforms(): {
    sunDir: THREE.Vector3;
    sunI: number;
    sunColor: THREE.Color;
    skyTop: THREE.Color;
    skyMid: THREE.Color;
    skyBot: THREE.Color;
    haze: THREE.Color;
    fogDensity: number;
    stars: number;
    night: number;
    exposure: number;
    snow: number;
  };
  sunLight: THREE.DirectionalLight;
  /** 当前曝光（随时段微调） */
  exposure(): number;
  /** 夜晚程度 0..1（音频氛围用） */
  night(): number;
}

function blendColor(a: number, b: number, t: number, out: THREE.Color): THREE.Color {
  out.setHex(a, THREE.SRGBColorSpace);
  const c2 = _c2.setHex(b, THREE.SRGBColorSpace);
  return out.lerp(c2, t);
}

const _c2 = new THREE.Color();

export function createEnv(scene: THREE.Scene): Env {
  /* --- 天空穹顶 --- */
  const skyUniforms = {
    cTop: { value: new THREE.Color() },
    cMid: { value: new THREE.Color() },
    cBot: { value: new THREE.Color() },
    sunDir: { value: new THREE.Vector3() },
    sunColor: { value: new THREE.Color() },
    stars: { value: 0 },
  };
  const sky = new THREE.Mesh(
    new THREE.SphereGeometry(2600, 32, 18),
    new THREE.ShaderMaterial({
      vertexShader: skyVert,
      fragmentShader: skyFrag,
      uniforms: skyUniforms,
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
    }),
  );
  scene.add(sky);

  scene.fog = new THREE.FogExp2(0xdce8f2, 0.003);

  /* --- 光照 --- */
  const hemi = new THREE.HemisphereLight(0xcfe2f5, 0x9db2c6, 0.85);
  scene.add(hemi);
  const sunLight = new THREE.DirectionalLight(0xfff2dc, 1.6);
  sunLight.castShadow = true;
  sunLight.shadow.mapSize.set(1024, 1024);
  sunLight.shadow.camera.near = 10;
  sunLight.shadow.camera.far = 300;
  sunLight.shadow.camera.left = -50;
  sunLight.shadow.camera.right = 50;
  sunLight.shadow.camera.top = 50;
  sunLight.shadow.camera.bottom = -50;
  sunLight.shadow.bias = -0.0004;
  sunLight.shadow.normalBias = 0.5;
  scene.add(sunLight);
  scene.add(sunLight.target);

  /* --- 远山两环（剪影，手动上雾色） --- */
  const ridgeFarMat = new THREE.MeshBasicMaterial({ color: 0xa9c3dd, fog: false });
  const ridgeNearMat = new THREE.MeshBasicMaterial({ color: 0xc4d7e8, fog: false });
  const ridgeFar = makeRidge(1900, 3000, 620, 1150, 24, ridgeFarMat);
  const ridgeNear = makeRidge(1050, 1500, 260, 560, 20, ridgeNearMat);
  scene.add(ridgeFar, ridgeNear);

  function makeRidge(rMin: number, rMax: number, hMin: number, hMax: number, n: number, material: THREE.Material): THREE.Group {
    const g = new THREE.Group();
    const geoCache = new THREE.ConeGeometry(1, 1, 5);
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2 + hash3(i, 7, 3) * 0.5;
      const r = lerp(rMin, rMax, hash3(i, 13, 5));
      const h = lerp(hMin, hMax, hash3(i, 17, 7));
      const w = h * (1.3 + hash3(i, 23, 9) * 0.9);
      const m = new THREE.Mesh(geoCache, material);
      m.scale.set(w, h, w);
      m.position.set(Math.cos(a) * r, -h * 0.28 + hash3(i, 29, 11) * -120, Math.sin(a) * r);
      m.rotation.y = hash3(i, 31, 13) * Math.PI;
      g.add(m);
    }
    return g;
  }

  /* --- 谷底城市剪影 + 夜间灯窗 --- */
  const cityGroup = new THREE.Group();
  const cityMat = new THREE.MeshBasicMaterial({ color: 0x8fa2b8, fog: false });
  const bGeo = new THREE.BoxGeometry(1, 1, 1);
  const winPos: number[] = [];
  for (let i = 0; i < 46; i++) {
    const bx = (hash3(i, 3, 1) - 0.5) * 720;
    const bz = -(hash3(i, 5, 2) * 320);
    const bh = 14 + hash3(i, 7, 3) * 44;
    const bw = 10 + hash3(i, 9, 4) * 26;
    const bd = 10 + hash3(i, 11, 5) * 22;
    const m = new THREE.Mesh(bGeo, cityMat);
    m.position.set(bx, bh / 2, bz);
    m.scale.set(bw, bh, bd);
    cityGroup.add(m);
    // 灯窗：在楼体面上撒点
    const nWin = 6 + Math.floor(hash3(i, 13, 6) * 10);
    for (let w = 0; w < nWin; w++) {
      const side = hash3(i, w, 21) > 0.5 ? 1 : -1;
      winPos.push(
        bx + side * (bw / 2 + 0.6),
        3 + hash3(i, w, 23) * (bh - 5),
        bz + (hash3(i, w, 27) - 0.5) * bd,
      );
    }
  }
  const winGeo = new THREE.BufferGeometry();
  winGeo.setAttribute("position", new THREE.Float32BufferAttribute(winPos, 3));
  const winMat = new THREE.PointsMaterial({
    color: 0xffd9a0,
    size: 2.4,
    transparent: true,
    opacity: 0.1,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    fog: false,
    sizeAttenuation: true,
  });
  const winPoints = new THREE.Points(winGeo, winMat);
  cityGroup.add(winPoints);
  scene.add(cityGroup);

  /* --- 谷底远景垫盘（遮住分块边缘） --- */
  const backdropMat = new THREE.MeshBasicMaterial({ color: 0xd7e3ee, fog: false });
  const backdrop = new THREE.Mesh(new THREE.CircleGeometry(2400, 40), backdropMat);
  backdrop.rotation.x = -Math.PI / 2;
  scene.add(backdrop);

  /* --- 降雪 --- */
  const SNOW_MAX = 2400;
  const snowGeo = new THREE.BufferGeometry();
  const snowPos = new Float32Array(SNOW_MAX * 3);
  const snowVel = new Float32Array(SNOW_MAX);
  for (let i = 0; i < SNOW_MAX; i++) {
    snowPos[i * 3] = (Math.random() - 0.5) * 260;
    snowPos[i * 3 + 1] = Math.random() * 130;
    snowPos[i * 3 + 2] = (Math.random() - 0.5) * 260;
    snowVel[i] = 5 + Math.random() * 6;
  }
  snowGeo.setAttribute("position", new THREE.BufferAttribute(snowPos, 3));
  const snowMat = new THREE.PointsMaterial({
    color: 0xffffff,
    size: 0.7,
    map: makeDotTexture(),
    transparent: true,
    opacity: 0.85,
    depthWrite: false,
    sizeAttenuation: true,
  });
  const snow = new THREE.Points(snowGeo, snowMat);
  snow.frustumCulled = false;
  scene.add(snow);

  /* --- 时段混合 --- */
  const cur = { ...PALETTES[0] } as Palette;
  cur.sunDir = PALETTES[0].sunDir.clone();
  const cA = new THREE.Color();
  const colTmp = new THREE.Color();
  let paletteT = 0; // 当前到下一个时段的过渡 0..1
  let night01 = 0;

  function paletteAt(drop: number): { a: Palette; b: Palette; t: number } {
    const idx = Math.floor(drop / PALETTE_STEP) % PALETTES.length;
    const next = (idx + 1) % PALETTES.length;
    const seg = drop % PALETTE_STEP;
    const t = smoothWindow(seg / PALETTE_STEP); // 只在末尾 25% 过渡
    return { a: PALETTES[idx], b: PALETTES[next], t };
  }

  function smoothWindow(x: number): number {
    // 前 75% 保持 a，后 25% 平滑过渡到 b
    return clamp01((x - 0.75) / 0.25);
  }

  function applyPalette(drop: number, player: THREE.Vector3, dt: number) {
    const { a, b, t } = paletteAt(drop);
    const k = 1 - Math.exp(-dt * 1.5); // 再平滑一次
    paletteT = lerp(paletteT, t, k);

    blendColor(a.skyTop, b.skyTop, paletteT, skyUniforms.cTop.value);
    blendColor(a.skyMid, b.skyMid, paletteT, skyUniforms.cMid.value);
    blendColor(a.skyBot, b.skyBot, paletteT, skyUniforms.cBot.value);
    blendColor(a.sun, b.sun, paletteT, skyUniforms.sunColor.value);
    skyUniforms.stars.value = lerp(a.stars, b.stars, paletteT);
    cur.sunDir.lerpVectors(a.sunDir, b.sunDir, paletteT).normalize();
    skyUniforms.sunDir.value.copy(cur.sunDir);

    blendColor(a.fog, b.fog, paletteT, colTmp);
    (scene.fog as THREE.FogExp2).color.copy(colTmp);
    (scene.fog as THREE.FogExp2).density = lerp(a.fogDensity, b.fogDensity, paletteT);

    blendColor(a.sun, b.sun, paletteT, cA);
    sunLight.color.copy(cA);
    sunLight.intensity = lerp(a.sunI, b.sunI, paletteT);
    blendColor(a.hemiSky, b.hemiSky, paletteT, hemi.color);
    blendColor(a.hemiGround, b.hemiGround, paletteT, hemi.groundColor);
    hemi.intensity = lerp(a.hemiI, b.hemiI, paletteT);

    blendColor(a.ridge, b.ridge, paletteT, ridgeFarMat.color);
    blendColor(a.ridgeNear, b.ridgeNear, paletteT, ridgeNearMat.color);
    blendColor(a.city, b.city, paletteT, cityMat.color);
    blendColor(a.backdrop, b.backdrop, paletteT, backdropMat.color);
    winMat.opacity = lerp(a.windows, b.windows, paletteT) * 0.9;
    night01 = lerp(a.stars, b.stars, paletteT);

    // 时段信息（给 HUD 用原始标签而非插值）
    const idx = t > 0.5 ? PALETTES.indexOf(b) : PALETTES.indexOf(a);
    const p = PALETTES[idx];
    cur.time = p.time;
    cur.weather = p.weather;
    cur.clockMin = p.clockMin;
    cur.exposure = lerp(a.exposure, b.exposure, paletteT);
    cur.snow = lerp(a.snow, b.snow, paletteT);

    // 降雪跟随玩家 + 飘落
    const count = Math.floor(SNOW_MAX * clamp01(cur.snow / 1.2));
    snowGeo.setDrawRange(0, count);
    snowMat.opacity = 0.55 + 0.3 * clamp01(cur.snow);
  }

  let snowWind = 0;
  function updateSnow(dt: number, t: number, player: THREE.Vector3) {
    snowWind = Math.sin(t * 0.23) * 6 + Math.sin(t * 0.11 + 2) * 4;
    const arr = snowGeo.attributes.position.array as Float32Array;
    const count = Math.min(snowGeo.drawRange.count, SNOW_MAX);
    for (let i = 0; i < count; i++) {
      const i3 = i * 3;
      arr[i3 + 1] -= snowVel[i] * dt;
      arr[i3] += (Math.sin(t * 1.7 + i) * 1.2 + snowWind) * dt;
      // 包回以相机为中心的盒子
      const dx = arr[i3] - player.x;
      const dy = arr[i3 + 1] - player.y;
      const dz = arr[i3 + 2] - player.z;
      if (dy < -70) arr[i3 + 1] += 130;
      if (dy > 60) arr[i3 + 1] -= 130;
      if (dx > 130) arr[i3] -= 260; else if (dx < -130) arr[i3] += 260;
      if (dz > 130) arr[i3 + 2] -= 260; else if (dz < -130) arr[i3 + 2] += 260;
    }
    snowGeo.attributes.position.needsUpdate = true;
  }

  function update(dt: number, t: number, player: THREE.Vector3, drop: number) {
    applyPalette(drop, player, dt);
    updateSnow(dt, t, player);

    sky.position.set(player.x, player.y, player.z);
    backdrop.position.set(player.x, player.y - 46, player.z);
    ridgeFar.position.set(player.x, player.y - 40, player.z);
    ridgeNear.position.set(player.x * 0.94, player.y - 26, player.z);
    cityGroup.position.set(
      player.x * 0.6 + Math.sin(player.z * 0.001) * 40,
      player.y - 300,
      player.z - 1500,
    );

    // 太阳（阴影相机跟随玩家）
    sunLight.position.copy(player).addScaledVector(cur.sunDir, 130);
    sunLight.target.position.copy(player);
    sunLight.target.updateMatrixWorld();
  }

  function info() {
    const mm = Math.floor(cur.clockMin) % 1440;
    const hh = String(Math.floor(mm / 60)).padStart(2, "0");
    const mi = String(mm % 60).padStart(2, "0");
    return { clock: `${hh}:${mi}`, label: `${cur.time} · ${cur.weather}` };
  }

  function setQuality(high: boolean) {
    sunLight.castShadow = high;
    snowMat.size = high ? 0.55 : 0.45;
  }

  /** GPU 模式：天空 / 远景 / 城市由光线步进着色器绘制，隐藏 three.js 对应物 */
  function setOverlay(on: boolean) {
    sky.visible = !on;
    backdrop.visible = !on;
    ridgeFar.visible = !on;
    ridgeNear.visible = !on;
    cityGroup.visible = !on;
  }

  /** GPU 模式每帧读取的当前调色状态（three.Color 已是线性值） */
  function gpuUniforms() {
    const fog = scene.fog as THREE.FogExp2;
    return {
      sunDir: cur.sunDir,
      sunI: sunLight.intensity,
      sunColor: skyUniforms.sunColor.value,
      skyTop: skyUniforms.cTop.value,
      skyMid: skyUniforms.cMid.value,
      skyBot: skyUniforms.cBot.value,
      haze: fog.color,
      fogDensity: fog.density,
      stars: skyUniforms.stars.value,
      night: night01,
      exposure: cur.exposure,
      snow: cur.snow,
    };
  }

  return {
    update, info, paletteAt, setQuality, sunLight,
    exposure: () => cur.exposure, night: () => night01,
    setOverlay, gpuUniforms,
  };
}
