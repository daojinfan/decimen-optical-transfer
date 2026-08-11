import { RasterWebGlSampler } from "../receive/raster-webgl";
import { composeRasterFrame, type LogicalRaster, type RasterRgbaFixture } from "../shared/raster-grid";
import { RASTER_PROFILES } from "../shared/raster-profile";
import {
  createPointHomography,
  RasterSampler,
  type RasterQuadrilateral,
} from "../shared/raster-sampler";

const canvas = document.querySelector<HTMLCanvasElement>("#fixture")!;
const status = document.querySelector<HTMLOutputElement>("#result")!;
const context = canvas.getContext("2d", { alpha: false })!;
const quadrilateral: RasterQuadrilateral = {
  topLeft: { x: 24, y: 20 },
  topRight: { x: 640, y: 32 },
  bottomLeft: { x: 30, y: 640 },
  bottomRight: { x: 650, y: 650 },
};
const packets = [0, 1, 2, 3].map((lane) =>
  Uint8Array.from({ length: 640 + lane * 71 }, (_, index) => (lane * 83 + index * 149) & 0xff),
);
const logical = composeRasterFrame(packets, RASTER_PROFILES.H1, 0x6d);
const fixture = renderProjected(logical, canvas.width, canvas.height, quadrilateral);
const fixturePixels = new Uint8ClampedArray(fixture.data.length);
fixturePixels.set(fixture.data);
context.putImageData(new ImageData(fixturePixels, fixture.width, fixture.height), 0, 0);

void run();

async function run(): Promise<void> {
  try {
    const cpu = new RasterSampler();
    cpu.lock(quadrilateral);
    const expected = cpu.sample(fixture);
    if (expected === null) throw new Error(`CPU fixture rejected: ${JSON.stringify(cpu.diagnostics)}`);

    const summaries: string[] = [];
    for (const path of ["r8", "rgba8"] as const) {
      const glCanvas = document.createElement("canvas");
      const gpu = new RasterWebGlSampler({ canvas: glCanvas, readbackPath: path });
      try {
        const actual = gpu.sample(canvas, quadrilateral, 304);
        const mismatches = countMismatches(actual.gray, expected.modules);
        if (mismatches !== 0) throw new Error(`${path} produced ${mismatches} logical-bit mismatches.`);
        summaries.push(
          `${path}: 0 mismatches; upload ${actual.diagnostics.uploadMs.toFixed(3)} ms; ` +
          `warp ${actual.diagnostics.warpMs.toFixed(3)} ms; readback ${actual.diagnostics.readbackMs.toFixed(3)} ms`,
        );
        if (path === "r8") await verifyContextRecovery(gpu, glCanvas);
      } finally {
        gpu.dispose();
      }
    }
    status.className = "pass";
    status.textContent = [
      "PASS: R8 and RGBA8 match all 92,416 logical bits.",
      "PASS: context loss rejected sampling and context restore rebuilt resources.",
      ...summaries,
    ].join("\n");
  } catch (error) {
    status.className = "fail";
    status.textContent = error instanceof Error ? error.stack ?? error.message : String(error);
  }
}

function countMismatches(gray: Uint8Array, expected: Uint8Array): number {
  let mismatches = 0;
  for (let index = 0; index < expected.length; index++) {
    if ((gray[index]! < 128 ? 1 : 0) !== expected[index]) mismatches++;
  }
  return mismatches;
}

async function verifyContextRecovery(gpu: RasterWebGlSampler, glCanvas: HTMLCanvasElement): Promise<void> {
  const gl = glCanvas.getContext("webgl2")!;
  const extension = gl.getExtension("WEBGL_lose_context");
  if (extension === null) throw new Error("WEBGL_lose_context is unavailable.");
  const lost = new Promise<void>((resolve) => glCanvas.addEventListener("webglcontextlost", () => resolve(), { once: true }));
  extension.loseContext();
  await lost;
  if (!gpu.lost) throw new Error("Sampler did not observe WebGL context loss.");
  try {
    gpu.sample(canvas, quadrilateral, 304);
    throw new Error("Sampler accepted work while its WebGL context was lost.");
  } catch (error) {
    if (!(error instanceof Error) || !/context is lost/.test(error.message)) throw error;
  }
  const restored = new Promise<void>((resolve) => glCanvas.addEventListener("webglcontextrestored", () => resolve(), { once: true }));
  await delay(100);
  extension.restoreContext();
  await Promise.race([
    restored,
    delay(5000).then(() => { throw new Error("Timed out waiting for WebGL context restoration."); }),
  ]);
  const recovered = gpu.sample(canvas, quadrilateral, 304);
  if (recovered.gray.length !== 304 * 304) throw new Error("Restored sampler returned the wrong output size.");
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function renderProjected(
  raster: LogicalRaster,
  width: number,
  height: number,
  quad: RasterQuadrilateral,
): RasterRgbaFixture {
  const inverse = createPointHomography(
    [quad.topLeft, quad.topRight, quad.bottomLeft, quad.bottomRight],
    [{ x: 4, y: 4 }, { x: 300, y: 4 }, { x: 4, y: 300 }, { x: 300, y: 300 }],
  );
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const logicalPoint = inverse.map(x + 0.5, y + 0.5);
    const inside = logicalPoint.x >= 0 && logicalPoint.x < raster.size &&
      logicalPoint.y >= 0 && logicalPoint.y < raster.size;
    const dark = inside && raster.modules[
      Math.floor(logicalPoint.y) * raster.size + Math.floor(logicalPoint.x)
    ] === 1;
    const channel = dark ? 0 : 255;
    const offset = (y * width + x) * 4;
    data[offset] = data[offset + 1] = data[offset + 2] = channel;
    data[offset + 3] = 255;
  }
  return { width, height, data };
}
