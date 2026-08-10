import {
  RASTER_DATA_BYTES,
  RASTER_ENVELOPE_CRC_BYTES,
  RASTER_ENVELOPE_HEADER_BYTES,
  RASTER_FORMAT_V2,
  RASTER_FRAME_HEADER_BYTES,
  RASTER_PACKET_MAX_BYTES,
  type RasterProfile,
  getRasterTransportConfig,
  rasterCodecFor,
  rasterProfileById,
} from "./raster-profile";

const RASTER_MAGIC_0 = 0x44;
const RASTER_MAGIC_1 = 0x4f;
export const RASTER_ENVELOPE_V1_VERSION = 1;
export const RASTER_ENVELOPE_VERSION = 2;

export interface RasterEnvelope {
  readonly version: 1 | 2;
  readonly formatId: number;
  readonly profile: RasterProfile | null;
  readonly flags: number;
  readonly packet: Uint8Array;
}

const CRC32_TABLE = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++) {
    value = (value & 1) !== 0 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
  }
  return value >>> 0;
});

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ CRC32_TABLE[(crc ^ byte) & 0xff]!;
  return (crc ^ 0xffffffff) >>> 0;
}

export function packRasterEnvelope(
  packet: Uint8Array,
  profile: RasterProfile,
  flags = 0,
): Uint8Array {
  const codec = rasterCodecFor(profile);
  if (packet.length > codec.packetBytes || (profile.kind === "v2" && packet.length !== codec.packetBytes)) {
    throw new RangeError(`Raster packet must be ${codec.packetBytes} bytes for this codec.`);
  }
  if (flags !== 0) {
    throw new Error(`Raster envelope version ${codec.version} flags must be zero.`);
  }

  const out = new Uint8Array(
    RASTER_ENVELOPE_HEADER_BYTES + packet.length + RASTER_ENVELOPE_CRC_BYTES,
  );
  const view = new DataView(out.buffer);
  out[0] = RASTER_MAGIC_0;
  out[1] = RASTER_MAGIC_1;
  out[2] = codec.version;
  out[3] = codec.formatId;
  view.setUint16(4, packet.length, true);
  out[6] = flags;
  out[7] = 0;
  out.set(packet, RASTER_ENVELOPE_HEADER_BYTES);
  view.setUint32(out.length - RASTER_ENVELOPE_CRC_BYTES, crc32(out.subarray(0, -4)), true);
  return out;
}

function inferredV2Profile(packetLength: number): RasterProfile | null {
  const blockLen = packetLength - RASTER_FRAME_HEADER_BYTES;
  return getRasterTransportConfig(10, blockLen);
}

function paddedDataBytes(envelope: Uint8Array, profile?: RasterProfile): number {
  if (profile !== undefined) return rasterCodecFor(profile).dataBytes;
  if (envelope.length < RASTER_ENVELOPE_HEADER_BYTES) {
    throw new RangeError("Raster envelope is too short to infer its codec.");
  }
  if (envelope[2] === RASTER_ENVELOPE_V1_VERSION) return RASTER_DATA_BYTES;
  if (envelope[2] !== RASTER_ENVELOPE_VERSION || envelope[3] !== RASTER_FORMAT_V2.id) {
    throw new Error("Raster envelope version or format is unsupported.");
  }
  const view = new DataView(envelope.buffer, envelope.byteOffset, envelope.byteLength);
  const inferred = inferredV2Profile(view.getUint16(4, true));
  if (inferred === null) throw new Error("Raster envelope packet length is unsupported.");
  return rasterCodecFor(inferred).dataBytes;
}

export function padRasterEnvelope(envelope: Uint8Array, profile?: RasterProfile): Uint8Array {
  const dataBytes = paddedDataBytes(envelope, profile);
  if (envelope.length > dataBytes) {
    throw new RangeError(`Raster envelope exceeds ${dataBytes} codec data bytes.`);
  }
  const out = new Uint8Array(dataBytes);
  out.set(envelope);
  return out;
}

export function parseRasterEnvelope(
  bytes: Uint8Array,
  expectedProfile?: RasterProfile,
): RasterEnvelope {
  const minimumLength = RASTER_ENVELOPE_HEADER_BYTES + RASTER_ENVELOPE_CRC_BYTES;
  if (bytes.length < minimumLength || bytes.length > RASTER_DATA_BYTES) {
    throw new Error("Raster envelope length is invalid.");
  }
  if (bytes[0] !== RASTER_MAGIC_0 || bytes[1] !== RASTER_MAGIC_1) {
    throw new Error("Raster envelope magic is invalid.");
  }
  const version = bytes[2];
  if (version !== RASTER_ENVELOPE_V1_VERSION && version !== RASTER_ENVELOPE_VERSION) {
    throw new Error("Raster envelope version is unsupported.");
  }
  if (bytes[6] !== 0) throw new Error(`Raster envelope version ${version} flags must be zero.`);
  if (bytes[7] !== 0) throw new Error("Raster envelope reserved byte must be zero.");

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const packetLength = view.getUint16(4, true);
  let profile: RasterProfile | null;
  if (version === RASTER_ENVELOPE_V1_VERSION) {
    profile = rasterProfileById(bytes[3]!);
    if (profile === null || profile.kind !== "v1") {
      throw new Error("Raster envelope v1 profile is unsupported.");
    }
  } else {
    if (bytes[3] !== RASTER_FORMAT_V2.id) {
      throw new Error("Raster envelope v2 format is unsupported.");
    }
    profile = inferredV2Profile(packetLength);
    if (profile === null) throw new Error("Raster envelope v2 packet length is unsupported.");
  }

  if (expectedProfile !== undefined) {
    const expectedCodec = rasterCodecFor(expectedProfile);
    if (
      expectedCodec.version !== version ||
      expectedCodec.formatId !== bytes[3] ||
      (expectedProfile.kind === "v2" && expectedCodec.packetBytes !== packetLength)
    ) {
      throw new Error("Raster envelope codec is unexpected.");
    }
    profile = expectedProfile;
  }

  const codec = rasterCodecFor(profile);
  if (packetLength > codec.packetBytes || packetLength > RASTER_PACKET_MAX_BYTES) {
    throw new Error("Raster envelope packet length exceeds codec capacity.");
  }
  const envelopeLength = RASTER_ENVELOPE_HEADER_BYTES + packetLength + RASTER_ENVELOPE_CRC_BYTES;
  if (envelopeLength > bytes.length) throw new Error("Raster envelope packet is truncated.");
  if (bytes.length > codec.dataBytes) throw new Error("Raster envelope padding exceeds codec capacity.");
  for (let offset = envelopeLength; offset < bytes.length; offset++) {
    if (bytes[offset] !== 0) throw new Error("Raster envelope padding is not zero.");
  }

  const expectedCrc = view.getUint32(envelopeLength - RASTER_ENVELOPE_CRC_BYTES, true);
  const actualCrc = crc32(bytes.subarray(0, envelopeLength - RASTER_ENVELOPE_CRC_BYTES));
  if (actualCrc !== expectedCrc) throw new Error("Raster envelope CRC32 mismatch.");

  return {
    version,
    formatId: bytes[3]!,
    profile: version === RASTER_ENVELOPE_V1_VERSION ? profile : expectedProfile ?? null,
    flags: bytes[6]!,
    packet: bytes.slice(RASTER_ENVELOPE_HEADER_BYTES, RASTER_ENVELOPE_HEADER_BYTES + packetLength),
  };
}
