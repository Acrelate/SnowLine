import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { fbm, hash3, clamp01, smooth01 } from "./noise";

/** 基础坡度：下山方向为 -Z，每前进 1m 下降 SLOPE_TAN 米 */
export const SLOPE_TAN = 0.82;

/** 雪沟（更平整的自然线路）中心线的 x 坐标 */
export function meanderX(z: number): number {
  return Math.sin(z * 0.0045) * 70 + Math.sin(z * 0.0017 + 2.3) * 110;
}

/** 到雪沟中心线的横向距离，用于找“线”、种树 */
export function gullyDist(x: number, z: number): number {
  return Math.abs(x - meanderX(z));
}

/** 全局地形高度：基础斜坡 + 大小雪包 + 蜿蜒雪沟 + 两侧谷壁 */
export function terrainHeight(x: number, z: number): number {
  // 输入域钳制，防止极端输入导致谷壁平方项溢出
  x = x > 5e4 ? 5e4 : x < -5e4 ? -5e4 : x;
  z = z > 5e4 ? 5e4 : z < -5e4 ? -5e4 : z;
  const base = z * SLOPE_TAN;
  const off = gullyDist(x, z);
  const outside = smooth01((off - 24) / 110); // 0 在沟内，1 在沟外
  const rough = 1 - outside * 0.72;

  let h = base;
  // 幅度受控：保证基础坡度始终主导，只在坡上叠加起伏
  h += (fbm(x * 0.016, z * 0.012, 4) - 0.5) * 12 * (0.5 + 0.5 * rough);
  h += (fbm(x * 0.055 + 31.7, z * 0.045, 3) - 0.5) * 6 * rough;
  h += (fbm(x * 0.21, z * 0.17, 2) - 0.5) * 2.4 * rough;

  // 谷壁：离沟越远越是陡峭大山
  const side = Math.max(0, Math.abs(x) - 200);
  const wall = Math.min(side * side * 0.0026, 6000);
  h += wall + (fbm(x * 0.008 + 7.3, z * 0.006, 3) - 0.35) * Math.min(150, side * 0.9 + 6);
  return h;
}

/** 找一段持续向下的坡作为起点，避免出生在噪声上坡上 */
export function findStart(): { x: number; z: number; y: number } {
  for (let z = 0; z > -500; z -= 4) {
    const x = meanderX(z);
    const h0 = terrainHeight(x, z);
    const h1 = terrainHeight(x, z - 8);
    if ((h0 - h1) / 8 > 0.6) return { x, z, y: h0 };
  }
  return { x: meanderX(0), z: 0, y: terrainHeight(meanderX(0), 0) };
}

const _n = new THREE.Vector3();
export function terrainNormal(x: number, z: number, out: THREE.Vector3 = _n): THREE.Vector3 {
  const e = 1.3;
  const hL = terrainHeight(x - e, z);
  const hR = terrainHeight(x + e, z);
  const hD = terrainHeight(x, z - e);
  const hU = terrainHeight(x, z + e);
  out.set(hL - hR, 2 * e, hD - hU).normalize();
  return out;
}

/* ------------------------------------------------------------------ */
/* 分块地形                                                            */
/* ------------------------------------------------------------------ */

const CHUNK = 96; // 世界尺寸
const SEG = 32; // 每边分段
const RADIUS = 4; // 保留半径（块）

interface Collider {
  x: number;
  z: number;
  r: number;
  /** 岩石较矮，跳起来可以越过；树不行 */
  low: boolean;
}

interface Chunk {
  group: THREE.Group;
  colliders: Collider[];
}

function tinted(geo: THREE.BufferGeometry, hex: number): THREE.BufferGeometry {
  const c = new THREE.Color(hex);
  const n = geo.attributes.position.count;
  const arr = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    arr[i * 3] = c.r;
    arr[i * 3 + 1] = c.g;
    arr[i * 3 + 2] = c.b;
  }
  geo.setAttribute("color", new THREE.BufferAttribute(arr, 3));
  return geo;
}

function buildTreeGeometry(): THREE.BufferGeometry {
  const trunk = tinted(new THREE.CylinderGeometry(0.13, 0.2, 1.3, 5), 0x4a3626);
  trunk.translate(0, 0.65, 0);
  const c1 = tinted(new THREE.ConeGeometry(1.5, 2.2, 6), 0x28483a);
  c1.translate(0, 2.0, 0);
  const c2 = tinted(new THREE.ConeGeometry(1.1, 1.9, 6), 0x33584a);
  c2.translate(0, 3.2, 0);
  const c3 = tinted(new THREE.ConeGeometry(0.65, 1.5, 6), 0xcfe0da);
  c3.translate(0, 4.3, 0);
  return mergeGeometries([trunk, c1, c2, c3])!;
}

function buildRockGeometry(): THREE.BufferGeometry {
  const rock = tinted(new THREE.IcosahedronGeometry(1, 0), 0x767e88);
  const cap = tinted(new THREE.IcosahedronGeometry(0.72, 0), 0xe8eef4);
  cap.scale(1, 0.55, 1);
  cap.translate(0, 0.5, 0.15);
  return mergeGeometries([rock, cap])!;
}

