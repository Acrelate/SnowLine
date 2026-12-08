import { RAYMARCH_WGSL } from "./shader";

/**
 * 原创的 WebGPU 全屏光线步进渲染器：每帧把相机基与时段调色写入
 * uniform，绘制一张覆盖整个视口的光线步进画面。three.js 画布叠加
 * 在其上（透明背景），负责滑雪者 / 树木 / 粒子。
 * WebGPU 类型在 tsc DOM lib 中尚不存在，这里用显式 any 边界封装。
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface GpuFrameParams {
  camPos: { x: number; y: number; z: number };
  camRight: { x: number; y: number; z: number };
  camUp: { x: number; y: number; z: number };
  camFwd: { x: number; y: number; z: number };
  tanHalfFov: number;
  aspect: number;
  time: number;
  exposure: number;
  sunDir: { x: number; y: number; z: number };
  sunI: number;
  sunColor: { r: number; g: number; b: number };
  skyTop: { r: number; g: number; b: number };
  skyMid: { r: number; g: number; b: number };
  skyBot: { r: number; g: number; b: number };
  haze: { r: number; g: number; b: number };
  stars: number;
  night: number;
  cloudAmt: number;
  fogDensity: number;
  /** 跑道缓冲窗口起点（米） */
  runS0: number;
}

const FLOATS = 15 * 4; // 15 个 vec4
const RUN_FLOATS = 2048 * 8; // 2048 采样点 × 2 vec4

export interface GpuRenderer {
  frame(p: GpuFrameParams, width: number, height: number): void;
  updateRuns(data: Float32Array): void;
  destroy(): void;
}

export async function createGpuRenderer(parent: HTMLElement): Promise<GpuRenderer | null> {
  const nav = navigator as any;
  if (!nav.gpu) return null;
  const adapter: any = await nav.gpu.requestAdapter();
  if (!adapter) return null;
  const device: any = await adapter.requestDevice();
  if (!device) return null;

  const canvas = document.createElement("canvas");
  canvas.id = "gpu-canvas";
  canvas.style.cssText = "position:fixed;inset:0;width:100vw;height:100vh;z-index:0;";
  parent.appendChild(canvas);

  const ctx: any = canvas.getContext("webgpu");
  if (!ctx) return null;
  const format: string = nav.gpu.getPreferredCanvasFormat();
  ctx.configure({ device, format, alphaMode: "opaque" });

  const module: any = device.createShaderModule({ code: RAYMARCH_WGSL });
  const pipeline: any = device.createRenderPipeline({
    layout: "auto",
    vertex: { module, entryPoint: "vs" },
    fragment: { module, entryPoint: "fs", targets: [{ format }] },
    primitive: { topology: "triangle-list" },
  });

  const GPUBufferUsage: any = (globalThis as any).GPUBufferUsage;
  const ubo: any = device.createBuffer({ size: FLOATS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const runsBuf: any = device.createBuffer({ size: RUN_FLOATS * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  const bind: any = device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: ubo } },
      { binding: 1, resource: { buffer: runsBuf } },
    ],
  });

  const data = new Float32Array(FLOATS);

  return {
    updateRuns(d: Float32Array) {
      device.queue.writeBuffer(runsBuf, 0, d);
    },
    frame(p: GpuFrameParams, width: number, height: number) {
      canvas.width = width;
      canvas.height = height;
      const f = data;
      const put = (o: number, v: { x?: number; y?: number; z?: number; r?: number; g?: number; b?: number; w?: number }) => {
        f[o] = v.x ?? v.r ?? 0;
        f[o + 1] = v.y ?? v.g ?? 0;
        f[o + 2] = v.z ?? v.b ?? 0;
        f[o + 3] = v.w ?? 0;
      };
      put(0, p.camPos);
      put(4, p.camRight);
      put(8, p.camUp);
      put(12, p.camFwd);
      f[16] = p.tanHalfFov;
      f[17] = p.aspect;
      f[18] = p.time;
      f[19] = p.exposure;
      put(20, { x: p.sunDir.x, y: p.sunDir.y, z: p.sunDir.z, w: p.sunI });
      put(24, p.sunColor);
      put(28, p.skyTop);
      put(32, p.skyMid);
      put(36, p.skyBot);
      put(40, p.haze);
      f[44] = p.stars;
      f[45] = p.night;
      f[46] = p.cloudAmt;
      f[47] = p.fogDensity;
      f[48] = width;
      f[49] = height;
      f[50] = p.runS0; // params2.z：跑道缓冲窗口起点

      device.queue.writeBuffer(ubo, 0, data);

      const encoder: any = device.createCommandEncoder();
      const pass: any = encoder.beginRenderPass({
        colorAttachments: [{
          view: ctx.getCurrentTexture().createView(),
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
          loadOp: "clear",
          storeOp: "store",
        }],
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bind);
      pass.draw(3);
      pass.end();
      device.queue.submit([encoder.finish()]);
    },
    destroy() {
      canvas.remove();
    },
  };
}
