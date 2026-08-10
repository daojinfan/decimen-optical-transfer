import assert from "node:assert/strict";
import test from "node:test";
import {
  composeRasterFrame,
  RASTER_PHASE_TAGS,
  RASTER_REFERENCE_CELLS,
  type LogicalRaster,
} from "../shared/raster-grid.ts";
import { packRasterBootstrap, parseRasterBootstrap } from "../shared/raster-bootstrap.ts";
import { encodeRasterEcc } from "../shared/raster-ecc.ts";
import { packRasterEnvelope, padRasterEnvelope } from "../shared/raster-envelope.ts";
import { RasterLockController } from "../shared/raster-lock.ts";
import {
  RASTER_CENTER_GAP_MODULES,
  RASTER_EDGE_MARGIN_MODULES,
  RASTER_ENCODED_BYTES,
  RASTER_LANE_MODULES,
  RASTER_MARKER_MODULES,
  RASTER_PROFILES,
} from "../shared/raster-profile.ts";
import { decodeSampledRaster } from "../receive/raster-worker.ts";
import { parseRasterPackets } from "../receive/raster-receive.ts";
import { packFrame } from "../shared/protocol.ts";

const packets = [0, 1, 2, 3].map((lane) => Uint8Array.from({ length: 500 }, (_, i) => (lane * 53 + i * 97) & 0xff));
const quad = {
  topLeft: { x: 10, y: 10 }, topRight: { x: 610, y: 10 },
  bottomLeft: { x: 10, y: 610 }, bottomRight: { x: 610, y: 610 },
};

test("phase disagreement and reference corruption reject the whole camera frame", () => {
  const phase = composeRasterFrame(packets, RASTER_PROFILES.H1, 0x12);
  const other = composeRasterFrame(packets, RASTER_PROFILES.H1, 0x34);
  const bottom = RASTER_PHASE_TAGS.bottom;
  for (let y = 0; y < bottom.height; y++) {
    const offset = (bottom.y + y) * phase.size + bottom.x;
    phase.modules.set(other.modules.subarray(offset, offset + bottom.width), offset);
  }
  const phaseResult = decodeSampledRaster(phase, RASTER_PROFILES.H1);
  assert.equal(phaseResult.phaseRejected, 1);
  assert.equal(phaseResult.packets.length, 0);

  const reference = composeRasterFrame(packets, RASTER_PROFILES.H1, 1);
  const black = RASTER_REFERENCE_CELLS[0]!;
  reference.modules[black.y * reference.size + black.x] ^= 1;
  const referenceResult = decodeSampledRaster(reference, RASTER_PROFILES.H1);
  assert.equal(referenceResult.referenceRejected, 1);
  assert.equal(referenceResult.packets.length, 0);
});

test("RS and envelope CRC failures erase only the damaged lane", () => {
  const rs = composeRasterFrame(packets, RASTER_PROFILES.H1, 7);
  for (let symbol = 0; symbol < 17; symbol++) flipLaneDataBit(rs, 0, symbol * 9 * 8);
  const rsResult = decodeSampledRaster(rs, RASTER_PROFILES.H1);
  assert.equal(rsResult.laneSuccess, 3);
  assert.equal(rsResult.rsRejected, 1);
  assert.deepEqual(rsResult.packets, packets.slice(1));

  const crc = composeRasterFrame(packets, RASTER_PROFILES.H1, 8);
  const invalidEnvelope = padRasterEnvelope(packRasterEnvelope(packets[0]!, RASTER_PROFILES.H1));
  invalidEnvelope[8 + packets[0]!.length] ^= 1;
  replaceLaneEncoded(crc, 0, encodeRasterEcc(invalidEnvelope, RASTER_PROFILES.H1, 0));
  const crcResult = decodeSampledRaster(crc, RASTER_PROFILES.H1);
  assert.equal(crcResult.laneSuccess, 3);
  assert.equal(crcResult.envelopeRejected, 1);
  assert.deepEqual(crcResult.packets, packets.slice(1));
});

