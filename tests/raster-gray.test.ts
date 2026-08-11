import assert from "node:assert/strict";
import test from "node:test";
import {
  composeRasterFrame,
  decodeRasterFrame,
  RASTER_REFERENCE_CELLS,
  type LogicalRaster,
} from "../shared/raster-grid.ts";
import {
  RasterGraySampler,
  sampleRasterGray,
} from "../shared/raster-gray.ts";
import {
  RASTER_GRID_MODULES,
  RASTER_MARKER_MODULES,
  RASTER_PROFILES,
} from "../shared/raster-profile.ts";

const packets = [0, 1, 2, 3].map((lane) =>
  Uint8Array.from({ length: 640 + lane * 71 }, (_, index) => (lane * 83 + index * 149) & 0xff),
);
const logical = composeRasterFrame(packets, RASTER_PROFILES.H1, 0x6d);

test("304 gray samples compose and decode all four lanes", () => {
  const sampled = sampleRasterGray(toGray(logical), RASTER_GRID_MODULES, RASTER_GRID_MODULES);
  assert.ok(sampled);
  assert.equal(sampled.diagnostics.locatorScore, 1);
  assert.deepEqual(sampled.diagnostics.locatorScores, [1, 1, 1, 1]);
  const decoded = decodeRasterFrame(sampled.raster, RASTER_PROFILES.H1);
  assert.equal(decoded.displayTick, 0x6d);
  assert.deepEqual(decoded.packets, packets);
});

test("brightness scaling retains the midpoint threshold semantics", () => {
  const sampled = sampleRasterGray(toGray(logical, 31, 137), 304, 304);
  assert.ok(sampled);
  assert.equal(sampled.diagnostics.darkLevel, 31);
  assert.equal(sampled.diagnostics.lightLevel, 137);
  assert.equal(sampled.diagnostics.threshold, 84);
  assert.deepEqual(sampled.raster.modules, logical.modules);
});

test("light deterministic gray noise preserves every logical module", () => {
  const sampled = sampleRasterGray(toGray(logical, 24, 180, 9), 304, 304);
  assert.ok(sampled);
  assert.deepEqual(sampled.raster.modules, logical.modules);
});

test("low reference contrast is rejected with diagnostics", () => {
  const sampler = new RasterGraySampler();
  assert.equal(sampler.sampleDetailed(toGray(logical, 80, 90), 304, 304), null);
  assert.equal(sampler.diagnostics.rejectReason, "contrast");
  assert.equal(sampler.diagnostics.referenceContrast, 10);
});

test("excess reference corruption is rejected", () => {
  const gray = toGray(logical);
  const checker = RASTER_REFERENCE_CELLS.find((cell) => cell.kind === "checker")!;
  for (let y = 0; y < checker.height; y++) for (let x = 0; x < checker.width; x++) {
    const index = (checker.y + y) * RASTER_GRID_MODULES + checker.x + x;
    gray[index] = 255 - gray[index]!;
  }
  const sampler = new RasterGraySampler();
  assert.equal(sampler.sampleDetailed(gray, 304, 304), null);
  assert.equal(sampler.diagnostics.rejectReason, "references");
  assert.equal(sampler.diagnostics.referenceMismatches, checker.width * checker.height);
});

test("tolerated reference errors are replaced with their fixed values", () => {
  const gray = toGray(logical);
  const checker = RASTER_REFERENCE_CELLS.find((cell) => cell.kind === "checker")!;
  for (let index = 0; index < 8; index++) {
    const x = index % checker.width;
    const y = Math.floor(index / checker.width);
    const offset = (checker.y + y) * 304 + checker.x + x;
    gray[offset] = 255 - gray[offset]!;
  }
  const sampled = sampleRasterGray(gray, 304, 304);
  assert.ok(sampled);
  assert.equal(sampled.diagnostics.referenceMismatches, 8);
  assert.deepEqual(sampled.raster.modules, logical.modules);
});

test("a damaged fixed locator is rejected with all four scores", () => {
  const gray = toGray(logical);
  for (let y = 0; y < RASTER_MARKER_MODULES; y++) {
    for (let x = 0; x < RASTER_MARKER_MODULES; x++) gray[(4 + y) * 304 + 4 + x] = 127;
  }
  const sampler = new RasterGraySampler();
  assert.equal(sampler.sampleDetailed(gray, 304, 304), null);
  assert.equal(sampler.diagnostics.rejectReason, "locator");
  assert.ok(sampler.diagnostics.locatorScores[0] < 0.68);
  assert.deepEqual(sampler.diagnostics.locatorScores.slice(1), [1, 1, 1]);
});

test("non-304 dimensions and mismatched gray length are rejected", () => {
  const sampler = new RasterGraySampler();
  assert.equal(sampler.sample(toGray(logical), 303, 304), null);
  assert.equal(sampler.diagnostics.rejectReason, "dimensions");
  assert.equal(sampler.sample(new Uint8Array(304 * 304 - 1), 304, 304), null);
  assert.equal(sampler.diagnostics.rejectReason, "dimensions");
});

function toGray(raster: LogicalRaster, dark = 0, light = 255, noise = 0): Uint8Array {
  const gray = new Uint8Array(raster.modules.length);
  let state = 0xdec1_3040;
  for (let index = 0; index < raster.modules.length; index++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    const jitter = noise === 0 ? 0 : ((state >>> 24) / 255 * 2 - 1) * noise;
    const base = raster.modules[index] === 1 ? dark : light;
    gray[index] = Math.max(0, Math.min(255, Math.round(base + jitter)));
  }
  return gray;
}
