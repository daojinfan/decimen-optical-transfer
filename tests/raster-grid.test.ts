import assert from "node:assert/strict";
import test from "node:test";
import {
  composeRasterFrame,
  decodeRasterFrame,
  encodeRasterLane,
  RASTER_PHASE_TAGS,
  RASTER_REFERENCE_CELLS,
  readRasterDisplayTick,
  readRasterPhaseTag,
  readRasterReferences,
  rasterToRgba,
  validateRasterReferences,
} from "../shared/raster-grid.ts";
import {
  RASTER_BLOCK_LENGTH_OPTIONS,
  RASTER_GRID_MODULES,
  RASTER_LANE_MODULES,
  RASTER_MARKER_MODULES,
  RASTER_PACKET_MAX_BYTES,
  RASTER_PROFILES,
  getRasterTransportConfig,
  rasterCodecFor,
} from "../shared/raster-profile.ts";

function lanePacket(lane: number): Uint8Array {
  return Uint8Array.from(
    { length: RASTER_PACKET_MAX_BYTES - lane * 137 },
    (_, index) => (lane * 71 + index * 193 + (index >>> 4)) & 0xff,
  );
}

function configuredPacket(lane: number, length: number): Uint8Array {
  return Uint8Array.from(
    { length },
    (_, index) => (lane * 71 + index * 193 + (index >>> 4)) & 0xff,
  );
}

test("four-lane logical raster compose/decode is lossless", () => {
  const packets = [0, 1, 2, 3].map(lanePacket);
  const raster = composeRasterFrame(packets, RASTER_PROFILES.H2, 0xa5);
  assert.equal(raster.size, RASTER_GRID_MODULES);
  assert.equal(raster.modules.length, RASTER_GRID_MODULES ** 2);
  assert.deepEqual(decodeRasterFrame(raster, RASTER_PROFILES.H2), {
    displayTick: 0xa5,
    packets,
  });
});

test("all four v2 RS sizes compose and decode losslessly", () => {
  for (const blockLen of RASTER_BLOCK_LENGTH_OPTIONS) {
    const config = getRasterTransportConfig(24, blockLen)!;
    const packets = Array.from({ length: config.lanes }, (_, lane) =>
      configuredPacket(lane, config.packetBytesPerLane),
    );
    assert.deepEqual(decodeRasterFrame(composeRasterFrame(packets, config, 0x5a), config), {
      displayTick: 0x5a,
      packets,
    });
  }
});

test("small v2 lanes encode deterministic mixed filler after their selected RS bytes", () => {
  const config = getRasterTransportConfig(10, 500)!;
  const packet = configuredPacket(0, config.packetBytesPerLane);
  const first = encodeRasterLane(packet, config, 0);
  const second = encodeRasterLane(packet, config, 0);
  assert.deepEqual(first, second);

  const encodedBits = rasterCodecFor(config).encodedBytes * 8;
  const marker = { x: 0, y: 0 };
  let payloadIndex = 0;
  const filler: number[] = [];
  for (let y = 0; y < RASTER_LANE_MODULES; y++) {
    for (let x = 0; x < RASTER_LANE_MODULES; x++) {
      const inMarker = x >= marker.x && x < marker.x + RASTER_MARKER_MODULES &&
        y >= marker.y && y < marker.y + RASTER_MARKER_MODULES;
      if (inMarker) continue;
      if (payloadIndex >= encodedBits) filler.push(first[y * RASTER_LANE_MODULES + x]!);
      payloadIndex++;
    }
  }
  assert.ok(filler.length > 0);
  assert.deepEqual(new Set(filler), new Set([0, 1]));
});

test("logical raster produces a standard opaque RGBA fixture", () => {
  const raster = composeRasterFrame([0, 1, 2, 3].map(lanePacket), RASTER_PROFILES.H1, 7);
  const fixture = rasterToRgba(raster, 2);
  assert.deepEqual([fixture.width, fixture.height], [608, 608]);
  assert.equal(fixture.data.length, 608 * 608 * 4);
  for (let offset = 0; offset < fixture.data.length; offset += 4) {
    assert.equal(fixture.data[offset], fixture.data[offset + 1]);
    assert.equal(fixture.data[offset], fixture.data[offset + 2]);
    assert.equal(fixture.data[offset + 3], 255);
  }
});

test("phase tags expose fixed coordinates and roundtrip Gray-coded display ticks", () => {
  assert.deepEqual(RASTER_PHASE_TAGS, {
    top: { x: 148, y: 4, width: 8, height: 4 },
    bottom: { x: 148, y: 296, width: 8, height: 4 },
  });
  const raster = composeRasterFrame([0, 1, 2, 3].map(lanePacket), RASTER_PROFILES.H1, 0xd3);
  assert.equal(readRasterPhaseTag(raster, "top"), 0xd3);
  assert.equal(readRasterPhaseTag(raster, "bottom"), 0xd3);
  assert.equal(readRasterDisplayTick(raster), 0xd3);
  const top = RASTER_PHASE_TAGS.top;
  for (let bit = 0; bit < top.width; bit++) {
    const values = Array.from(
      { length: top.height },
      (_, row) => raster.modules[(top.y + row) * raster.size + top.x + bit],
    );
    assert.deepEqual(values.slice(0, 2), values.slice(2));
    assert.notEqual(values[0], values[1]);
  }
});

test("valid but mismatched top and bottom phase tags are rejected", () => {
  const packets = [0, 1, 2, 3].map(lanePacket);
  const raster = composeRasterFrame(packets, RASTER_PROFILES.H1, 0x12);
  const other = composeRasterFrame(packets, RASTER_PROFILES.H1, 0x34);
  const bottom = RASTER_PHASE_TAGS.bottom;
  for (let y = 0; y < bottom.height; y++) {
    const offset = (bottom.y + y) * raster.size + bottom.x;
    raster.modules.set(other.modules.subarray(offset, offset + bottom.width), offset);
  }
  assert.equal(readRasterPhaseTag(raster, "top"), 0x12);
  assert.equal(readRasterPhaseTag(raster, "bottom"), 0x34);
  assert.throws(() => decodeRasterFrame(raster, RASTER_PROFILES.H1), /phase tags disagree/);
});

test("reference cells have fixed horizontal-gutter layout and patterns", () => {
  assert.deepEqual(RASTER_REFERENCE_CELLS, [
    { kind: "black", x: 4, y: 148, width: 8, height: 8 },
    { kind: "white", x: 16, y: 148, width: 8, height: 8 },
    { kind: "checker", x: 28, y: 148, width: 8, height: 8 },
  ]);
  const raster = composeRasterFrame([0, 1, 2, 3].map(lanePacket), RASTER_PROFILES.H2, 0);
  assert.deepEqual(readRasterReferences(raster), [
    { kind: "black", darkModules: 64, mismatches: 0 },
    { kind: "white", darkModules: 0, mismatches: 0 },
    { kind: "checker", darkModules: 32, mismatches: 0 },
  ]);
  validateRasterReferences(raster);

  const black = RASTER_REFERENCE_CELLS[0]!;
  raster.modules[black.y * raster.size + black.x] = 0;
  assert.throws(() => validateRasterReferences(raster), /reference cell/);
  assert.throws(() => decodeRasterFrame(raster, RASTER_PROFILES.H2), /reference cell/);
});
