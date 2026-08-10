import { resampleQrRaster, type QrRaster } from "./qr-raster";
import { RASTER_GRID_MODULES } from "./raster-profile";

export const RASTER_BOOTSTRAP_QR_VERSION = 1;
export const RASTER_BOOTSTRAP_QR_MODULES = 21;
export const RASTER_BOOTSTRAP_QR_ECC = "L" as const;
export const RASTER_BOOTSTRAP_QR_MASK_PATTERN = 4;
export const RASTER_BOOTSTRAP_QR_QUIET_MODULES = 4;
export const RASTER_BOOTSTRAP_QR_SOURCE_MODULES =
  RASTER_BOOTSTRAP_QR_MODULES + RASTER_BOOTSTRAP_QR_QUIET_MODULES * 2;

export function resizeRasterBootstrapQr(raster: QrRaster): QrRaster {
  if (raster.size !== RASTER_BOOTSTRAP_QR_SOURCE_MODULES) {
    throw new RangeError(
      `Raster bootstrap QR must be ${RASTER_BOOTSTRAP_QR_SOURCE_MODULES} modules square`,
    );
  }
  return resampleQrRaster(raster, RASTER_GRID_MODULES);
}
