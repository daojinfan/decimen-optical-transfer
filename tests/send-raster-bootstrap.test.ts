import assert from "node:assert/strict";
import test from "node:test";
import QRCode from "qrcode";
import { packRasterBootstrap } from "../shared/raster-bootstrap.ts";
import {
  RASTER_BOOTSTRAP_QR_ECC,
  RASTER_BOOTSTRAP_QR_MASK_PATTERN,
  RASTER_BOOTSTRAP_QR_MODULES,
  RASTER_BOOTSTRAP_QR_QUIET_MODULES,
  RASTER_BOOTSTRAP_QR_SOURCE_MODULES,
  RASTER_BOOTSTRAP_QR_VERSION,
  resizeRasterBootstrapQr,
} from "../shared/raster-bootstrap-display.ts";
import { rasterizeQr, type QrRaster } from "../shared/qr-raster.ts";
import { RASTER_GRID_MODULES, RASTER_PROFILES } from "../shared/raster-profile.ts";

const WHITE = 0xffffffff;
const BLACK = 0xff000000;

function pixelAt(raster: QrRaster, x: number, y: number): number {
  return raster.pixels[y * raster.size + x]!;
}

test("bootstrap resampling maps all source edges to the full 304 square", () => {
  const pixels = new Uint32Array(
    RASTER_BOOTSTRAP_QR_SOURCE_MODULES * RASTER_BOOTSTRAP_QR_SOURCE_MODULES,
  );
  pixels.fill(WHITE);
  pixels[0] = 0xff000001;
  pixels[RASTER_BOOTSTRAP_QR_SOURCE_MODULES - 1] = 0xff000002;
  pixels[pixels.length - RASTER_BOOTSTRAP_QR_SOURCE_MODULES] = 0xff000003;
  pixels[pixels.length - 1] = 0xff000004;
  const corners: QrRaster = {
    size: RASTER_BOOTSTRAP_QR_SOURCE_MODULES,
    pixels,
  };
  const output = resizeRasterBootstrapQr(corners);

  assert.equal(output.size, 304);
  assert.equal(output.pixels.length, 304 * 304);
  assert.equal(pixelAt(output, 0, 0), corners.pixels[0]);
  assert.equal(
    pixelAt(output, 303, 0),
    corners.pixels[RASTER_BOOTSTRAP_QR_SOURCE_MODULES - 1],
  );
  assert.equal(
    pixelAt(output, 0, 303),
    corners.pixels[corners.pixels.length - RASTER_BOOTSTRAP_QR_SOURCE_MODULES],
  );
  assert.equal(pixelAt(output, 303, 303), corners.pixels[corners.pixels.length - 1]);
});

test("bootstrap quiet zone keeps the 4/(modules+8) black-frame position", () => {
  const modules = RASTER_BOOTSTRAP_QR_MODULES;
  const margin = RASTER_BOOTSTRAP_QR_QUIET_MODULES;
  const source = rasterizeQr(modules, new Uint8Array(modules * modules).fill(1), margin);
  const output = resizeRasterBootstrapQr(source);
  const sourceSize = RASTER_BOOTSTRAP_QR_SOURCE_MODULES;
  const blackStart = Math.ceil((margin * RASTER_GRID_MODULES) / sourceSize - 0.5);
  const blackEnd = Math.ceil(((margin + modules) * RASTER_GRID_MODULES) / sourceSize - 0.5);

  assert.equal(output.size, 304);
  assert.ok(Math.abs((margin * RASTER_GRID_MODULES) / sourceSize - blackStart) <= 0.5);
  assert.ok(
    Math.abs(((margin + modules) * RASTER_GRID_MODULES) / sourceSize - blackEnd) <= 0.5,
  );
  assert.equal(pixelAt(output, blackStart - 1, blackStart), WHITE);
  assert.equal(pixelAt(output, blackStart, blackStart), BLACK);
  assert.equal(pixelAt(output, blackEnd - 1, blackEnd - 1), BLACK);
  assert.equal(pixelAt(output, blackEnd, blackEnd - 1), WHITE);
  for (let offset = 0; offset < RASTER_GRID_MODULES; offset++) {
    assert.equal(pixelAt(output, offset, 0), WHITE);
    assert.equal(pixelAt(output, offset, 303), WHITE);
    assert.equal(pixelAt(output, 0, offset), WHITE);
    assert.equal(pixelAt(output, 303, offset), WHITE);
  }
});

test("bootstrap QR display contract is fixed at V1-L with mask 4", () => {
  assert.equal(RASTER_BOOTSTRAP_QR_VERSION, 1);
  assert.equal(RASTER_BOOTSTRAP_QR_MODULES, 21);
  assert.equal(RASTER_BOOTSTRAP_QR_ECC, "L");
  assert.equal(RASTER_BOOTSTRAP_QR_MASK_PATTERN, 4);
  assert.equal(RASTER_BOOTSTRAP_QR_QUIET_MODULES, 4);
  assert.equal(RASTER_BOOTSTRAP_QR_SOURCE_MODULES, 29);

  const payload = packRasterBootstrap(RASTER_PROFILES.H1, 0x1234, 0);
  const qr = QRCode.create(
    [{ data: payload, mode: "byte" } as unknown as QRCode.QRCodeSegment],
    {
      errorCorrectionLevel: RASTER_BOOTSTRAP_QR_ECC,
      version: RASTER_BOOTSTRAP_QR_VERSION,
      maskPattern: RASTER_BOOTSTRAP_QR_MASK_PATTERN,
    },
  );
  assert.equal(payload.length, 16);
  assert.equal(qr.modules.size, RASTER_BOOTSTRAP_QR_MODULES);
  assert.equal(
    rasterizeQr(qr.modules.size, qr.modules.data, RASTER_BOOTSTRAP_QR_QUIET_MODULES).size,
    RASTER_BOOTSTRAP_QR_SOURCE_MODULES,
  );
});
