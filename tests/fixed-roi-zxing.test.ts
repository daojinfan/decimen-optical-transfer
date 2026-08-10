import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import QRCode from "qrcode";
import { prepareZXingModule, readBarcodes } from "zxing-wasm/reader";
import { FixedRoiController } from "../shared/fixed-roi.ts";
import { composeQrGrid, createSequentialBatch, scaleQrRaster } from "../shared/qr-grid.ts";
import { rasterizeQr, type QrRaster } from "../shared/qr-raster.ts";
import { packFrame, parseFrame, streamIdentity, type FrameHeader } from "../shared/protocol.ts";

const require = createRequire(import.meta.url);
const wasmPath = require.resolve("zxing-wasm/reader/zxing_reader.wasm");
await prepareZXingModule({ overrides: { wasmBinary: readFileSync(wasmPath) }, fireImmediately: true });

function imageData(raster: QrRaster): ImageData {
  return {
    data: new Uint8ClampedArray(raster.pixels.buffer),
    width: raster.size,
    height: raster.size,
    colorSpace: "srgb",
  } as ImageData;
}

function crop(raster: QrRaster, x: number, y: number, width: number, height: number): ImageData {
  const pixels = new Uint32Array(width * height);
  for (let row = 0; row < height; row++) {
    const start = (y + row) * raster.size + x;
    pixels.set(raster.pixels.subarray(start, start + width), row * width);
  }
  return {
    data: new Uint8ClampedArray(pixels.buffer),
    width,
    height,
    colorSpace: "srgb",
  } as ImageData;
}

test("ZXing positions produce four independently decodable ROI crops", async () => {
  const blockLen = 480;
  const base: FrameHeader = {
    sessionId: 0xdec1,
    seq: 0,
    k: 64,
    blockLen,
    totalLen: blockLen * 64,
    payloadFnv: 0x12345678,
  };
  const batch = createSequentialBatch(0, 4, (seq) => {
    const block = Uint8Array.from({ length: blockLen }, (_, index) => (seq * 31 + index) & 0xff);
    const frame = packFrame({ ...base, seq }, block);
    const qr = QRCode.create(
      [{ data: frame, mode: "byte" } as unknown as QRCode.QRCodeSegment],
      { errorCorrectionLevel: "L", maskPattern: 4 },
    );
    return rasterizeQr(qr.modules.size, qr.modules.data, 4);
  });
  const grid = scaleQrRaster(composeQrGrid(batch.items.map(({ value }) => value)), 4);
  const full = await readBarcodes(imageData(grid), {
    formats: ["QRCode"],
    maxNumberOfSymbols: 4,
  });
  const located = full.flatMap((result) => {
    const parsed = result.isValid ? parseFrame(result.bytes) : null;
    return parsed
      ? [{ identity: streamIdentity(parsed.header), position: result.position }]
      : [];
  });
  assert.equal(located.length, 4);

  const controller = new FixedRoiController(2);
  controller.observeFull(located, grid.size, grid.size, 0);
  assert.equal(controller.observeFull(located, grid.size, grid.size, 1), true);
  const regions = controller.nextRegions(4, grid.size, grid.size);
  const decoded: number[] = [];
  for (const region of regions) {
    const results = await readBarcodes(crop(grid, region.x, region.y, region.w, region.h), {
      formats: ["QRCode"],
      maxNumberOfSymbols: 1,
    });
    for (const result of results) {
      const parsed = result.isValid ? parseFrame(result.bytes) : null;
      if (parsed) decoded.push(parsed.header.seq);
    }
  }
  assert.deepEqual(decoded.sort((a, b) => a - b), [0, 1, 2, 3]);
});
