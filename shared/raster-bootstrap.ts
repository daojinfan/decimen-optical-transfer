import { crc32 } from "./raster-envelope";
import {
  RASTER_GRID_MODULES,
  type RasterProfile,
  rasterProfileById,
} from "./raster-profile";

const BOOTSTRAP_MAGIC_0 = 0xd1;
const BOOTSTRAP_MAGIC_1 = 0xb0;
export const RASTER_BOOTSTRAP_VERSION = 1;
export const RASTER_BOOTSTRAP_BYTES = 16;

export interface RasterBootstrap {
  readonly profile: RasterProfile;
  readonly gridModules: number;
  readonly sessionId: number;
  readonly epoch: number;
}

export function packRasterBootstrap(
  profile: RasterProfile,
  sessionId: number,
  epoch: number,
): Uint8Array {
  if (!Number.isInteger(sessionId) || sessionId < 0 || sessionId > 0xffff) {
    throw new RangeError("Raster bootstrap session id must fit in uint16.");
  }
  if (!Number.isInteger(epoch) || epoch < 0 || epoch > 0xffffffff) {
    throw new RangeError("Raster bootstrap epoch must fit in uint32.");
  }
  const out = new Uint8Array(RASTER_BOOTSTRAP_BYTES);
  const view = new DataView(out.buffer);
  out[0] = BOOTSTRAP_MAGIC_0;
  out[1] = BOOTSTRAP_MAGIC_1;
  out[2] = RASTER_BOOTSTRAP_VERSION;
  out[3] = profile.id;
  view.setUint16(4, RASTER_GRID_MODULES, true);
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
  if (bytes[2] !== RASTER_BOOTSTRAP_VERSION) {
    throw new Error("Raster bootstrap version is unsupported.");
  }
  const profile = rasterProfileById(bytes[3]!);
  if (profile === null) throw new Error("Raster bootstrap profile is unsupported.");

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const gridModules = view.getUint16(4, true);
  if (gridModules !== RASTER_GRID_MODULES) {
    throw new Error("Raster bootstrap grid size is unsupported.");
  }
  if (view.getUint32(12, true) !== crc32(bytes.subarray(0, 12))) {
    throw new Error("Raster bootstrap CRC32 mismatch.");
  }
  return {
    profile,
    gridModules,
    sessionId: view.getUint16(6, true),
    epoch: view.getUint32(8, true),
  };
}
