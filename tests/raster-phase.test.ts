import assert from "node:assert/strict";
import test from "node:test";
import { composeRasterFrame, type RasterRgbaFixture } from "../shared/raster-grid.ts";
import { RollingRasterMetrics } from "../shared/raster-metrics.ts";
import { RasterPhaseSelector } from "../shared/raster-phase.ts";
import { RASTER_PROFILES } from "../shared/raster-profile.ts";
import { RasterFrameProcessor } from "../receive/raster-worker.ts";

const packets = [0, 1, 2, 3].map((lane) =>
  Uint8Array.from({ length: 500 }, (_, index) => (lane * 41 + index * 17) & 0xff),
);
const quad = {
  topLeft: { x: 0, y: 0 }, topRight: { x: 304, y: 0 },
  bottomLeft: { x: 0, y: 304 }, bottomRight: { x: 304, y: 304 },
};
const image: RasterRgbaFixture = { width: 1, height: 1, data: new Uint8ClampedArray(4) };

test("phase selector keeps the best same-tick candidate and commits it on the next tick", () => {
  const selector = new RasterPhaseSelector<{
    displayTick: number;
    quality: { locatorScore: number; referenceContrast: number; referenceMismatches: number };
    name: string;
  }>();
  const candidate = (
    name: string,
    displayTick: number,
    referenceMismatches: number,
    referenceContrast: number,
    locatorScore: number,
  ) => ({ name, displayTick, quality: { referenceMismatches, referenceContrast, locatorScore } });

  assert.deepEqual(selector.ingest(candidate("first", 7, 2, 80, 0.8)), {
    committed: undefined, uniqueTick: true, replaced: false,
  });
  assert.equal(selector.ingest(candidate("worse", 7, 3, 200, 0.99)).replaced, false);
  assert.equal(selector.ingest(candidate("best", 7, 1, 70, 0.75)).replaced, true);
  const next = selector.ingest(candidate("next", 8, 0, 120, 0.9));
  assert.equal(next.committed?.name, "best");
  assert.equal(next.uniqueTick, true);
});

test("frame processor buffers duplicates before RS and commits only on a new tick", () => {
  const processor = new RasterFrameProcessor();
  processor.lock(quad);
  let tick = 10;
  processor.sampler.sampleDetailed = () => ({
    raster: composeRasterFrame(packets, RASTER_PROFILES.H1, tick),
    diagnostics: { locatorScore: 0.9, referenceContrast: 120, referenceMismatches: 0 },
  });

  const first = processor.process(image, RASTER_PROFILES.H1, 1);
  assert.equal(first.candidateDisposition, "buffered");
  assert.equal(first.laneSuccess, 0);
  const duplicate = processor.process(image, RASTER_PROFILES.H1, 2);
  assert.equal(duplicate.candidateDisposition, "duplicate");
  assert.equal(duplicate.laneSuccess, 0);
  tick = 11;
  const committed = processor.process(image, RASTER_PROFILES.H1, 3);
  assert.equal(committed.candidateDisposition, "committed");
  assert.equal(committed.displayTick, 10);
  assert.equal(committed.observedDisplayTick, 11);
  assert.equal(committed.laneSuccess, 4);
});

test("gray frame processor commits four lanes without a full RGBA camera frame", () => {
  const processor = new RasterFrameProcessor();
  processor.lock(quad);
  const firstRaster = composeRasterFrame(packets, RASTER_PROFILES.H1, 40);
  const secondRaster = composeRasterFrame(packets, RASTER_PROFILES.H1, 41);
  const first = processor.processGray(toGray(firstRaster), 304, 304, RASTER_PROFILES.H1, 1, 2.5);
  assert.equal(first.candidateDisposition, "buffered");
  assert.equal(first.laneSuccess, 0);
  assert.ok(first.timings.samplingMs >= 2.5);
  const committed = processor.processGray(toGray(secondRaster), 304, 304, RASTER_PROFILES.H1, 2, 1.25);
  assert.equal(committed.candidateDisposition, "committed");
  assert.equal(committed.displayTick, 40);
  assert.equal(committed.observedDisplayTick, 41);
  assert.equal(committed.laneSuccess, 4);
});

test("tracking runs every four new ticks and retries immediately after an untracked quality failure", () => {
  const processor = new RasterFrameProcessor(4);
  processor.lock(quad);
  let tick = 1;
  let failNextUntracked = false;
  const trackingCalls: boolean[] = [];
  processor.sampler.sampleDetailed = (_image, options) => {
    const tracking = options?.trackLocators !== false;
    trackingCalls.push(tracking);
    if (!tracking && failNextUntracked) {
      failNextUntracked = false;
      return null;
    }
    return {
      raster: composeRasterFrame(packets, RASTER_PROFILES.H1, tick),
      diagnostics: { locatorScore: 0.9, referenceContrast: 120, referenceMismatches: 0 },
    };
  };

  assert.equal(processor.process(image, RASTER_PROFILES.H1).trackingPerformed, true);
  for (tick = 2; tick <= 4; tick++) {
    assert.equal(processor.process(image, RASTER_PROFILES.H1).trackingPerformed, false);
  }
  tick = 5;
  assert.equal(processor.process(image, RASTER_PROFILES.H1).trackingPerformed, true);
  assert.deepEqual(trackingCalls.slice(-2), [false, true]);

  tick = 6;
  failNextUntracked = true;
  assert.equal(processor.process(image, RASTER_PROFILES.H1).trackingPerformed, true);
  assert.deepEqual(trackingCalls.slice(-2), [false, true]);
});

test("rolling raster metrics keep unique ticks, lanes, complete frames, bytes, and timings separate", () => {
  const metrics = new RollingRasterMetrics(1_000);
  metrics.recordFrame({
    uniqueTick: true,
    laneSuccess: 4,
    timings: { samplingMs: 8, phaseReferenceMs: 2, rsEnvelopeMs: 4, totalMs: 14 },
  }, 100);
  metrics.recordFrame({
    uniqueTick: false,
    laneSuccess: 0,
    timings: { samplingMs: 4, phaseReferenceMs: 2, rsEnvelopeMs: 0, totalMs: 6 },
  }, 200);
  metrics.recordEffectiveBytes(2_048, 200);
  assert.deepEqual(metrics.snapshot(500), {
    uniqueRasterFps: 1,
    lanePacketsPerSecond: 4,
    completeFramesPerSecond: 1,
    effectiveKiBPerSecond: 2,
    samplingMs: 6,
    phaseReferenceMs: 2,
    rsEnvelopeMs: 2,
    totalMs: 10,
  });
  assert.equal(metrics.snapshot(1_201).uniqueRasterFps, 0);
});

function toGray(raster: ReturnType<typeof composeRasterFrame>): Uint8Array {
  return Uint8Array.from(raster.modules, (module) => module === 1 ? 0 : 255);
}
