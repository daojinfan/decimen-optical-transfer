import assert from "node:assert/strict";
import test from "node:test";
import {
  CALIBRATION_HEADER_LEN,
  CalibrationAccumulator,
  calibrationFrameKey,
  packCalibrationFrame,
  parseCalibrationFrame,
  passesCalibrationThresholds,
  recommendTransferProfile,
  type CalibrationFrameIdentity,
  type CalibrationMetrics,
} from "../shared/calibration.ts";
import {
  CALIBRATION_PROFILE_MS,
  CALIBRATION_SAMPLE_MS,
  CALIBRATION_WARMUP_MS,
  TRANSFER_PROFILES,
  calibrationSampleTicks,
  calibrationTotalTicks,
  calibrationWarmupTicks,
  getTransferProfile,
  type TransferProfileId,
} from "../shared/transfer-profiles.ts";

test("transfer profiles are the exact approved six presets", () => {
  assert.deepEqual(
    TRANSFER_PROFILES.map(({ id, frameBytes, fps, codesPerTick }) => ({
      id,
      frameBytes,
      fps,
      codesPerTick,
    })),
    [
      { id: "S1", frameBytes: 500, fps: 10, codesPerTick: 1 },
      { id: "S2", frameBytes: 1465, fps: 20, codesPerTick: 1 },
      { id: "S3", frameBytes: 2331, fps: 30, codesPerTick: 1 },
      { id: "M1", frameBytes: 500, fps: 10, codesPerTick: 4 },
      { id: "M2", frameBytes: 1000, fps: 15, codesPerTick: 4 },
      { id: "M3", frameBytes: 1465, fps: 20, codesPerTick: 4 },
    ],
  );
  assert.equal(CALIBRATION_WARMUP_MS, 500);
  assert.equal(CALIBRATION_SAMPLE_MS, 2_000);
  assert.equal(CALIBRATION_PROFILE_MS, 2_500);
  for (const profile of TRANSFER_PROFILES) {
    assert.equal(calibrationSampleTicks(profile), profile.fps * 2);
    assert.equal(
      calibrationTotalTicks(profile),
      calibrationWarmupTicks(profile) + calibrationSampleTicks(profile),
    );
  }
});

test("DCAL frames have the exact profile size and round-trip every identity field", () => {
  for (const profile of TRANSFER_PROFILES) {
    for (const slot of [0, profile.codesPerTick - 1]) {
      const identity: CalibrationFrameIdentity = {
        runId: 0x89ab_cdef,
        profileId: profile.id,
        tick: calibrationTotalTicks(profile) - 1,
        slot,
      };
      const frame = packCalibrationFrame(identity);
      assert.equal(frame.length, profile.frameBytes);
      assert.ok(frame.length > CALIBRATION_HEADER_LEN);
      assert.equal(new TextDecoder().decode(frame.subarray(0, 4)), "DCAL");
      assert.deepEqual(parseCalibrationFrame(frame)?.identity, identity);
    }
  }
});

test("filler is deterministic but changes with run, profile, slot, and tick", () => {
  const base: CalibrationFrameIdentity = { runId: 1, profileId: "M3", slot: 0, tick: 10 };
  assert.deepEqual(packCalibrationFrame(base), packCalibrationFrame(base));

  const variants: CalibrationFrameIdentity[] = [
    { ...base, runId: 2 },
    { ...base, profileId: "M2" },
    { ...base, slot: 1 },
    { ...base, tick: 11 },
  ];
  for (const variant of variants) {
    assert.notDeepEqual(
      packCalibrationFrame(base).subarray(CALIBRATION_HEADER_LEN),
      packCalibrationFrame(variant).subarray(CALIBRATION_HEADER_LEN),
    );
    assert.notEqual(calibrationFrameKey(base), calibrationFrameKey(variant));
  }
});

