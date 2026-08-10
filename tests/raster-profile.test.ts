import assert from "node:assert/strict";
import test from "node:test";
import {
  RASTER_BLOCK_LENGTH_OPTIONS,
  RASTER_CENTER_GAP_MODULES,
  RASTER_EDGE_MARGIN_MODULES,
  RASTER_FORMAT_V2,
  RASTER_FPS_OPTIONS,
  RASTER_GRID_MODULES,
  RASTER_LANE_MODULES,
  RASTER_PROFILES,
  RASTER_TRANSPORT_CONFIGS,
  getRasterTransportConfig,
  rasterCodecFor,
} from "../shared/raster-profile.ts";

test("raster geometry and v2 format are fixed independently of transport", () => {
  assert.equal(
    RASTER_EDGE_MARGIN_MODULES * 2 + RASTER_LANE_MODULES * 2 + RASTER_CENTER_GAP_MODULES,
    RASTER_GRID_MODULES,
  );
  assert.equal(RASTER_GRID_MODULES, 304);
  assert.deepEqual(RASTER_FORMAT_V2, { version: 2, id: 1 });
});

test("all 24 fps and block-length combinations have canonical configs", () => {
  assert.equal(RASTER_TRANSPORT_CONFIGS.length, 24);
  assert.equal(new Set(RASTER_TRANSPORT_CONFIGS.map(({ id }) => id)).size, 24);
  for (const fps of RASTER_FPS_OPTIONS) {
    for (const blockLen of RASTER_BLOCK_LENGTH_OPTIONS) {
      const config = getRasterTransportConfig(fps, blockLen);
      assert.ok(config);
      assert.equal(config.fps, fps);
      assert.equal(config.blockLen, blockLen);
      assert.equal(config.packetBytesPerLane, 20 + blockLen);
      assert.equal(config.payloadBytesPerSecond, fps * 4 * blockLen);
    }
  }
  assert.equal(getRasterTransportConfig(25, 1000), null);
  assert.equal(getRasterTransportConfig(24, 1200), null);
});

test("block lengths map to 3, 5, 7, and 9 RS groups", () => {
  assert.deepEqual(
    RASTER_BLOCK_LENGTH_OPTIONS.map((blockLen) =>
      rasterCodecFor(getRasterTransportConfig(10, blockLen)!).rsCodewords),
    [3, 5, 7, 9],
  );
  assert.deepEqual(
    RASTER_BLOCK_LENGTH_OPTIONS.map((blockLen) =>
      rasterCodecFor(getRasterTransportConfig(60, blockLen)!).encodedBytes),
    [765, 1275, 1785, 2295],
  );
});

test("v1 H1 and H2 remain isolated compatibility profiles", () => {
  assert.equal(RASTER_PROFILES.H1.kind, "v1");
  assert.equal(RASTER_PROFILES.H2.kind, "v1");
  assert.equal(rasterCodecFor(RASTER_PROFILES.H1).rsCodewords, 9);
  assert.equal(rasterCodecFor(RASTER_PROFILES.H2).rsCodewords, 9);
});
