import assert from "node:assert/strict";
import test from "node:test";
import {
  applyRasterMask,
  decodeRasterEcc,
  deinterleaveRasterCodewords,
  encodeRasterEcc,
  interleaveRasterCodewords,
} from "../shared/raster-ecc.ts";
import { parseRasterEnvelope, packRasterEnvelope, padRasterEnvelope } from "../shared/raster-envelope.ts";
import {
  RASTER_BLOCK_LENGTH_OPTIONS,
  RASTER_DATA_BYTES,
  RASTER_ENCODED_BYTES,
  RASTER_PROFILES,
  RASTER_RS_CODEWORDS,
  getRasterTransportConfig,
  rasterCodecFor,
} from "../shared/raster-profile.ts";

function deterministicBytes(length: number): Uint8Array {
  return Uint8Array.from({ length }, (_, index) => (index * 149 + (index >>> 3) + 37) & 0xff);
}

test("fixed raster mask is deterministic and reversible", () => {
  const input = deterministicBytes(1024);
  const masked = applyRasterMask(input, RASTER_PROFILES.H1, 0);
  assert.notDeepEqual(masked, input);
  assert.deepEqual(applyRasterMask(masked, RASTER_PROFILES.H1, 0), input);
  assert.deepEqual(applyRasterMask(input, RASTER_PROFILES.H1, 0), masked);
});

test("raster interleave and deinterleave support every approved RS group count", () => {
  for (const blockLen of RASTER_BLOCK_LENGTH_OPTIONS) {
    const codec = rasterCodecFor(getRasterTransportConfig(10, blockLen)!);
    const input = deterministicBytes(codec.encodedBytes);
    assert.deepEqual(deinterleaveRasterCodewords(interleaveRasterCodewords(input)), input);
  }
  const legacy = deterministicBytes(RASTER_ENCODED_BYTES);
  assert.deepEqual(deinterleaveRasterCodewords(interleaveRasterCodewords(legacy)), legacy);
});

test("v2 format and lane derive distinct reversible masks", () => {
  const small = getRasterTransportConfig(10, 500)!;
  const otherTransport = getRasterTransportConfig(60, 500)!;
  const legacy = RASTER_PROFILES.H1;
  const data = deterministicBytes(rasterCodecFor(small).dataBytes);

  const laneVariants = Array.from({ length: small.lanes }, (_, lane) =>
    Buffer.from(applyRasterMask(data, small, lane)).toString("hex"),
  );
  assert.equal(new Set(laneVariants).size, small.lanes);
  assert.deepEqual(applyRasterMask(data, small, 0), applyRasterMask(data, otherTransport, 0));
  assert.notDeepEqual(applyRasterMask(data, small, 0), applyRasterMask(data, legacy, 0));

  for (let lane = 0; lane < small.lanes; lane++) {
    const encoded = encodeRasterEcc(data, small, lane);
    assert.deepEqual(decodeRasterEcc(encoded, otherTransport, lane), data);
  }
});

test("legacy profiles and lanes keep distinct reversible encoded patterns", () => {
  const data = deterministicBytes(RASTER_DATA_BYTES);
  const variants = [RASTER_PROFILES.H1, RASTER_PROFILES.H2].flatMap((profile) =>
    Array.from({ length: profile.lanes }, (_, lane) => {
      const encoded = encodeRasterEcc(data, profile, lane);
      assert.deepEqual(decodeRasterEcc(encoded, profile, lane), data);
      return Buffer.from(encoded).toString("hex");
    }),
  );
  assert.equal(new Set(variants).size, variants.length);
});

test("RS(255,223) roundtrips and corrects 16 byte errors in every selected codeword", () => {
  for (const blockLen of RASTER_BLOCK_LENGTH_OPTIONS) {
    const config = getRasterTransportConfig(24, blockLen)!;
    const codec = rasterCodecFor(config);
    const data = deterministicBytes(codec.dataBytes);
    const encoded = encodeRasterEcc(data, config, 2);
    assert.deepEqual(decodeRasterEcc(encoded, config, 2), data);

    const damaged = encoded.slice();
    for (let symbol = 0; symbol < 16; symbol++) {
      for (let word = 0; word < codec.rsCodewords; word++) {
        const offset = symbol * codec.rsCodewords + word;
        damaged[offset] ^= ((symbol + word + 1) * 17) & 0xff || 1;
      }
    }
    assert.deepEqual(decodeRasterEcc(damaged, config, 2), data);
  }
});

test("legacy nine-codeword RS correction remains compatible", () => {
  const data = deterministicBytes(RASTER_DATA_BYTES);
  const encoded = encodeRasterEcc(data, RASTER_PROFILES.H1, 2);
  const damaged = encoded.slice();
  for (let symbol = 0; symbol < 16; symbol++) {
    for (let word = 0; word < RASTER_RS_CODEWORDS; word++) {
      damaged[symbol * RASTER_RS_CODEWORDS + word] ^= 1 + symbol + word;
    }
  }
  assert.deepEqual(decodeRasterEcc(damaged, RASTER_PROFILES.H1, 2), data);
});

test("damage beyond one codeword's correction budget is rejected by RS or CRC", () => {
  const config = getRasterTransportConfig(24, 500)!;
  const packet = deterministicBytes(config.packetBytesPerLane);
  const data = padRasterEnvelope(packRasterEnvelope(packet, config), config);
  const damaged = encodeRasterEcc(data, config, 0);
  const words = rasterCodecFor(config).rsCodewords;
  for (let symbol = 0; symbol < 17; symbol++) {
    damaged[symbol * words] ^= (symbol * 29 + 1) & 0xff;
  }

  assert.throws(() =>
    parseRasterEnvelope(decodeRasterEcc(damaged, config, 0), config),
  );
});
