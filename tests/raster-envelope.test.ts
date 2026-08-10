import assert from "node:assert/strict";
import test from "node:test";
import {
  packRasterEnvelope,
  padRasterEnvelope,
  parseRasterEnvelope,
} from "../shared/raster-envelope.ts";
import { RASTER_PROFILES } from "../shared/raster-profile.ts";

const packet = Uint8Array.from([0, 1, 2, 253, 254, 255]);

test("raster envelope has a stable golden vector", () => {
  const envelope = packRasterEnvelope(packet, RASTER_PROFILES.H1, 0xa5);
  assert.equal(Buffer.from(envelope).toString("hex"), "d15201010600a500000102fdfefff216cab9");
  const parsed = parseRasterEnvelope(envelope, RASTER_PROFILES.H1);
  assert.equal(parsed.flags, 0xa5);
  assert.deepEqual(parsed.packet, packet);
});

test("raster envelope rejects CRC damage", () => {
  const damaged = packRasterEnvelope(packet, RASTER_PROFILES.H1);
  damaged[9] ^= 0x80;
  assert.throws(() => parseRasterEnvelope(damaged), /CRC32/);
});

test("raster envelope validates length, version, profile, and reserved byte", () => {
  const truncated = packRasterEnvelope(packet, RASTER_PROFILES.H1);
  truncated[4] = packet.length + 1;
  assert.throws(() => parseRasterEnvelope(truncated), /truncated/);

  const wrongVersion = packRasterEnvelope(packet, RASTER_PROFILES.H1);
  wrongVersion[2]++;
  assert.throws(() => parseRasterEnvelope(wrongVersion), /version/);

  const wrongProfile = packRasterEnvelope(packet, RASTER_PROFILES.H1);
  wrongProfile[3] = 0xff;
  assert.throws(() => parseRasterEnvelope(wrongProfile), /profile/);

  const unexpectedProfile = packRasterEnvelope(packet, RASTER_PROFILES.H2);
  assert.throws(() => parseRasterEnvelope(unexpectedProfile, RASTER_PROFILES.H1), /profile/);

  const reserved = packRasterEnvelope(packet, RASTER_PROFILES.H1);
  reserved[7] = 1;
  assert.throws(() => parseRasterEnvelope(reserved), /reserved/);
});

test("zero padding is accepted but non-zero envelope padding is rejected", () => {
  const padded = padRasterEnvelope(packRasterEnvelope(packet, RASTER_PROFILES.H2));
  assert.deepEqual(parseRasterEnvelope(padded).packet, packet);
  padded[padded.length - 1] = 1;
  assert.throws(() => parseRasterEnvelope(padded), /padding/);
});