test("only packets accepted by parseFrame cross into the LT decoder path", () => {
  const valid = packFrame(
    { sessionId: 7, seq: 3, k: 2, blockLen: 4, totalLen: 8, payloadFnv: 123 },
    Uint8Array.of(1, 2, 3, 4),
  );
  const invalid = Uint8Array.of(1, 2, 3, 4);
  const parsed = parseRasterPackets([invalid, valid]);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0]!.header.seq, 3);
  assert.deepEqual(parsed[0]!.block, Uint8Array.of(1, 2, 3, 4));
});

test("bounded failures recover and a new bootstrap relocks within three seconds", () => {
  const lock = new RasterLockController({ failureThreshold: 3, staleAfterMs: 5_000, recoveryTimeoutMs: 3_000 });
  const first = parseRasterBootstrap(packRasterBootstrap(RASTER_PROFILES.H1, 7, 10));
  lock.observeBootstrap(first, quad, 0);
  lock.observeRasterFailure("phase", 100);
  lock.observeRasterFailure("locator", 150);
  assert.equal(lock.state, "RASTER_LOCKED");
  lock.observeRasterFailure("locator", 200);
  assert.equal(lock.state, "RASTER_RECOVERING");
  assert.equal(lock.tick(2_900), "RASTER_RECOVERING");
  const next = parseRasterBootstrap(packRasterBootstrap(RASTER_PROFILES.H2, 7, 11));
  lock.observeBootstrap(next, quad, 2_950);
  assert.equal(lock.state, "RASTER_LOCKED");
  assert.equal(lock.snapshot.profileName, "H2");
  assert.equal(lock.snapshot.relockCount, 1);
  lock.reset();
  assert.equal(lock.state, "QR_ACQUIRE");
});

function laneOrigin(lane: number) {
  const pitch = RASTER_LANE_MODULES + RASTER_CENTER_GAP_MODULES;
  return { x: RASTER_EDGE_MARGIN_MODULES + (lane & 1) * pitch, y: RASTER_EDGE_MARGIN_MODULES + (lane >>> 1) * pitch };
}

function markerOrigin(lane: number) {
  return { x: lane & 1 ? RASTER_LANE_MODULES - RASTER_MARKER_MODULES : 0, y: lane & 2 ? RASTER_LANE_MODULES - RASTER_MARKER_MODULES : 0 };
}

function isMarker(x: number, y: number, lane: number) {
  const marker = markerOrigin(lane);
  return x >= marker.x && x < marker.x + RASTER_MARKER_MODULES && y >= marker.y && y < marker.y + RASTER_MARKER_MODULES;
}

function flipLaneDataBit(raster: LogicalRaster, lane: number, targetBit: number) {
  const origin = laneOrigin(lane);
  let bit = 0;
  for (let y = 0; y < RASTER_LANE_MODULES; y++) for (let x = 0; x < RASTER_LANE_MODULES; x++) {
    if (isMarker(x, y, lane)) continue;
    if (bit++ !== targetBit) continue;
    raster.modules[(origin.y + y) * raster.size + origin.x + x] ^= 1;
    return;
  }
  throw new Error("test bit is outside lane");
}

function replaceLaneEncoded(raster: LogicalRaster, lane: number, encoded: Uint8Array) {
  assert.equal(encoded.length, RASTER_ENCODED_BYTES);
  const origin = laneOrigin(lane);
  let bit = 0;
  for (let y = 0; y < RASTER_LANE_MODULES; y++) for (let x = 0; x < RASTER_LANE_MODULES; x++) {
    if (isMarker(x, y, lane) || bit >= encoded.length * 8) continue;
    raster.modules[(origin.y + y) * raster.size + origin.x + x] = (encoded[bit >>> 3]! >>> (7 - (bit & 7))) & 1;
    bit++;
  }
  assert.equal(bit, encoded.length * 8);
}
