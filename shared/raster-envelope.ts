import {
  RASTER_DATA_BYTES,
  RASTER_ENVELOPE_CRC_BYTES,
  RASTER_ENVELOPE_HEADER_BYTES,
  RASTER_PACKET_MAX_BYTES,
  type RasterProfile,
  rasterProfileById,
} from "./raster-profile";

const RASTER_MAGIC_0 = 0x44;
const RASTER_MAGIC_1 = 0x4f;
export const RASTER_ENVELOPE_VERSION = 1;

export interface RasterEnvelope {
  readonly profile: RasterProfile;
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
  if (packet.length > RASTER_PACKET_MAX_BYTES) {
    throw new RangeError(`Raster packet exceeds ${RASTER_PACKET_MAX_BYTES} bytes.`);
  }
  if (flags !== 0) {
    throw new Error("Raster envelope version 1 flags must be zero.");
  }

  const out = new Uint8Array(
    RASTER_ENVELOPE_HEADER_BYTES + packet.length + RASTER_ENVELOPE_CRC_BYTES,
  );
  const view = new DataView(out.buffer);
  out[0] = RASTER_MAGIC_0;
  out[1] = RASTER_MAGIC_1;
  out[2] = RASTER_ENVELOPE_VERSION;
  out[3] = profile.id;
  view.setUint16(4, packet.length, true);
  out[6] = flags;
  out[7] = 0;
  out.set(packet, RASTER_ENVELOPE_HEADER_BYTES);
  view.setUint32(out.length - RASTER_ENVELOPE_CRC_BYTES, crc32(out.subarray(0, -4)), true);
  return out;
}

export function padRasterEnvelope(envelope: Uint8Array): Uint8Array {
  if (envelope.length > RASTER_DATA_BYTES) {
    throw new RangeError(`Raster envelope exceeds ${RASTER_DATA_BYTES} data bytes.`);
  }
  const out = new Uint8Array(RASTER_DATA_BYTES);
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
  if (bytes[2] !== RASTER_ENVELOPE_VERSION) {
    throw new Error("Raster envelope version is unsupported.");
  }
  const profile = rasterProfileById(bytes[3]!);
  if (profile === null || (expectedProfile !== undefined && profile.id !== expectedProfile.id)) {
    throw new Error("Raster envelope profile is unsupported or unexpected.");
  }
  if (bytes[6] !== 0) throw new Error("Raster envelope version 1 flags must be zero.");
  if (bytes[7] !== 0) throw new Error("Raster envelope reserved byte must be zero.");

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const packetLength = view.getUint16(4, true);
  if (packetLength > RASTER_PACKET_MAX_BYTES) {
    throw new Error("Raster envelope packet length exceeds profile capacity.");
  }
  const envelopeLength = RASTER_ENVELOPE_HEADER_BYTES + packetLength + RASTER_ENVELOPE_CRC_BYTES;
  if (envelopeLength > bytes.length) throw new Error("Raster envelope packet is truncated.");
  for (let offset = envelopeLength; offset < bytes.length; offset++) {
    if (bytes[offset] !== 0) throw new Error("Raster envelope padding is not zero.");
  }

  const expectedCrc = view.getUint32(envelopeLength - RASTER_ENVELOPE_CRC_BYTES, true);
  const actualCrc = crc32(bytes.subarray(0, envelopeLength - RASTER_ENVELOPE_CRC_BYTES));
  if (actualCrc !== expectedCrc) throw new Error("Raster envelope CRC32 mismatch.");

  return {
    profile,
    flags: bytes[6]!,
    packet: bytes.slice(RASTER_ENVELOPE_HEADER_BYTES, RASTER_ENVELOPE_HEADER_BYTES + packetLength),
  };
}
