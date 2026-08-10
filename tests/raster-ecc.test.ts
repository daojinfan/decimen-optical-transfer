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
  RASTER_DATA_BYTES,
  RASTER_ENCODED_BYTES,
  RASTER_PROFILES,
  RASTER_RS_CODEWORDS,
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

test("raster interleave and deinterleave are exact inverses", () => {
  const input = deterministicBytes(RASTER_ENCODED_BYTES);
  assert.deepEqual(deinterleaveRasterCodewords(interleaveRasterCodewords(input)), input);
});

test("profile and lane derive distinct reversible encoded patterns", () => {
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

test("RS(255,223) roundtrips and corrects 16 byte errors in every codeword", () => {
  const data = deterministicBytes(RASTER_DATA_BYTES);
  const encoded = encodeRasterEcc(data, RASTER_PROFILES.H1, 2);
  assert.deepEqual(decodeRasterEcc(encoded, RASTER_PROFILES.H1, 2), data);

  const damaged = encoded.slice();
  for (let symbol = 0; symbol < 16; symbol++) {
    for (let word = 0; word < RASTER_RS_CODEWORDS; word++) {
      const offset = symbol * RASTER_RS_CODEWORDS + word;
      damaged[offset] ^= ((symbol + word + 1) * 17) & 0xff || 1;
    }
  }
  assert.deepEqual(decodeRasterEcc(damaged, RASTER_PROFILES.H1, 2), data);
});

test("damage beyond one codeword's correction budget is rejected by RS or CRC", () => {
  const packet = deterministicBytes(500);
  const data = padRasterEnvelope(packRasterEnvelope(packet, RASTER_PROFILES.H1));
  const damaged = encodeRasterEcc(data, RASTER_PROFILES.H1, 0);
  for (let symbol = 0; symbol < 17; symbol++) {
    damaged[symbol * RASTER_RS_CODEWORDS] ^= (symbol * 29 + 1) & 0xff;
  }

  assert.throws(() =>
    parseRasterEnvelope(
      decodeRasterEcc(damaged, RASTER_PROFILES.H1, 0),
      RASTER_PROFILES.H1,
    ),
  );
});