test("foreign, malformed, corrupted, and out-of-range DCAL frames are rejected", () => {
  const good = packCalibrationFrame({ runId: 7, profileId: "S2", slot: 0, tick: 12 });
  assert.ok(parseCalibrationFrame(good));

  for (const offset of [0, 4, 5, 6, 7, 8, 12, 16, 18, 20, CALIBRATION_HEADER_LEN]) {
    const damaged = good.slice();
    damaged[offset]! ^= 0xff;
    assert.equal(parseCalibrationFrame(damaged), null, `damage at byte ${offset}`);
  }
  assert.equal(parseCalibrationFrame(good.subarray(0, good.length - 1)), null);
  assert.equal(parseCalibrationFrame(new Uint8Array(CALIBRATION_HEADER_LEN - 1)), null);
  assert.throws(
    () => packCalibrationFrame({ runId: 1, profileId: "S1", slot: 1, tick: 0 }),
    /slot/,
  );
  assert.throws(
    () =>
      packCalibrationFrame({
        runId: 1,
        profileId: "S1",
        slot: 0,
        tick: calibrationTotalTicks(getTransferProfile("S1")),
      }),
    /tick/,
  );
});

test("warm-up and duplicate frames never raise sample metrics", () => {
  const accumulator = new CalibrationAccumulator();
  const profile = getTransferProfile("S2");
  const sampleStart = calibrationWarmupTicks(profile);
  const warmup = { runId: 9, profileId: "S2" as const, slot: 0, tick: sampleStart - 1 };
  const sample = { ...warmup, tick: sampleStart };

  assert.equal(accumulator.add(warmup), false);
  assert.equal(accumulator.add(sample), true);
  assert.equal(accumulator.add(sample), false);
  const metrics = accumulator.metrics("S2");
  assert.equal(metrics.uniqueCodes, 1);
  assert.equal(metrics.expectedCodes, 40);
  assert.equal(metrics.sampledSeconds, 2);
  assert.equal(metrics.successRate, 1 / 40);
  assert.equal(metrics.uniqueCodesPerSecond, 0.5);
});

test("joining midway measures only the remaining opportunity window", () => {
  const accumulator = new CalibrationAccumulator();
  const profile = getTransferProfile("M1");
  const firstTick = calibrationWarmupTicks(profile) + 10;
  const endTick = calibrationTotalTicks(profile);
  for (let tick = firstTick; tick < endTick; tick++) {
    for (let slot = 0; slot < profile.codesPerTick; slot++) {
      accumulator.add({ runId: 3, profileId: profile.id, slot, tick });
    }
  }

  const metrics = accumulator.metrics(profile.id);
  assert.equal(metrics.sampledSeconds, 1);
  assert.equal(metrics.expectedCodes, 40);
  assert.equal(metrics.uniqueCodes, 40);
  assert.equal(metrics.successRate, 1);
  assert.equal(metrics.uniqueCodesPerSecond, 40);
  assert.equal(metrics.maxNoFrameGapSeconds, 0.1);
});

test("separate runs accumulate while duplicates remain local to their run", () => {
  const accumulator = new CalibrationAccumulator();
  const profile = getTransferProfile("S1");
  const start = calibrationWarmupTicks(profile);
  for (const runId of [100, 101]) {
    for (let tick = start; tick < calibrationTotalTicks(profile); tick++) {
      const identity = { runId, profileId: profile.id, slot: 0, tick };
      accumulator.add(identity);
      accumulator.add(identity);
    }
  }

  const metrics = accumulator.metrics(profile.id);
  assert.equal(metrics.runCount, 2);
  assert.equal(metrics.sampledSeconds, 4);
  assert.equal(metrics.uniqueCodes, 40);
  assert.equal(metrics.expectedCodes, 40);
  assert.equal(metrics.successRate, 1);
});

