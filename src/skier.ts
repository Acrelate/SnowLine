import * as THREE from "three";

/**
 * 程序化拼装的滑雪者：无外部模型。
 * 姿态全部由参数驱动：蹲低、侧倾、立刃、腾空、摔跤翻滚。
 */

export interface SkierPose {
  /** 蹲低 0..1 */
  crouch: number;
  /** 侧倾 -1..1（正 = 向右压） */
  lean: number;
  /** 立刃 -1..1（正 = 右刃） */
  edge: number;
  /** 蓄力 0..1 */
  charge: number;
  /** 是否腾空 */
  air: boolean;
  /** 落地压缩 0..1 */
  land: number;
  /** 撑杖 0..1 */
  pole: number;
  /** 摔跤 0..1（翻滚进度） */
  crash: number;
  /** 速度 0..1，用于摆臂幅度 */
  speed01: number;
}

const SUIT = 0xd94f3d;
const SUIT_DARK = 0x2a303c;
const SKIN = 0xf0c8a0;
const HELMET = 0xf2f6fa;
const GOGGLE = 0x35d0e8;
const SKI = 0xffb347;

function mat(color: number, roughness = 0.7): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({ color, roughness, metalness: 0.05 });
}

function buildSki(): THREE.Group {
  const g = new THREE.Group();
  const body = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.05, 1.85), mat(SKI, 0.5));
  body.position.z = -0.1;
  g.add(body);
  const tip = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.05, 0.34), mat(SKI, 0.5));
  tip.position.set(0, 0.06, -1.12);
  tip.rotation.x = 0.5;
  g.add(tip);
  const tail = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.05, 0.22), mat(SUIT_DARK, 0.6));
  tail.position.set(0, 0.015, 0.86);
  g.add(tail);
  return g;
}

function limb(len: number, r1: number, r2: number, color: number): THREE.Mesh {
  const geo = new THREE.CapsuleGeometry(r2, len - r2 * 2, 3, 6);
  const m = new THREE.Mesh(geo, mat(color, 0.8));
  // 让胶囊沿 -Y 延伸，枢轴在顶端
  m.geometry.translate(0, -len / 2, 0);
  void r1;
  return m;
}

export interface Skier {
  group: THREE.Group;
  /** 头部世界坐标（第一视角用） */
  headWorld: THREE.Vector3;
  setHeadVisible(v: boolean): void;
  update(p: SkierPose, dt: number, t: number): void;
}

