import assert from "node:assert/strict";
import test from "node:test";
import { RASTER_PROFILES } from "../shared/raster-profile.ts";
import {
  RASTER_BOOTSTRAP_INTERVAL_TICKS,
  RasterSchedule,
  rasterDisplayMetrics,
} from "../shared/raster-schedule.ts";

test("bootstrap is scheduled at ticks 0, 60, and 120 without consuming seq", () => {
  const schedule = new RasterSchedule();
  const kinds: string[] = [];
  const seqs: number[] = [];
  const bootstrapEpochs: number[] = [];
  for (let tick = 0; tick <= 120; tick++) {
    const item = schedule.next((seq) => seq);
    kinds.push(item.kind);
    if (item.kind === "bootstrap") bootstrapEpochs.push(item.epoch);
    else seqs.push(...item.items.map(({ seq }) => seq));
  }
  assert.equal(RASTER_BOOTSTRAP_INTERVAL_TICKS, 60);
  assert.equal(kinds[0], "bootstrap");
  assert.equal(kinds[60], "bootstrap");
  assert.equal(kinds[120], "bootstrap");
  assert.deepEqual(bootstrapEpochs, [0, 1, 2]);
  assert.equal(seqs.length, 118 * 4);
  assert.deepEqual(seqs.slice(0, 8), [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(schedule.fountainSeq, 118 * 4);
});

test("all four lane sequences are continuous and unique across display ticks", () => {
  const schedule = new RasterSchedule();
  const seqs: number[] = [];
  for (let tick = 0; tick < 20; tick++) {
    const item = schedule.next((seq) => seq);
    if (item.kind === "data") seqs.push(...item.items.map(({ seq }) => seq));
  }
  assert.equal(seqs.length, 19 * 4);
  assert.deepEqual(seqs, Array.from({ length: seqs.length }, (_, index) => index));
  assert.equal(new Set(seqs).size, seqs.length);
});

test("displayTick wraps at uint8 while fountain sequence keeps increasing", () => {
  const schedule = new RasterSchedule();
  let wrapped: number[] | undefined;
  for (let tick = 0; tick <= 256; tick++) {
    const item = schedule.next((seq) => seq);
    if (tick === 255 || tick === 256) {
      assert.equal(item.displayTick, tick & 0xff);
      if (item.kind === "data") wrapped = item.items.map(({ seq }) => seq);
    }
  }
  assert.deepEqual(wrapped, [1004, 1005, 1006, 1007]);
  assert.equal(new Set(wrapped).size, 4);
});

test("raster profile capacity is the fixed fountain block size", () => {
  assert.equal(RASTER_PROFILES.H1.fountainBlockBytes, 1975);
  assert.equal(RASTER_PROFILES.H2.fountainBlockBytes, 1975);
  assert.equal(RASTER_PROFILES.H1.payloadBytesPerSecond, 1975 * 24 * 4);
  assert.equal(RASTER_PROFILES.H2.payloadBytesPerSecond, 1975 * 30 * 4);
});

test("H1 and H2 sender display metrics come from raster profile constants", () => {
  assert.deepEqual(rasterDisplayMetrics(RASTER_PROFILES.H1), {
    profileName: "H1",
    fps: 24,
    lanePayloadBytes: 1975,
    theoreticalPayloadBytesPerSecond: RASTER_PROFILES.H1.payloadBytesPerSecond / 1.15,
  });
  assert.deepEqual(rasterDisplayMetrics(RASTER_PROFILES.H2), {
    profileName: "H2",
    fps: 30,
    lanePayloadBytes: 1975,
    theoreticalPayloadBytesPerSecond: RASTER_PROFILES.H2.payloadBytesPerSecond / 1.15,
  });
});
