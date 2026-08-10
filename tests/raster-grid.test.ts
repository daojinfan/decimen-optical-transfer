import assert from "node:assert/strict";
import test from "node:test";
import {
  composeRasterFrame,
  decodeRasterFrame,
  rasterToRgba,
} from "../shared/raster-grid.ts";
import {
  RASTER_GRID_MODULES,
  RASTER_PACKET_MAX_BYTES,
  RASTER_PROFILES,
} from "../shared/raster-profile.ts";

function lanePacket(lane: number): Uint8Array {
  return Uint8Array.from(
    { length: RASTER_PACKET_MAX_BYTES - lane * 137 },
    (_, index) => (lane * 71 + index * 193 + (index >>> 4)) & 0xff,
  );
}

test("four-lane logical raster compose/decode is lossless", () => {
  const packets = [0, 1, 2, 3].map(lanePacket);
  const raster = composeRasterFrame(packets, RASTER_PROFILES.H2);
  assert.equal(raster.size, RASTER_GRID_MODULES);
  assert.equal(raster.modules.length, RASTER_GRID_MODULES ** 2);
  assert.deepEqual(decodeRasterFrame(raster, RASTER_PROFILES.H2), packets);
});

test("logical raster produces a standard opaque RGBA fixture", () => {
  const raster = composeRasterFrame([0, 1, 2, 3].map(lanePacket), RASTER_PROFILES.H1);
  const fixture = rasterToRgba(raster, 2);
  assert.deepEqual([fixture.width, fixture.height], [608, 608]);
  assert.equal(fixture.data.length, 608 * 608 * 4);
  for (let offset = 0; offset < fixture.data.length; offset += 4) {
    assert.equal(fixture.data[offset], fixture.data[offset + 1]);
    assert.equal(fixture.data[offset], fixture.data[offset + 2]);
    assert.equal(fixture.data[offset + 3], 255);
  }
});