const _tmpC = new THREE.Color();

export interface Terrain {
  group: THREE.Group;
  update(px: number, pz: number): void;
  /** 每帧限额建块，避免卡顿 */
  pump(budgetMs: number): void;
  collidersNear(x: number, z: number): Collider[];
  setShadowed(on: boolean): void;
}

export interface TerrainOptions {
  /** 覆盖地形高度函数（GPU 模式注入高度场镜像） */
  heightFn?: (x: number, z: number) => number;
  /** 覆盖雪道中心线 */
  meanderFn?: (z: number) => number;
  /** 是否生成地面网格（GPU 模式由光线步进着色器画地面，关掉） */
  groundMeshes?: boolean;
}

export function createTerrain(scene: THREE.Scene, opts: TerrainOptions = {}): Terrain {
  const heightAt = opts.heightFn ?? terrainHeight;
  const meanderAt = opts.meanderFn ?? meanderX;
  const ground = opts.groundMeshes !== false;
  const normalAt = (x: number, z: number) => {
    const e = 1.3;
    const hL = heightAt(x - e, z);
    const hR = heightAt(x + e, z);
    const hD = heightAt(x, z - e);
    const hU = heightAt(x, z + e);
    return { x: (hL - hR) / (2 * e), y: 1, z: (hD - hU) / (2 * e) };
  };
  const group = new THREE.Group();
  scene.add(group);

  const treeGeo = buildTreeGeometry();
  const rockGeo = buildRockGeometry();
  const propMat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.92,
    metalness: 0,
    flatShading: true,
  });

  const snowMat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.82,
    metalness: 0,
    flatShading: true,
  });

  const chunks = new Map<string, Chunk>();
  const queue: string[] = [];

  const key = (i: number, j: number) => `${i},${j}`;

  const white = new THREE.Color(0xdfe9f2);
  const ice = new THREE.Color(0x9db4cc);
  const rockCol = new THREE.Color(0x5d6672);

  function buildChunk(ci: number, cj: number): Chunk {
    const x0 = ci * CHUNK;
    const z0 = cj * CHUNK;
    const step = CHUNK / SEG;

    const count = (SEG + 1) * (SEG + 1);
    const positions = new Float32Array(count * 3);
    const colors = new Float32Array(count * 3);
    const indices: number[] = [];

    for (let iz = 0; iz <= SEG; iz++) {
      for (let ix = 0; ix <= SEG; ix++) {
        const vi = iz * (SEG + 1) + ix;
        const x = x0 + ix * step;
        const z = z0 + iz * step;
        const y = heightAt(x, z);
        positions[vi * 3] = x;
        positions[vi * 3 + 1] = y;
        positions[vi * 3 + 2] = z;

        const n = normalAt(x, z);
        const steep = clamp01((0.9 - n.y) / 0.34);
        _tmpC.copy(white);
        _tmpC.lerp(ice, steep * 0.6);
        if (steep > 0.62) _tmpC.lerp(rockCol, clamp01((steep - 0.62) * 2.2));
        // 微小的明暗起伏 + 雪沟里的机压雪道条纹
        const micro = (fbm(x * 0.33, z * 0.27, 2) - 0.5) * 0.07;
        const groom = Math.sin(x * 2.6 + z * 0.5) * 0.02 * (1 - smooth01((gullyDist(x, z) - 10) / 30));
        const shade = 1 + micro + groom;
        colors[vi * 3] = _tmpC.r * shade;
        colors[vi * 3 + 1] = _tmpC.g * shade;
        colors[vi * 3 + 2] = _tmpC.b * shade;
      }
    }
    for (let iz = 0; iz < SEG; iz++) {
      for (let ix = 0; ix < SEG; ix++) {
        const a = iz * (SEG + 1) + ix;
        const b = a + 1;
        const c = a + SEG + 1;
        const d = c + 1;
        indices.push(a, c, b, b, c, d);
      }
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    geo.setIndex(indices);
    geo.computeVertexNormals();

    const mesh = new THREE.Mesh(geo, snowMat);
    mesh.receiveShadow = true;
    const cgroup = new THREE.Group();
    if (ground) cgroup.add(mesh);

    /* --- 树木与岩石布点（确定性） --- */
    const trees: THREE.Matrix4[] = [];
    const rocks: THREE.Matrix4[] = [];
    const colliders: Collider[] = [];
    const cell = 8;
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const eul = new THREE.Euler();
    const sc = new THREE.Vector3();
    const pv = new THREE.Vector3();
    const g0 = ci * (CHUNK / cell);
    const g1 = cj * (CHUNK / cell);
    for (let gz = 0; gz < CHUNK / cell; gz++) {
      for (let gx = 0; gx < CHUNK / cell; gx++) {
        const wx0 = x0 + gx * cell;
        const wz0 = z0 + gz * cell;
        // 起点平台附近留空
        if (Math.abs(wz0) < 50 && Math.abs(wx0 - meanderX(0)) < 18) continue;
        const rTree = hash3(g0 + gx, g1 + gz, 11);
        const rRock = hash3(g0 + gx, g1 + gz, 23);
        const px = wx0 + hash3(g0 + gx, g1 + gz, 31) * cell;
        const pz = wz0 + hash3(g0 + gx, g1 + gz, 37) * cell;
        const ny = normalAt(px, pz).y;
        const off = Math.abs(px - meanderAt(pz));
        const inGully = off < 16;

        // 树：雪沟两侧密、沟内几乎无，陡壁见机
        const treeP = inGully ? 0.015 : smooth01((off - 16) / 46) * 0.34 * clamp01((ny - 0.55) * 2.2);
        if (rTree < treeP) {
          const s = 0.75 + hash3(g0 + gx, g1 + gz, 41) * 0.7;
          eul.set(0, hash3(g0 + gx, g1 + gz, 43) * Math.PI * 2, 0);
          q.setFromEuler(eul);
          m.compose(pv.set(px, heightAt(px, pz) - 0.15, pz), q, sc.set(s, s * (0.9 + rTree * 0.5), s));
          trees.push(m.clone());
          colliders.push({ x: px, z: pz, r: 0.55 * s + 0.35, low: false });
        }
        // 岩石：稀疏，沟里也可以有
        if (rRock < 0.03 && ny > 0.72) {
          const s = 0.6 + hash3(g0 + gx, g1 + gz, 47) * 1.6;
          eul.set(hash3(g0 + gx, g1 + gz, 53) * 0.6, hash3(g0 + gx, g1 + gz, 59) * Math.PI * 2, 0);
          q.setFromEuler(eul);
          m.compose(pv.set(px, heightAt(px, pz) - s * 0.45, pz), q, sc.set(s, s * 0.75, s));
          rocks.push(m.clone());
          if (s > 0.9) colliders.push({ x: px, z: pz, r: s * 0.8, low: true });
        }
      }
    }

    if (trees.length) {
      const inst = new THREE.InstancedMesh(treeGeo, propMat, trees.length);
      trees.forEach((t, i) => inst.setMatrixAt(i, t));
      inst.castShadow = true;
      inst.instanceMatrix.needsUpdate = true;
      cgroup.add(inst);
    }
    if (rocks.length) {
      const inst = new THREE.InstancedMesh(rockGeo, propMat, rocks.length);
      rocks.forEach((t, i) => inst.setMatrixAt(i, t));
      inst.castShadow = true;
      inst.instanceMatrix.needsUpdate = true;
      cgroup.add(inst);
    }

    group.add(cgroup);
    const chunk: Chunk = { group: cgroup, colliders };
    chunks.set(key(ci, cj), chunk);
    return chunk;
  }

  function disposeChunk(chunk: Chunk) {
    chunk.group.traverse((o) => {
      if (o instanceof THREE.Mesh || o instanceof THREE.InstancedMesh) {
        o.geometry.dispose();
      }
    });
    group.remove(chunk.group);
  }

  let lastCi = 1e9;
  let lastCj = 1e9;

  function update(px: number, pz: number) {
    const ci = Math.floor(px / CHUNK);
    const cj = Math.floor(pz / CHUNK);
    if (ci === lastCi && cj === lastCj && chunks.size > 0) return;
    lastCi = ci;
    lastCj = cj;

    // 需要的块
    const need = new Set<string>();
    queue.length = 0;
    for (let dj = -RADIUS; dj <= RADIUS; dj++) {
      for (let di = -RADIUS; di <= RADIUS; di++) {
        const k = key(ci + di, cj + dj);
        need.add(k);
        if (!chunks.has(k)) queue.push(k);
      }
    }
    // 删掉远的
    for (const [k, chunk] of chunks) {
      if (!need.has(k)) {
        disposeChunk(chunk);
        chunks.delete(k);
      }
    }
    // 按距离排序，先建近的
    queue.sort((a, b) => {
      const [ai, aj] = a.split(",").map(Number);
      const [bi, bj] = b.split(",").map(Number);
      return (ai - ci) ** 2 + (aj - cj) ** 2 - ((bi - ci) ** 2 + (bj - cj) ** 2);
    });
  }

  /** 每帧限额建块，避免卡顿 */
  function pump(budgetMs: number) {
    const t0 = performance.now();
    while (queue.length && performance.now() - t0 < budgetMs) {
      const k = queue.shift()!;
      if (chunks.has(k)) continue;
      const [i, j] = k.split(",").map(Number);
      buildChunk(i, j);
    }
  }

  function collidersNear(x: number, z: number): Collider[] {
    const ci = Math.floor(x / CHUNK);
    const cj = Math.floor(z / CHUNK);
    const out: Collider[] = [];
    for (let dj = -1; dj <= 1; dj++) {
      for (let di = -1; di <= 1; di++) {
        const c = chunks.get(key(ci + di, cj + dj));
        if (c) out.push(...c.colliders);
      }
    }
    return out;
  }

  function setShadowed(on: boolean) {
    snowMat.needsUpdate = false;
    group.traverse((o) => {
      if (o instanceof THREE.Mesh) o.receiveShadow = on;
      if (o instanceof THREE.InstancedMesh) o.castShadow = on;
    });
  }

  return { group, update, pump, collidersNear, setShadowed };
}