export function createSkier(scene: THREE.Scene): Skier {
  const group = new THREE.Group();
  scene.add(group);

  // 内层 body 负责侧倾 / 翻滚，group 负责朝向与贴地
  const body = new THREE.Group();
  group.add(body);

  /* 躯干与头 */
  const torso = new THREE.Mesh(new THREE.CapsuleGeometry(0.19, 0.34, 4, 8), mat(SUIT, 0.75));
  torso.position.y = 0.78;
  body.add(torso);

  const hip = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.2, 0.24), mat(SUIT_DARK, 0.8));
  hip.position.y = 0.62;
  body.add(hip);

  const headG = new THREE.Group();
  headG.position.y = 1.18;
  const helmet = new THREE.Mesh(new THREE.SphereGeometry(0.155, 12, 10), mat(HELMET, 0.4));
  headG.add(helmet);
  const goggle = new THREE.Mesh(new THREE.BoxGeometry(0.21, 0.08, 0.06), new THREE.MeshStandardMaterial({
    color: 0x101418,
    emissive: GOGGLE,
    emissiveIntensity: 0.7,
    roughness: 0.25,
  }));
  goggle.position.set(0, 0.03, -0.13);
  headG.add(goggle);
  body.add(headG);

  /* 腿：髋 → 膝 两段，脚上固定雪板 */
  function makeLeg(side: number) {
    const hipPivot = new THREE.Group();
    hipPivot.position.set(side * 0.12, 0.6, 0);
    const thigh = limb(0.42, 0.1, 0.085, SUIT_DARK);
    hipPivot.add(thigh);
    const knee = new THREE.Group();
    knee.position.y = -0.42;
    hipPivot.add(knee);
    const shin = limb(0.42, 0.09, 0.07, SUIT_DARK);
    knee.add(shin);
    const boot = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.16, 0.3), mat(0x30363f, 0.6));
    boot.position.set(0, -0.4, -0.02);
    knee.add(boot);
    const ski = buildSki();
    ski.position.set(0, -0.47, -0.15);
    knee.add(ski);
    body.add(hipPivot);
    return { hipPivot, knee, ski };
  }
  const legL = makeLeg(-1);
  const legR = makeLeg(1);

  /* 手臂：肩 → 肘 两段 + 雪杖 */
  function makeArm(side: number) {
    const shoulder = new THREE.Group();
    shoulder.position.set(side * 0.22, 1.02, 0);
    const upper = limb(0.3, 0.07, 0.06, SUIT);
    shoulder.add(upper);
    const elbow = new THREE.Group();
    elbow.position.y = -0.3;
    shoulder.add(elbow);
    const fore = limb(0.3, 0.06, 0.05, SUIT);
    elbow.add(fore);
    const hand = new THREE.Mesh(new THREE.SphereGeometry(0.055, 8, 6), mat(SKIN, 0.8));
    hand.position.y = -0.32;
    elbow.add(hand);
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.014, 0.01, 1.15, 5), mat(0x888e96, 0.5));
    pole.geometry.translate(0, -0.55, 0);
    pole.position.y = -0.3;
    pole.rotation.x = 0.28;
    elbow.add(pole);
    body.add(shoulder);
    return { shoulder, elbow, pole };
  }
  const armL = makeArm(-1);
  const armR = makeArm(1);

  group.traverse((o) => {
    if (o instanceof THREE.Mesh) {
      o.castShadow = true;
      o.receiveShadow = false;
    }
  });

  const headWorld = new THREE.Vector3();
  const _e = new THREE.Euler();

  let landK = 0; // 落地压缩的弹簧
  let crashSpin = 0;

  function update(p: SkierPose, dt: number, t: number) {
    landK += ((p.air ? 0 : p.land) - landK) * Math.min(1, dt * 10);
    if (p.crash > 0 && p.crash < 1) crashSpin += dt * 9;

    const crouch = p.crouch + p.charge * 0.35 + landK * 0.3;
    const bend = 0.25 + crouch * 0.75; // 膝盖弯曲角
    const bob = Math.sin(t * 7) * 0.012 * p.speed01; // 高速细微颤动

    body.position.y = -crouch * 0.3 + bob;
    body.rotation.z = p.lean * 0.5;
    body.rotation.x = 0.12 + crouch * 0.3 - (p.air ? 0.18 : 0);

    // 腿：蹲得越低膝盖越弯，转弯时内侧腿多弯
    const legSpread = p.lean * 0.35;
    legL.hipPivot.rotation.x = -bend * 0.55;
    legR.hipPivot.rotation.x = -bend * 0.55;
    legL.knee.rotation.x = bend;
    legR.knee.rotation.x = bend;
    legL.hipPivot.rotation.z = legSpread * 0.4;
    legR.hipPivot.rotation.z = legSpread * 0.4;

    // 雪板立刃：跟转弯方向一致的滚转
    const edge = p.edge * 0.6 + p.lean * 0.15;
    legL.ski.rotation.z = edge;
    legR.ski.rotation.z = edge;
    // 飘移时板子相对身体拧一个角度
    legL.ski.rotation.y = p.edge * 0.25;
    legR.ski.rotation.y = p.edge * 0.25;

    // 手臂：低速撑杖，高速时向后收
    const swing = Math.sin(t * 3.2) * 0.25 * (1 - p.speed01);
    const armBase = -0.5 - p.crouch * 0.5 + (p.pole > 0.5 ? -0.35 * Math.sin(t * 6) : 0);
    armL.shoulder.rotation.x = armBase + swing * 0.5;
    armR.shoulder.rotation.x = armBase - swing * 0.5;
    armL.shoulder.rotation.z = 0.5 - p.lean * 0.4;
    armR.shoulder.rotation.z = -0.5 - p.lean * 0.4;
    armL.elbow.rotation.x = -0.7 - p.crouch * 0.3;
    armR.elbow.rotation.x = -0.7 - p.crouch * 0.3;
    armL.pole.visible = armR.pole.visible = p.crash === 0;

    // 摔跤翻滚
    if (p.crash > 0) {
      body.rotation.set(crashSpin * 0.7, crashSpin * 0.3, crashSpin);
      body.position.y = -Math.min(0.55, p.crash * 0.8);
    }

    headG.getWorldPosition(headWorld);
  }

  function setHeadVisible(v: boolean) {
    headG.visible = v;
    torso.visible = v || true;
  }

  return { group, headWorld, setHeadVisible, update };
}
