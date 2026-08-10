import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_FRAME_BYTES,
  DEFAULT_TX_FPS,
  FRAME_BYTES_OPTIONS,
  matchingTransferProfileId,
  NO_SIGNAL_HINT_TX_FPS,
  restoreTransferProfileId,
  TX_FPS_OPTIONS,
} from "../shared/send-settings.ts";

test("sender defaults to S2 and keeps unique advanced options", () => {
  assert.equal(DEFAULT_TX_FPS, 20);
  assert.equal(DEFAULT_FRAME_BYTES, 1465);
  assert.equal(new Set(TX_FPS_OPTIONS).size, TX_FPS_OPTIONS.length);
  assert.equal(new Set(FRAME_BYTES_OPTIONS).size, FRAME_BYTES_OPTIONS.length);
  assert.ok(TX_FPS_OPTIONS.includes(DEFAULT_TX_FPS));
  assert.ok(FRAME_BYTES_OPTIONS.includes(DEFAULT_FRAME_BYTES));
  assert.ok(TX_FPS_OPTIONS.includes(NO_SIGNAL_HINT_TX_FPS));
});

test("persisted profile restoration accepts only the six profile ids", () => {
  for (const id of ["S1", "S2", "S3", "M1", "M2", "M3"] as const) {
    assert.equal(restoreTransferProfileId(id), id);
  }
  assert.equal(restoreTransferProfileId(null), "S2");
  assert.equal(restoreTransferProfileId(""), "S2");
  assert.equal(restoreTransferProfileId("FAST"), "S2");
});

test("manual settings match fps, bytes, and single/four-code mode", () => {
  assert.equal(matchingTransferProfileId(20, 1465, 1), "S2");
  assert.equal(matchingTransferProfileId(20, 1465, 4), "M3");
  assert.equal(matchingTransferProfileId(24, 1465, 1), null);
  assert.equal(matchingTransferProfileId(20, 1000, 4), null);
});
