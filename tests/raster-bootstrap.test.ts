import assert from "node:assert/strict";
import test from "node:test";
import {
  packRasterBootstrap,
  parseRasterBootstrap,
} from "../shared/raster-bootstrap.ts";
import { RASTER_GRID_MODULES, RASTER_PROFILES } from "../shared/raster-profile.ts";

test("raster bootstrap payload roundtrips independently of the data raster", () => {
  const bytes = packRasterBootstrap(RASTER_PROFILES.H2, 0xdec1, 0x12345678);
  assert.equal(Buffer.from(bytes).toString("hex"), "d1b001023001c1de78563412f98e9163");
  const parsed = parseRasterBootstrap(bytes);
  assert.equal(parsed.profile, RASTER_PROFILES.H2);
  assert.equal(parsed.gridModules, RASTER_GRID_MODULES);
  assert.equal(parsed.sessionId, 0xdec1);
  assert.equal(parsed.epoch, 0x12345678);
});

test("raster bootstrap rejects wrong size, grid, and CRC", () => {
  const bytes = packRasterBootstrap(RASTER_PROFILES.H1, 1, 2);
  assert.throws(() => parseRasterBootstrap(bytes.subarray(1)), /length/);

  const wrongGrid = bytes.slice();
  wrongGrid[4] = 0;
  assert.throws(() => parseRasterBootstrap(wrongGrid), /grid/);

  const wrongCrc = bytes.slice();
  wrongCrc[12] ^= 1;
  assert.throws(() => parseRasterBootstrap(wrongCrc), /CRC32/);
});
