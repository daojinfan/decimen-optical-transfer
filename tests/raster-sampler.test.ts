import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import QRCode from "qrcode";
import { prepareZXingModule, readBarcodes } from "zxing-wasm/reader";
import {
  composeRasterFrame,
  type LogicalRaster,
  type RasterRgbaFixture,
  rasterToRgba,
} from "../shared/raster-grid.ts";
import { RASTER_GRID_MODULES, RASTER_PROFILES } from "../shared/raster-profile.ts";
import {
  buildRasterHomography,
  bootstrapQrRasterInset,
  bootstrapQrRasterBounds,
  createPointHomography,
  rasterModuleToQrCoordinate,
  rasterModuleToBootstrapQrCoordinate,
  RasterSampler,
  qrModulesForVersion,
  type RasterQuadrilateral,
} from "../shared/raster-sampler.ts";
import { decodeSampledRaster } from "../receive/raster-worker.ts";
import { packRasterBootstrap } from "../shared/raster-bootstrap.ts";
import { rasterizeQr } from "../shared/qr-raster.ts";
import {
  RASTER_BOOTSTRAP_QR_MASK_PATTERN,
  RASTER_BOOTSTRAP_QR_MODULES,
  RASTER_BOOTSTRAP_QR_QUIET_MODULES,
  RASTER_BOOTSTRAP_QR_VERSION,
} from "../shared/raster-bootstrap-display.ts";

const require = createRequire(import.meta.url);
const wasmPath = require.resolve("zxing-wasm/reader/zxing_reader.wasm");
await prepareZXingModule({ overrides: { wasmBinary: readFileSync(wasmPath) }, fireImmediately: true });

const packets = [0, 1, 2, 3].map((lane) =>
  Uint8Array.from({ length: 640 + lane * 71 }, (_, index) => (lane * 83 + index * 149) & 0xff),
);
const logical = composeRasterFrame(packets, RASTER_PROFILES.H1, 0x6d);
const rectangle: RasterQuadrilateral = {
  topLeft: { x: 8, y: 8 },
  topRight: { x: 600, y: 8 },
  bottomLeft: { x: 8, y: 600 },
  bottomRight: { x: 600, y: 600 },
};

test("quiet-zone conversion and rectangular homography have stable golden cases", () => {
  assert.deepEqual(rasterModuleToQrCoordinate(4, 4), { x: 0, y: 0 });
  assert.deepEqual(rasterModuleToQrCoordinate(300, 300), { x: 1, y: 1 });
  assert.deepEqual(rasterModuleToQrCoordinate(0, 304), {
    x: -4 / 296,
    y: 300 / 296,
  });
  assert.deepEqual(bootstrapQrRasterBounds(21), {
    scale: 304 / 29,
    offset: 0,
    min: 304 * 4 / 29,
    max: 304 * 25 / 29,
  });
  assert.equal(bootstrapQrRasterInset(21), 304 * 4 / 29);
  closePoint(rasterModuleToBootstrapQrCoordinate(304 * 4 / 29, 304 * 25 / 29, 21), {
    x: 0,
    y: 1,
  });
  const homography = buildRasterHomography(rectangle);
  closePoint(homography.map(4, 4), rectangle.topLeft);
  closePoint(homography.map(300, 300), rectangle.bottomRight);
  closePoint(homography.map(0, 0), { x: 0, y: 0 });
  closePoint(homography.map(304, 304), { x: 608, y: 608 });
});

for (const fixture of [
  { name: "clean", dark: 0, light: 255, noise: 0, quad: rectangle, width: 608, height: 608 },
  { name: "dim", dark: 22, light: 103, noise: 0, quad: rectangle, width: 608, height: 608 },
  { name: "noise", dark: 24, light: 225, noise: 42, quad: rectangle, width: 608, height: 608 },
  {
    name: "keystone",
    dark: 0,
    light: 255,
    noise: 10,
    quad: {
      topLeft: { x: 24, y: 20 }, topRight: { x: 640, y: 32 },
      bottomLeft: { x: 30, y: 640 }, bottomRight: { x: 650, y: 650 },
    },
    width: 674,
    height: 674,
  },
] as const) {
  test(`${fixture.name} RGBA fixture samples and roundtrips all four lanes`, () => {
    const image = renderProjected(logical, fixture.width, fixture.height, fixture.quad, fixture.dark, fixture.light, fixture.noise);
    const sampler = new RasterSampler();
    sampler.lock(fixture.quad);
    const sampled = sampler.sampleDetailed(image);
    assert.ok(sampled, `sampler diagnostics: ${JSON.stringify(sampler.diagnostics)}`);
    const decoded = decodeSampledRaster(sampled.raster, RASTER_PROFILES.H1);
    assert.equal(decoded.laneSuccess, 4);
    assert.deepEqual(decoded.packets, packets);
  });
}

test("locator tracking smooths a small translation and rejects an out-of-window move", () => {
  const sampler = new RasterSampler({ smoothing: 0.5 });
  sampler.lock(rectangle);
  assert.ok(sampler.sample(renderProjected(logical, 620, 620, rectangle)));
  const moved = translate(rectangle, 3, 2);
  assert.ok(sampler.sample(renderProjected(logical, 620, 620, moved)));
  const tracked = sampler.currentQuadrilateral!;
  assert.ok(tracked.topLeft.x > rectangle.topLeft.x && tracked.topLeft.x < moved.topLeft.x + 0.1);
  assert.ok(tracked.topLeft.y > rectangle.topLeft.y && tracked.topLeft.y < moved.topLeft.y + 0.1);
  const escaped = translate(moved, 40, 35);
  assert.equal(sampler.sample(renderProjected(logical, 680, 680, escaped)), null);
});

