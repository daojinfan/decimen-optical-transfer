import { crc32 } from "./raster-envelope";
import {
  RASTER_FORMAT_V2,
  RASTER_GRID_MODULES,
  RASTER_PROFILES,
  type RasterBlockLength,
  type RasterCodec,
  type RasterFps,
  type RasterProfile,
  type RasterTransportConfig,
  getRasterTransportConfig,
  rasterCodecFor,
} from "./raster-profile";

const BOOTSTRAP_MAGIC_0 = 0xd1;
const BOOTSTRAP_MAGIC_1 = 0xb0;
export const RASTER_BOOTSTRAP_V1_VERSION = 1;
export const RASTER_BOOTSTRAP_VERSION = 2;
export const RASTER_BOOTSTRAP_BYTES = 16;

export interface RasterBootstrap {
  readonly version: 1 | 2;
  readonly formatId: number;
  /** Decode context retained for the existing worker handoff. */
  readonly profile: RasterProfile;
  readonly transport: RasterTransportConfig;
  readonly codec: RasterCodec;
  readonly fps: RasterFps;
  readonly blockLen: RasterBlockLength;
  readonly gridModules: typeof RASTER_GRID_MODULES;
  readonly sessionId: number;
  readonly epoch: number;
}

function validateIdentity(sessionId: number, epoch: number): void {
  if (!Number.isInteger(sessionId) || sessionId < 0 || sessionId > 0xffff) {
    throw new RangeError("Raster bootstrap session id must fit in uint16.");
  }
  if (!Number.isInteger(epoch) || epoch < 0 || epoch > 0xffffffff) {
    throw new RangeError("Raster bootstrap epoch must fit in uint32.");
  }
}

export function packRasterBootstrap(
  profile: RasterProfile,
  sessionId: number,
  epoch: number,
): Uint8Array {
  validateIdentity(sessionId, epoch);
  const out = new Uint8Array(RASTER_BOOTSTRAP_BYTES);
  const view = new DataView(out.buffer);
  out[0] = BOOTSTRAP_MAGIC_0;
  out[1] = BOOTSTRAP_MAGIC_1;
  out[2] = profile.kind === "v1" ? RASTER_BOOTSTRAP_V1_VERSION : RASTER_BOOTSTRAP_VERSION;
  if (profile.kind === "v1") {
    out[3] = profile.id;
    view.setUint16(4, RASTER_GRID_MODULES, true);
  } else {
    out[3] = profile.fps;
    view.setUint16(4, profile.blockLen, true);
  }
  view.setUint16(6, sessionId, true);
  view.setUint32(8, epoch, true);
  view.setUint32(12, crc32(out.subarray(0, 12)), true);
  return out;
}

export function parseRasterBootstrap(bytes: Uint8Array): RasterBootstrap {
  if (bytes.length !== RASTER_BOOTSTRAP_BYTES) {
    throw new Error("Raster bootstrap length is invalid.");
  }
  if (bytes[0] !== BOOTSTRAP_MAGIC_0 || bytes[1] !== BOOTSTRAP_MAGIC_1) {
    throw new Error("Raster bootstrap magic is invalid.");
  }
  const version = bytes[2];
  if (version !== RASTER_BOOTSTRAP_V1_VERSION && version !== RASTER_BOOTSTRAP_VERSION) {
    throw new Error("Raster bootstrap version is unsupported.");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(12, true) !== crc32(bytes.subarray(0, 12))) {
    throw new Error("Raster bootstrap CRC32 mismatch.");
  }

  let profile: RasterProfile;
  let transport: RasterTransportConfig | null;
  if (version === RASTER_BOOTSTRAP_V1_VERSION) {
    if (view.getUint16(4, true) !== RASTER_GRID_MODULES) {
      throw new Error("Raster bootstrap v1 grid size is unsupported.");
    }
    if (bytes[3] === RASTER_PROFILES.H1.id) profile = RASTER_PROFILES.H1;
    else if (bytes[3] === RASTER_PROFILES.H2.id) profile = RASTER_PROFILES.H2;
    else throw new Error("Raster bootstrap v1 profile is unsupported.");
    transport = getRasterTransportConfig(profile.fps, profile.blockLen);
  } else {
    transport = getRasterTransportConfig(bytes[3]!, view.getUint16(4, true));
    if (transport === null) throw new Error("Raster bootstrap v2 transport setting is unsupported.");
    profile = transport;
  }
  if (transport === null) throw new Error("Raster bootstrap transport mapping is missing.");

  return {
    version,
    formatId: version === RASTER_BOOTSTRAP_VERSION ? RASTER_FORMAT_V2.id : profile.id,
    profile,
    transport,
    codec: rasterCodecFor(profile),
    fps: transport.fps,
    blockLen: transport.blockLen,
    gridModules: RASTER_GRID_MODULES,
    sessionId: view.getUint16(6, true),
    epoch: view.getUint32(8, true),
  };
}
