import assert from "node:assert/strict";
import test from "node:test";
import {
  RECEIVE_CALIBRATION_MIN_MS,
  RECEIVE_CALIBRATION_TIMEOUT_MS,
  ReceiveCalibrationSession,
} from "../receive/calibration-session.ts";
import { packCalibrationFrame, parseCalibrationFrame } from "../shared/calibration.ts";
import { ScanModeController } from "../shared/scan-mode.ts";
import {
  TRANSFER_PROFILES,
  calibrationTotalTicks,
  calibrationWarmupTicks,
  type TransferProfileId,
} from "../shared/transfer-profiles.ts";

function frame(profileId: TransferProfileId, tick: number, slot = 0, runId = 42) {
  return parseCalibrationFrame(packCalibrationFrame({ runId, profileId, tick, slot }))!;
}

test("first valid calibration frame starts a four-symbol scan session", () => {
  const scanMode = new ScanModeController();
  const session = new ReceiveCalibrationSession(scanMode);

  const result = session.ingest(frame("S1", 0), 1_000);

  assert.equal(result.started, true);
  assert.equal(result.snapshot.phase, "running");
  assert.deepEqual(scanMode.request(1_000), { mode: "calibration", maxSymbols: 4 });
});

test("warmup frames are excluded and sample identities are deduplicated", () => {
  const session = new ReceiveCalibrationSession(new ScanModeController());
  const start = calibrationWarmupTicks(TRANSFER_PROFILES[0]!);

  assert.equal(session.ingest(frame("S1", start - 1), 0).accepted, false);
  assert.equal(session.ingest(frame("S1", start), 10).accepted, true);
  assert.equal(session.ingest(frame("S1", start), 20).accepted, false);
  assert.equal(session.snapshot(20).metrics[0]!.uniqueCodes, 1);
});

test("one first sample tick from each profile does not finish prematurely", () => {
  const scanMode = new ScanModeController();
  const session = new ReceiveCalibrationSession(scanMode);

  for (const profile of TRANSFER_PROFILES) {
    session.ingest(frame(profile.id, calibrationWarmupTicks(profile)), 0);
  }

  const snapshot = session.snapshot(RECEIVE_CALIBRATION_MIN_MS - 1);
  assert.equal(snapshot.phase, "running");
  assert.equal(snapshot.sampledProfiles, 6);
  assert.deepEqual(scanMode.request(RECEIVE_CALIBRATION_MIN_MS - 1), {
    mode: "calibration",
    maxSymbols: 4,
  });
});

test("six sampled profiles finish after a full 15 second cycle and restore scanning", () => {
  const scanMode = new ScanModeController();
  const session = new ReceiveCalibrationSession(scanMode);
  for (const profile of TRANSFER_PROFILES) {
    session.ingest(frame(profile.id, calibrationWarmupTicks(profile)), 0);
  }

  assert.equal(session.tick(RECEIVE_CALIBRATION_MIN_MS - 1).phase, "running");
  const snapshot = session.tick(RECEIVE_CALIBRATION_MIN_MS);
  assert.equal(snapshot.phase, "complete");
  assert.equal(snapshot.endReason, "all-profiles");
  assert.equal(snapshot.sampledProfiles, 6);
  assert.deepEqual(scanMode.request(RECEIVE_CALIBRATION_MIN_MS), { mode: "single", maxSymbols: 1 });
});

test("full sample windows keep recommendation metrics intact until the 15 second finish", () => {
  const session = new ReceiveCalibrationSession(new ScanModeController());
  for (const profile of TRANSFER_PROFILES) {
    for (let tick = calibrationWarmupTicks(profile); tick < calibrationTotalTicks(profile); tick++) {
      for (let slot = 0; slot < profile.codesPerTick; slot++) {
        session.ingest(frame(profile.id, tick, slot), 0);
      }
    }
  }

  assert.equal(session.tick(RECEIVE_CALIBRATION_MIN_MS - 1).phase, "running");
  const snapshot = session.tick(RECEIVE_CALIBRATION_MIN_MS);
  assert.equal(snapshot.recommendation?.reason, "measured");
  assert.equal(snapshot.recommendation?.profileId, "M3");
  assert.equal(snapshot.metrics.every(({ successRate }) => successRate === 1), true);
});

test("session has a hard 30 second timeout", () => {
  const scanMode = new ScanModeController();
  const session = new ReceiveCalibrationSession(scanMode);
  session.ingest(frame("S1", 0), 500);

  assert.equal(session.tick(500 + RECEIVE_CALIBRATION_TIMEOUT_MS - 1).phase, "running");
  const snapshot = session.tick(500 + RECEIVE_CALIBRATION_TIMEOUT_MS);
  assert.equal(snapshot.phase, "complete");
  assert.equal(snapshot.endReason, "timeout");
  assert.deepEqual(scanMode.request(31_000), { mode: "single", maxSymbols: 1 });
});

test("a completely missing profile times out and explicitly falls back to S2", () => {
  const session = new ReceiveCalibrationSession(new ScanModeController());
  for (const profile of TRANSFER_PROFILES.filter(({ id }) => id !== "M3")) {
    session.ingest(frame(profile.id, calibrationWarmupTicks(profile)), 0);
  }

  const snapshot = session.tick(RECEIVE_CALIBRATION_TIMEOUT_MS);
  assert.equal(snapshot.sampledProfiles, 5);
  assert.equal(snapshot.metrics.find(({ profileId }) => profileId === "M3")!.uniqueCodes, 0);
  assert.equal(snapshot.recommendation?.profileId, "S2");
  assert.equal(snapshot.recommendation?.reason, "fallback");
});

test("a formal file frame can end calibration without stopping normal scanning", () => {
  const scanMode = new ScanModeController();
  const session = new ReceiveCalibrationSession(scanMode);
  session.ingest(frame("S2", 0), 0);

  const snapshot = session.finish(2_000, "file-frame");

  assert.equal(snapshot.phase, "complete");
  assert.equal(snapshot.endReason, "file-frame");
  assert.deepEqual(scanMode.request(2_000), { mode: "single", maxSymbols: 1 });
});
