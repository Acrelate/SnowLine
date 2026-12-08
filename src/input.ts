/** 键盘 + 触屏输入：连续量（转弯 / 减速 / 压刃 / 加速 / 蓄力）与动作回调 */

export type GameAction = "pause" | "view" | "viewBack" | "mute" | "fs" | "help" | "reset" | "confirm";

export interface Controls {
  /** -1 左 .. 1 右 */
  readonly turn: number;
  /** 0..1 搓雪减速（板头压雪） */
  readonly brake: number;
  /** 0..1 压刃 */
  readonly carve: number;
  /** 0..1 蹲低加速 */
  readonly tuck: number;
  /** 跳蓄力按住 */
  readonly jumpHeld: boolean;
  /** 环顾角（弧度），主循环里做回弹 */
  lookYaw: number;
  lookPitch: number;
  readonly touch: boolean;
  /** 每帧回报 dt，用于键位环顾积分 */
  tick(dt: number): void;
  dispose(): void;
}

export function createControls(onAction: (a: GameAction) => void): Controls {
  const keys = new Set<string>();
  const touch = matchMedia("(pointer: coarse)").matches || "ontouchstart" in window;

  // 键盘连续量
  const kb = { turn: 0, brake: 0, carve: 0, tuck: 0, jump: false };
  // 触屏连续量
  const ts = { turn: 0, brake: 0, carve: 0, tuck: false, jump: false };

  let lookYaw = 0;
  let lookPitch = 0;
  let frameDt = 1 / 60;

  function held(...codes: string[]): boolean {
    return codes.some((c) => keys.has(c));
  }

  function isUIKey(code: string): boolean {
    return [
      "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Space",
      "KeyA", "KeyD", "KeyW", "KeyS", "KeyH", "KeyV",
    ].includes(code);
  }

  function onKeyDown(e: KeyboardEvent) {
    keys.add(e.code);
    switch (e.code) {
      case "Escape": onAction("pause"); break;
      case "KeyH": onAction("help"); break;
      case "KeyV": onAction(e.shiftKey ? "viewBack" : "view"); break;
      case "KeyM": onAction("mute"); break;
      case "KeyF": onAction("fs"); break;
      case "KeyR": onAction("reset"); break;
      case "Enter": onAction("confirm"); break;
    }
    if (isUIKey(e.code)) e.preventDefault();
  }

  function onKeyUp(e: KeyboardEvent) {
    keys.delete(e.code);
  }

  const ctrl: Controls = {
    get turn() { return clamp(kb.turn + ts.turn); },
    get brake() { return Math.max(kb.brake, ts.brake); },
    get carve() { return Math.max(kb.carve, ts.carve); },
    get tuck() { return Math.max(kb.tuck, ts.tuck ? 1 : 0); },
    get jumpHeld() { return kb.jump || ts.jump; },
    lookYaw,
    lookPitch,
    touch,
    tick(dt: number) {
      frameDt = dt;
      kb.turn = ((held("ArrowRight", "KeyD") ? 1 : 0) - (held("ArrowLeft", "KeyA") ? 1 : 0));
      kb.brake = held("ArrowUp", "KeyW") ? 1 : 0;
      kb.carve = held("ArrowDown", "KeyS") ? 1 : 0;
      kb.tuck = held("ShiftLeft", "ShiftRight") ? 1 : 0;
      kb.jump = keys.has("Space");
      const ly = (held("KeyL") ? 1 : 0) - (held("KeyJ") ? 1 : 0);
      const lp = (held("KeyI") ? 1 : 0) - (held("KeyK") ? 1 : 0);
      if (ly) lookYaw += ly * 1.8 * dt;
      if (lp) lookPitch += lp * 1.4 * dt;
    },
    dispose() {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
      window.removeEventListener("contextmenu", preventCtx);
    },
  };

  // 让 lookYaw / lookPitch 保持在外部变量上（getter/setter 直读写 ctrl 字段即可，这里同步一份）
  // 通过 defineProperty 把 lookYaw/lookPitch 转发到局部变量
  Object.defineProperty(ctrl, "lookYaw", {
    get: () => lookYaw,
    set: (v: number) => (lookYaw = v),
  });
  Object.defineProperty(ctrl, "lookPitch", {
    get: () => lookPitch,
    set: (v: number) => (lookPitch = v),
  });

  /* ---- 指针：右键拖 / 双指拖 环顾；触屏左半屏虚拟摇杆 ---- */
  const pointers = new Map<number, { x: number; y: number; button: number; look: boolean }>();
  const stick = { id: -1, x0: 0, y0: 0 };

  const stickBase = document.getElementById("stick-base")!;
  const stickKnob = document.getElementById("stick-knob")!;
  const btnJump = document.getElementById("btn-jump")!;
  const btnTuck = document.getElementById("btn-tuck")!;

  btnJump.addEventListener("pointerdown", (e) => { e.preventDefault(); ts.jump = true; });
  const jumpUp = () => (ts.jump = false);
  btnJump.addEventListener("pointerup", jumpUp);
  btnJump.addEventListener("pointercancel", jumpUp);
  btnTuck.addEventListener("pointerdown", (e) => { e.preventDefault(); ts.tuck = true; });
  const tuckUp = () => (ts.tuck = false);
  btnTuck.addEventListener("pointerup", tuckUp);
  btnTuck.addEventListener("pointercancel", tuckUp);

  function showStick(x: number, y: number, dx: number, dy: number) {
    stickBase.classList.add("on");
    stickBase.style.left = `${x}px`;
    stickBase.style.top = `${y}px`;
    stickKnob.style.transform = `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px))`;
  }
  function hideStick() {
    stickBase.classList.remove("on");
    stickKnob.style.transform = "translate(-50%, -50%)";
  }

  function onPointerDown(e: PointerEvent) {
    const el = e.target as HTMLElement | null;
    if (el && el.closest(".overlay, .tbtn")) return; // UI 上的按下不进游戏输入
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, button: e.button, look: e.button === 2 });
    if (touch && e.pointerType === "touch" && e.clientX < innerWidth * 0.55 && stick.id === -1) {
      stick.id = e.pointerId;
      stick.x0 = e.clientX;
      stick.y0 = e.clientY;
      showStick(e.clientX, e.clientY, 0, 0);
    }
  }

  function onPointerMove(e: PointerEvent) {
    const prev = pointers.get(e.pointerId);
    if (!prev) return;
    const dx = e.clientX - prev.x;
    const dy = e.clientY - prev.y;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, button: prev.button, look: prev.look });

    if (e.pointerId === stick.id) {
      const max = 72;
      const sx = Math.max(-1, Math.min(1, (e.clientX - stick.x0) / max));
      const sy = Math.max(-1, Math.min(1, (e.clientY - stick.y0) / max));
      ts.turn = Math.abs(sx) > 0.16 ? sx : 0;
      ts.carve = sy > 0.3 ? Math.min(1, sy) : 0;
      ts.brake = sy < -0.3 ? Math.min(1, -sy) : 0;
      showStick(stick.x0, stick.y0, sx * max * 0.6, sy * max * 0.6);
      return;
    }
    if (prev.look || pointers.size >= 2) {
      lookYaw -= dx * 0.004;
      lookPitch -= dy * 0.003;
      lookYaw = Math.max(-2.6, Math.min(2.6, lookYaw));
      lookPitch = Math.max(-1.1, Math.min(1.1, lookPitch));
    }
  }

  function onPointerUp(e: PointerEvent) {
    pointers.delete(e.pointerId);
    if (e.pointerId === stick.id) {
      stick.id = -1;
      ts.turn = ts.brake = ts.carve = 0;
      hideStick();
    }
  }

  const preventCtx = (e: Event) => e.preventDefault();

  window.addEventListener("keydown", onKeyDown);
  window.addEventListener("keyup", onKeyUp);
  window.addEventListener("pointerdown", onPointerDown);
  window.addEventListener("pointermove", onPointerMove);
  window.addEventListener("pointerup", onPointerUp);
  window.addEventListener("pointercancel", onPointerUp);
  window.addEventListener("contextmenu", preventCtx);

  return ctrl;
}

function clamp(v: number): number {
  return Math.max(-1, Math.min(1, v));
}
