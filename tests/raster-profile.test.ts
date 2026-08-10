import assert from "node:assert/strict";
import test from "node:test";
import {
  RASTER_CENTER_GAP_MODULES,
  RASTER_DATA_BYTES,
  RASTER_EDGE_MARGIN_MODULES,
  RASTER_ENCODED_BYTES,
  RASTER_FOUNTAIN_BLOCK_MAX_BYTES,
  RASTER_GRID_MODULES,
  RASTER_LANE_MODULES,
  RASTER_PACKET_MAX_BYTES,
  RASTER_PROFILES,
} from "../shared/raster-profile.ts";

test("raster geometry and capacities match the fixed profile", () => {
  assert.equal(
    RASTER_EDGE_MARGIN_MODULES * 2 + RASTER_LANE_MODULES * 2 + RASTER_CENTER_GAP_MODULES,
    RASTER_GRID_MODULES,
  );
  assert.equal(RASTER_GRID_MODULES, 304);
  assert.equal(RASTER_DATA_BYTES, 2007);
  assert.equal(RASTER_ENCODED_BYTES, 2295);
  assert.equal(RASTER_PACKET_MAX_BYTES, 1995);
  assert.equal(RASTER_FOUNTAIN_BLOCK_MAX_BYTES, 1975);
});

test("H1 and H2 expose their fixed aggregate throughput", () => {
  assert.deepEqual(
    [RASTER_PROFILES.H1.fps, RASTER_PROFILES.H1.payloadBytesPerSecond],
    [24, 189_600],
  );
  assert.deepEqual(
    [RASTER_PROFILES.H2.fps, RASTER_PROFILES.H2.payloadBytesPerSecond],
    [30, 237_000],
  );
});
