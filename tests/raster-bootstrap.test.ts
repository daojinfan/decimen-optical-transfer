import assert from "node:assert/strict";
import test from "node:test";
import {
  packRasterBootstrap,
  parseRasterBootstrap,
} from "../shared/raster-bootstrap.ts";
import { crc32 } from "../shared/raster-envelope.ts";
import {
  RASTER_FORMAT_V2,
  RASTER_GRID_MODULES,
  RASTER_PROFILES,
  RASTER_TRANSPORT_CONFIGS,
  getRasterTransportConfig,
} from "../shared/raster-profile.ts";

test("v2 bootstrap has a stable 16-byte fps/blockLen vector", () => {
  const config = getRasterTransportConfig(24, 1000)!;
  const bytes = packRasterBootstrap(config, 0xdec1, 0x12345678);
  assert.equal(Buffer.from(bytes).toString("hex"), "d1b00218e803c1de7856341295812ff3");
  const parsed = parseRasterBootstrap(bytes);
  assert.equal(parsed.version, 2);
  assert.equal(parsed.formatId, RASTER_FORMAT_V2.id);
  assert.equal(parsed.profile, config);
  assert.equal(parsed.transport, config);
  assert.equal(parsed.fps, 24);
  assert.equal(parsed.blockLen, 1000);
  assert.equal(parsed.codec.rsCodewords, 5);
  assert.equal(parsed.sessionId, 0xdec1);
  assert.equal(parsed.epoch, 0x12345678);
});

test("all 24 v2 transport settings roundtrip through the fixed bootstrap format", () => {
  for (const config of RASTER_TRANSPORT_CONFIGS) {
    const parsed = parseRasterBootstrap(packRasterBootstrap(config, 7, 11));
    assert.equal(parsed.version, 2);
    assert.equal(parsed.formatId, 1);
    assert.equal(parsed.transport, config);
    assert.equal(parsed.profile, config);
    assert.deepEqual([parsed.fps, parsed.blockLen], [config.fps, config.blockLen]);
  }
});

test("v1 bootstrap vectors map profile 1/2 to 24/30 fps with blockLen 1975", () => {
  const h2 = packRasterBootstrap(RASTER_PROFILES.H2, 0xdec1, 0x12345678);
  assert.equal(Buffer.from(h2).toString("hex"), "d1b001023001c1de78563412f98e9163");
  const parsedH2 = parseRasterBootstrap(h2);
  assert.equal(parsedH2.version, 1);
  assert.equal(parsedH2.profile, RASTER_PROFILES.H2);
  assert.equal(parsedH2.gridModules, RASTER_GRID_MODULES);
  assert.deepEqual([parsedH2.fps, parsedH2.blockLen], [30, 1975]);

  const parsedH1 = parseRasterBootstrap(packRasterBootstrap(RASTER_PROFILES.H1, 1, 2));
  assert.equal(parsedH1.profile, RASTER_PROFILES.H1);
  assert.deepEqual([parsedH1.fps, parsedH1.blockLen], [24, 1975]);
});

test("bootstrap rejects wrong size, unsupported v1/v2 fields, and CRC damage", () => {
  const v1 = packRasterBootstrap(RASTER_PROFILES.H1, 1, 2);
  assert.throws(() => parseRasterBootstrap(v1.subarray(1)), /length/);

  const wrongGrid = v1.slice();
  wrongGrid[4] = 0;
  new DataView(wrongGrid.buffer).setUint32(12, crc32(wrongGrid.subarray(0, 12)), true);
  assert.throws(() => parseRasterBootstrap(wrongGrid), /grid/);

  const v2 = packRasterBootstrap(getRasterTransportConfig(20, 500)!, 1, 2);
  const wrongFps = v2.slice();
  wrongFps[3] = 25;
  new DataView(wrongFps.buffer).setUint32(12, crc32(wrongFps.subarray(0, 12)), true);
  assert.throws(() => parseRasterBootstrap(wrongFps), /transport setting/);

  const wrongBlock = v2.slice();
  new DataView(wrongBlock.buffer).setUint16(4, 1200, true);
  new DataView(wrongBlock.buffer).setUint32(12, crc32(wrongBlock.subarray(0, 12)), true);
  assert.throws(() => parseRasterBootstrap(wrongBlock), /transport setting/);

  const wrongCrc = v2.slice();
  wrongCrc[12] ^= 1;
  assert.throws(() => parseRasterBootstrap(wrongCrc), /CRC32/);
});
