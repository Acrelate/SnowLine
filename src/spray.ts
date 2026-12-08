import * as THREE from "three";

/** 程序化生成的圆形柔边粒子贴图（canvas 绘制，仍属“无图片资源”） */
export function makeDotTexture(size = 64): THREE.Texture {
  const c = document.createElement("canvas");
  c.width = c.height = size;
  const g = c.getContext("2d")!;
  const grad = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  grad.addColorStop(0, "rgba(255,255,255,1)");
  grad.addColorStop(0.45, "rgba(255,255,255,0.7)");
  grad.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = grad;
  g.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** 雪雾 / 喷雪粒子池：压刃、搓雪、落地时扬起的粉雪 */
export interface Spray {
  spawn(pos: THREE.Vector3, vel: THREE.Vector3, count: number, tint?: number): void;
  update(dt: number): void;
}

const MAX = 700;

export function createSpray(scene: THREE.Scene): Spray {
  const positions = new Float32Array(MAX * 3);
  const colors = new Float32Array(MAX * 4); // RGBA
  const vel = new Float32Array(MAX * 3);
  const life = new Float32Array(MAX);
  const maxLife = new Float32Array(MAX);

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(positions, 3).setUsage(THREE.DynamicDrawUsage));
  geo.setAttribute("color", new THREE.BufferAttribute(colors, 4).setUsage(THREE.DynamicDrawUsage));
  geo.setDrawRange(0, MAX);

  const mat = new THREE.PointsMaterial({
    size: 0.85,
    map: makeDotTexture(),
    vertexColors: true,
    transparent: true,
    depthWrite: false,
    sizeAttenuation: true,
  });
  const points = new THREE.Points(geo, mat);
  points.frustumCulled = false;
  scene.add(points);

  // 初始全部藏到远处
  for (let i = 0; i < MAX; i++) {
    positions[i * 3 + 1] = -1e5;
    life[i] = 0;
    maxLife[i] = 1;
    colors[i * 4 + 3] = 0;
  }

  let cursor = 0;

  function spawn(pos: THREE.Vector3, v: THREE.Vector3, count: number, tint = 0xffffff) {
    const c = new THREE.Color(tint);
    for (let n = 0; n < count; n++) {
      const i = cursor;
      cursor = (cursor + 1) % MAX;
      const i3 = i * 3;
      positions[i3] = pos.x + (Math.random() - 0.5) * 0.4;
      positions[i3 + 1] = pos.y + Math.random() * 0.25;
      positions[i3 + 2] = pos.z + (Math.random() - 0.5) * 0.4;
      vel[i3] = v.x * (0.6 + Math.random() * 0.8) + (Math.random() - 0.5) * 2.4;
      vel[i3 + 1] = v.y * (0.6 + Math.random() * 0.9) + Math.random() * 2.2;
      vel[i3 + 2] = v.z * (0.6 + Math.random() * 0.8) + (Math.random() - 0.5) * 2.4;
      const l = 0.45 + Math.random() * 0.5;
      life[i] = l;
      maxLife[i] = l;
      colors[i * 4] = c.r;
      colors[i * 4 + 1] = c.g;
      colors[i * 4 + 2] = c.b;
    }
  }

  function update(dt: number) {
    for (let i = 0; i < MAX; i++) {
      if (life[i] <= 0) continue;
      const i3 = i * 3;
      life[i] -= dt;
      if (life[i] <= 0) {
        colors[i * 4 + 3] = 0;
        positions[i3 + 1] = -1e5;
        continue;
      }
      vel[i3 + 1] -= 13 * dt; // 重力
      const drag = Math.exp(-2.4 * dt);
      vel[i3] *= drag;
      vel[i3 + 1] *= drag;
      vel[i3 + 2] *= drag;
      positions[i3] += vel[i3] * dt;
      positions[i3 + 1] += vel[i3 + 1] * dt;
      positions[i3 + 2] += vel[i3 + 2] * dt;
      colors[i * 4 + 3] = (life[i] / maxLife[i]) * 0.85;
    }
    geo.attributes.position.needsUpdate = true;
    geo.attributes.color.needsUpdate = true;
  }

  return { spawn, update };
}