test("missing ticks determine the longest no-frame interval, including the tail", () => {
  const accumulator = new CalibrationAccumulator();
  const profile = getTransferProfile("S1");
  const start = calibrationWarmupTicks(profile);
  accumulator.add({ runId: 8, profileId: profile.id, slot: 0, tick: start });
  accumulator.add({ runId: 8, profileId: profile.id, slot: 0, tick: start + 4 });

  const metrics = accumulator.metrics(profile.id);
  assert.equal(metrics.maxNoFrameGapSeconds, 1.6);
  assert.equal(passesCalibrationThresholds(metrics), false);
});

function result(
  profileId: TransferProfileId,
  overrides: Partial<CalibrationMetrics> = {},
): CalibrationMetrics {
  return {
    profileId,
    runCount: 1,
    uniqueCodes: 20,
    expectedCodes: 40,
    sampledSeconds: 2,
    uniqueCodesPerSecond: 10,
    successRate: 0.5,
    maxNoFrameGapSeconds: 0.5,
    predictedEffectiveBytesPerSecond: 10_000,
    ...overrides,
  };
}

test("qualification boundaries implement all three approved gates exactly", () => {
  assert.equal(
    passesCalibrationThresholds(
      result("S1", {
        successRate: 0.3,
        uniqueCodesPerSecond: 2,
        maxNoFrameGapSeconds: 1.5,
      }),
    ),
    true,
  );
  assert.equal(passesCalibrationThresholds(result("S1", { successRate: 0.299 })), false);
  assert.equal(passesCalibrationThresholds(result("S1", { uniqueCodesPerSecond: 1.999 })), false);
  assert.equal(passesCalibrationThresholds(result("S1", { maxNoFrameGapSeconds: 1.501 })), false);
});

test("a faster high profile needs a full 15 percent gain over a steadier low profile", () => {
  const low = result("S2", {
    successRate: 0.8,
    maxNoFrameGapSeconds: 0.2,
    predictedEffectiveBytesPerSecond: 10_000,
  });
  const highAtFourteenPercent = result("S3", {
    successRate: 0.6,
    maxNoFrameGapSeconds: 0.4,
    predictedEffectiveBytesPerSecond: 11_400,
  });
  const highAtFifteenPercent = {
    ...highAtFourteenPercent,
    predictedEffectiveBytesPerSecond: 11_500,
  };

  assert.equal(recommendTransferProfile([low, highAtFourteenPercent]).profileId, "S2");
  assert.equal(recommendTransferProfile([low, highAtFifteenPercent]).profileId, "S3");
});

test("hysteresis does not demote to a lower profile that is less stable", () => {
  const low = result("S2", {
    successRate: 0.5,
    maxNoFrameGapSeconds: 0.8,
    predictedEffectiveBytesPerSecond: 10_000,
  });
  const high = result("S3", {
    successRate: 0.8,
    maxNoFrameGapSeconds: 0.2,
    predictedEffectiveBytesPerSecond: 11_000,
  });
  assert.equal(recommendTransferProfile([low, high]).profileId, "S3");
});

test("hysteresis never moves back above the profile selected by an earlier demotion", () => {
  const initial = result("M3", {
    successRate: 0.5,
    predictedEffectiveBytesPerSecond: 11_000,
  });
  const firstLower = result("S2", {
    successRate: 0.7,
    predictedEffectiveBytesPerSecond: 10_000,
  });
  const laterButNominallyHigher = result("S3", {
    successRate: 0.8,
    predictedEffectiveBytesPerSecond: 9_900,
  });

  assert.equal(
    recommendTransferProfile([initial, firstLower, laterButNominallyHigher]).profileId,
    "S2",
  );
});

test("all failed or absent measurements fall back to S2", () => {
  assert.deepEqual(recommendTransferProfile([]), {
    profileId: "S2",
    reason: "fallback",
    metrics: undefined,
  });
  assert.equal(
    recommendTransferProfile([
      result("S3", { successRate: 0 }),
      result("M3", { uniqueCodesPerSecond: 0 }),
    ]).profileId,
    "S2",
  );
});
