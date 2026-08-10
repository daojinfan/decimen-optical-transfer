import assert from "node:assert/strict";
import test from "node:test";
import {
  packRasterEnvelope,
  padRasterEnvelope,
  parseRasterEnvelope,
} from "../shared/raster-envelope.ts";
import {
  RASTER_PROFILES,
  getRasterTransportConfig,
  rasterCodecFor,
} from "../shared/raster-profile.ts";

const legacyPacket = Uint8Array.from([0, 1, 2, 253, 254, 255]);

function v2Packet(blockLen: 500 | 1000 | 1465 | 1975): Uint8Array {
  const config = getRasterTransportConfig(24, blockLen)!;
  return Uint8Array.from(
    { length: config.packetBytesPerLane },
    (_, index) => (index * 193 + blockLen) & 0xff,
  );
}

test("raster envelope v1 keeps its stable golden vector", () => {
  const envelope = packRasterEnvelope(legacyPacket, RASTER_PROFILES.H1);
  assert.equal(Buffer.from(envelope).toString("hex"), "444f010106000000000102fdfeff5d842ec9");
  const parsed = parseRasterEnvelope(envelope, RASTER_PROFILES.H1);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.flags, 0);
  assert.deepEqual(parsed.packet, legacyPacket);
});

test("raster envelope v2 uses fixed format id and exact codec length", () => {
  const config = getRasterTransportConfig(24, 500)!;
  const packet = v2Packet(500);
  const envelope = packRasterEnvelope(packet, config);
  assert.equal(Buffer.from(envelope.subarray(0, 8)).toString("hex"), "444f020108020000");
  assert.equal(Buffer.from(envelope.subarray(-4)).toString("hex"), "61e80d3d");

  const padded = padRasterEnvelope(envelope, config);
  assert.equal(padded.length, rasterCodecFor(config).dataBytes);
  const parsed = parseRasterEnvelope(padded, config);
  assert.equal(parsed.version, 2);
  assert.equal(parsed.formatId, 1);
  assert.equal(parsed.profile, config);
  assert.deepEqual(parsed.packet, packet);

  assert.throws(() => packRasterEnvelope(packet.subarray(1), config), /must be 520 bytes/);
});

test("both envelope versions reject non-zero flags while packing and parsing", () => {
  const v2 = getRasterTransportConfig(24, 500)!;
  for (const [packet, profile] of [
    [legacyPacket, RASTER_PROFILES.H1],
    [v2Packet(500), v2],
  ] as const) {
    assert.throws(() => packRasterEnvelope(packet, profile, 1), /flags/);
    const invalid = packRasterEnvelope(packet, profile);
    invalid[6] = 1;
    assert.throws(() => parseRasterEnvelope(invalid), /flags/);
  }
});

test("raster envelope rejects CRC damage", () => {
  const damaged = packRasterEnvelope(legacyPacket, RASTER_PROFILES.H1);
  damaged[9] ^= 0x80;
  assert.throws(() => parseRasterEnvelope(damaged), /CRC32/);
});

test("raster envelope validates length, version, profile or format, and reserved byte", () => {
  const truncated = packRasterEnvelope(legacyPacket, RASTER_PROFILES.H1);
  truncated[4] = legacyPacket.length + 1;
  assert.throws(() => parseRasterEnvelope(truncated), /truncated/);

  const wrongVersion = packRasterEnvelope(legacyPacket, RASTER_PROFILES.H1);
  wrongVersion[2] = 3;
  assert.throws(() => parseRasterEnvelope(wrongVersion), /version/);

  const wrongProfile = packRasterEnvelope(legacyPacket, RASTER_PROFILES.H1);
  wrongProfile[3] = 0xff;
  assert.throws(() => parseRasterEnvelope(wrongProfile), /profile/);

  const unexpectedProfile = packRasterEnvelope(legacyPacket, RASTER_PROFILES.H2);
  assert.throws(() => parseRasterEnvelope(unexpectedProfile, RASTER_PROFILES.H1), /codec/);

  const v2 = getRasterTransportConfig(24, 500)!;
  const wrongFormat = packRasterEnvelope(v2Packet(500), v2);
  wrongFormat[3] = 2;
  assert.throws(() => parseRasterEnvelope(wrongFormat), /format/);

  for (const [packet, profile] of [
    [legacyPacket, RASTER_PROFILES.H1],
    [v2Packet(500), v2],
  ] as const) {
    const reserved = packRasterEnvelope(packet, profile);
    reserved[7] = 1;
    assert.throws(() => parseRasterEnvelope(reserved), /reserved/);
  }
});

test("zero padding is accepted but non-zero envelope padding is rejected", () => {
  const padded = padRasterEnvelope(packRasterEnvelope(legacyPacket, RASTER_PROFILES.H2));
  assert.deepEqual(parseRasterEnvelope(padded).packet, legacyPacket);
  padded[padded.length - 1] = 1;
  assert.throws(() => parseRasterEnvelope(padded), /padding/);
});