test("untracked sampling scores the fixed locators without moving the quadrilateral", () => {
  const sampler = new RasterSampler();
  const image = renderProjected(logical, 608, 608, rectangle);
  sampler.lock(rectangle);
  assert.ok(sampler.sampleDetailed(image));
  const before = sampler.currentQuadrilateral;
  const sampled = sampler.sampleDetailed(image, { trackLocators: false });
  assert.ok(sampled, `sampler diagnostics: ${JSON.stringify(sampler.diagnostics)}`);
  assert.deepEqual(sampler.currentQuadrilateral, before);
  assert.equal(decodeSampledRaster(sampled.raster, RASTER_PROFILES.H1).laneSuccess, 4);
});

test("real ZXing bootstrap position initializes the following 304 raster", async () => {
  const displaySize = RASTER_GRID_MODULES * 2;
  const payload = packRasterBootstrap(RASTER_PROFILES.H1, 0xdec1, 7);
  const qr = QRCode.create(
    [{ data: payload, mode: "byte" } as unknown as QRCode.QRCodeSegment],
    {
      errorCorrectionLevel: "L",
      version: RASTER_BOOTSTRAP_QR_VERSION,
      maskPattern: RASTER_BOOTSTRAP_QR_MASK_PATTERN,
    },
  );
  assert.equal(qr.modules.size, RASTER_BOOTSTRAP_QR_MODULES);
  const source = rasterizeQr(
    qr.modules.size,
    qr.modules.data,
    RASTER_BOOTSTRAP_QR_QUIET_MODULES,
  );
  const pixels = new Uint32Array(displaySize ** 2);
  for (let y = 0; y < displaySize; y++) {
    const sourceY = Math.floor(y * source.size / displaySize);
    for (let x = 0; x < displaySize; x++) {
      const sourceX = Math.floor(x * source.size / displaySize);
      pixels[y * displaySize + x] = source.pixels[sourceY * source.size + sourceX]!;
    }
  }
  const decoded = await readBarcodes({
    data: new Uint8ClampedArray(pixels.buffer),
    width: displaySize,
    height: displaySize,
    colorSpace: "srgb",
  } as ImageData, { formats: ["QRCode"], maxNumberOfSymbols: 1 });
  assert.equal(decoded.length, 1);
  assert.equal(decoded[0]!.isValid, true);
  assert.deepEqual(decoded[0]!.bytes, payload);
  const sampler = new RasterSampler();
  assert.throws(
    () => sampler.lockBootstrap(decoded[0]!.position, RASTER_BOOTSTRAP_QR_MODULES + 4),
    /must use 21 modules/,
  );
  sampler.lockBootstrap(decoded[0]!.position, qrModulesForVersion(Number(decoded[0]!.version)));
  const sampled = sampler.sample(rasterToRgba(logical, 2));
  assert.ok(sampled, `sampler diagnostics: ${JSON.stringify(sampler.diagnostics)}`);
  const workerResult = decodeSampledRaster(sampled, RASTER_PROFILES.H1);
  assert.equal(workerResult.laneSuccess, 4, JSON.stringify({
    version: decoded[0]!.version,
    position: decoded[0]!.position,
    sampler: sampler.diagnostics,
    worker: {
      phase: workerResult.phaseRejected,
      reference: workerResult.referenceRejected,
      rs: workerResult.rsRejected,
      envelope: workerResult.envelopeRejected,
    },
  }));
  assert.deepEqual(workerResult.packets, packets);
});

function renderProjected(
  raster: LogicalRaster,
  width: number,
  height: number,
  quadrilateral: RasterQuadrilateral,
  dark = 0,
  light = 255,
  noise = 0,
): RasterRgbaFixture {
  const inverse = createPointHomography(
    [quadrilateral.topLeft, quadrilateral.topRight, quadrilateral.bottomLeft, quadrilateral.bottomRight],
    [{ x: 4, y: 4 }, { x: 300, y: 4 }, { x: 4, y: 300 }, { x: 300, y: 300 }],
  );
  const data = new Uint8ClampedArray(width * height * 4);
  let state = 0xdec1_3040;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const logicalPoint = inverse.map(x + 0.5, y + 0.5);
    const inside = logicalPoint.x >= 0 && logicalPoint.x < raster.size && logicalPoint.y >= 0 && logicalPoint.y < raster.size;
    const module = inside ? raster.modules[Math.floor(logicalPoint.y) * raster.size + Math.floor(logicalPoint.x)] : 0;
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
    const jitter = noise === 0 ? 0 : ((state >>> 24) / 255 * 2 - 1) * noise;
    const channel = Math.max(0, Math.min(255, Math.round((module === 1 ? dark : light) + jitter)));
    const offset = (y * width + x) * 4;
    data[offset] = data[offset + 1] = data[offset + 2] = channel;
    data[offset + 3] = 255;
  }
  return { width, height, data };
}

function translate(q: RasterQuadrilateral, x: number, y: number): RasterQuadrilateral {
  const move = (point: { x: number; y: number }) => ({ x: point.x + x, y: point.y + y });
  return { topLeft: move(q.topLeft), topRight: move(q.topRight), bottomLeft: move(q.bottomLeft), bottomRight: move(q.bottomRight) };
}

function closePoint(actual: { x: number; y: number }, expected: { x: number; y: number }) {
  assert.ok(Math.abs(actual.x - expected.x) < 1e-7, `${actual.x} != ${expected.x}`);
  assert.ok(Math.abs(actual.y - expected.y) < 1e-7, `${actual.y} != ${expected.y}`);
}
