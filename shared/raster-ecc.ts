import GenericGFImport from "@zxing/library/cjs/core/common/reedsolomon/GenericGF.js";
import ReedSolomonDecoderImport from "@zxing/library/cjs/core/common/reedsolomon/ReedSolomonDecoder.js";
import ReedSolomonEncoderImport from "@zxing/library/cjs/core/common/reedsolomon/ReedSolomonEncoder.js";
import {
  RASTER_FORMAT_V2,
  RASTER_LANE_COUNT,
  RASTER_RS_CODEWORD_BYTES,
  RASTER_RS_DATA_BYTES,
  RASTER_RS_ECC_BYTES,
  type RasterProfile,
  type RasterRsCodewords,
  rasterCodecFor,
} from "./raster-profile";

// ZXing publishes these focused CommonJS subpaths alongside declarations. The
// wrapper shape differs between native Node ESM and browser bundlers, so unwrap
// it once while keeping the browser dependency graph limited to the RS core.
function cjsDefault<T>(value: T): T {
  return (value as T & { default?: T }).default ?? value;
}

const GenericGF = cjsDefault(GenericGFImport);
const ReedSolomonEncoder = cjsDefault(ReedSolomonEncoderImport);
const ReedSolomonDecoder = cjsDefault(ReedSolomonDecoderImport);
const field = GenericGF.QR_CODE_FIELD_256;
const encoder = new ReedSolomonEncoder(field);
const decoder = new ReedSolomonDecoder(field);
const MASK_SEED = 0x6d2b79f5;

function maskSeed(profile: RasterProfile, laneIndex: number): number {
  if (!Number.isInteger(laneIndex) || laneIndex < 0 || laneIndex >= RASTER_LANE_COUNT) {
    throw new RangeError("Raster mask lane index is invalid.");
  }
  const formatKey = profile.kind === "v1"
    ? profile.id
    : Math.imul(RASTER_FORMAT_V2.version, 0x27d4eb2d) ^ RASTER_FORMAT_V2.id;
  return (
    MASK_SEED ^
    Math.imul(formatKey, 0x9e3779b1) ^
    Math.imul(laneIndex + 1, 0x85ebca6b)
  ) >>> 0;
}

export function applyRasterMask(
  bytes: Uint8Array,
  profile: RasterProfile,
  laneIndex: number,
): Uint8Array {
  const out = new Uint8Array(bytes.length);
  let state = maskSeed(profile, laneIndex);
  for (let index = 0; index < bytes.length; index++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    out[index] = bytes[index]! ^ (state >>> 24);
  }
  return out;
}

function codewordCount(length: number): RasterRsCodewords {
  const count = length / RASTER_RS_CODEWORD_BYTES;
  if (count !== 3 && count !== 5 && count !== 7 && count !== 9) {
    throw new RangeError("Raster ECC bytes must contain 3, 5, 7, or 9 codewords.");
  }
  return count;
}

export function interleaveRasterCodewords(codewords: Uint8Array): Uint8Array {
  const count = codewordCount(codewords.length);
  const out = new Uint8Array(codewords.length);
  for (let symbol = 0; symbol < RASTER_RS_CODEWORD_BYTES; symbol++) {
    for (let word = 0; word < count; word++) {
      out[symbol * count + word] =
        codewords[word * RASTER_RS_CODEWORD_BYTES + symbol]!;
    }
  }
  return out;
}

export function deinterleaveRasterCodewords(interleaved: Uint8Array): Uint8Array {
  const count = codewordCount(interleaved.length);
  const out = new Uint8Array(interleaved.length);
  for (let symbol = 0; symbol < RASTER_RS_CODEWORD_BYTES; symbol++) {
    for (let word = 0; word < count; word++) {
      out[word * RASTER_RS_CODEWORD_BYTES + symbol] =
        interleaved[symbol * count + word]!;
    }
  }
  return out;
}

export function encodeRasterEcc(
  data: Uint8Array,
  profile: RasterProfile,
  laneIndex: number,
): Uint8Array {
  const codec = rasterCodecFor(profile);
  if (data.length !== codec.dataBytes) {
    throw new RangeError(`Expected ${codec.dataBytes} raster data bytes.`);
  }
  const masked = applyRasterMask(data, profile, laneIndex);
  const codewords = new Uint8Array(codec.encodedBytes);
  for (let word = 0; word < codec.rsCodewords; word++) {
    const encoded = new Int32Array(RASTER_RS_CODEWORD_BYTES);
    const dataOffset = word * RASTER_RS_DATA_BYTES;
    for (let index = 0; index < RASTER_RS_DATA_BYTES; index++) {
      encoded[index] = masked[dataOffset + index]!;
    }
    encoder.encode(encoded, RASTER_RS_ECC_BYTES);
    codewords.set(encoded, word * RASTER_RS_CODEWORD_BYTES);
  }
  return interleaveRasterCodewords(codewords);
}

export function decodeRasterEcc(
  interleaved: Uint8Array,
  profile: RasterProfile,
  laneIndex: number,
): Uint8Array {
  const codec = rasterCodecFor(profile);
  if (interleaved.length !== codec.encodedBytes) {
    throw new RangeError(`Expected ${codec.encodedBytes} interleaved bytes.`);
  }
  const codewords = deinterleaveRasterCodewords(interleaved);
  const masked = new Uint8Array(codec.dataBytes);
  for (let word = 0; word < codec.rsCodewords; word++) {
    const offset = word * RASTER_RS_CODEWORD_BYTES;
    const received = Int32Array.from(codewords.subarray(offset, offset + RASTER_RS_CODEWORD_BYTES));
    try {
      const corrected = decoder.decodeWithECCount(received, RASTER_RS_ECC_BYTES);
      if (corrected > RASTER_RS_ECC_BYTES / 2) {
        throw new Error("Raster Reed-Solomon correction exceeded its error budget.");
      }
    } catch (cause) {
      throw new Error("Raster Reed-Solomon decode failed.", { cause });
    }
    for (let index = 0; index < RASTER_RS_DATA_BYTES; index++) {
      masked[word * RASTER_RS_DATA_BYTES + index] = received[index]!;
    }
  }
  return applyRasterMask(masked, profile, laneIndex);
}
