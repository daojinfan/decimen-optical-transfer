import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";
import { readFileSync } from "node:fs";
import QRCode from "qrcode";
import { prepareZXingModule, readBarcodes } from "zxing-wasm/reader";
import { blockLength } from "../shared/frame-capacity";
import { composeQrGrid, createSequentialBatch, scaleQrRaster } from "../shared/qr-grid";
import { rasterizeQr } from "../shared/qr-raster";
import { packFrame, parseFrame, type FrameHeader } from "../shared/protocol";

const QUIET_ZONE = 4;
const MODULE_SCALE = 4;
const REPEATS = 5;
const PROFILES = [
  { name: "M1", frameBytes: 500, fps: 10 },
  { name: "M2", frameBytes: 1000, fps: 15 },
  { name: "M3", frameBytes: 1465, fps: 20 },
] as const;

interface Sample {
  name: string;
  frameBytes: number;
  fps: number;
  version: number;
  imagePx: number;
  decoded: number;
  seqs: string;
  medianMs: number;
  payloadBytesPerSecond: number;
  versusBestSingle: number;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

function imageData(raster: ReturnType<typeof scaleQrRaster>): ImageData {
  return {
    data: new Uint8ClampedArray(raster.pixels.buffer),
    width: raster.size,
    height: raster.size,
    colorSpace: "srgb",
  } as ImageData;
}

function makeProfileGrid(frameBytes: number) {
  const blockLen = blockLength(frameBytes);
  const header: FrameHeader = {
    sessionId: 0xdec1,
    seq: 0,
    k: 64,
    blockLen,
    totalLen: blockLen * 64,
    payloadFnv: 0x12345678,
  };
  let version = 0;
  const batch = createSequentialBatch(0, 4, (seq) => {
    const block = Uint8Array.from({ length: blockLen }, (_, index) => (seq * 31 + index) & 0xff);
    const frame = packFrame({ ...header, seq }, block);
    const qr = QRCode.create(
      [{ data: frame, mode: "byte" } as unknown as QRCode.QRCodeSegment],
      { errorCorrectionLevel: "L", maskPattern: 4 },
    );
    version = qr.version;
    return rasterizeQr(qr.modules.size, qr.modules.data, QUIET_ZONE);
  });
  return {
    version,
    expectedSeqs: batch.items.map(({ seq }) => seq),
    single: scaleQrRaster(composeQrGrid([batch.items[0]!.value]), MODULE_SCALE),
    grid: scaleQrRaster(composeQrGrid(batch.items.map(({ value }) => value)), MODULE_SCALE),
  };
}

async function decode(raster: ReturnType<typeof scaleQrRaster>, maxNumberOfSymbols: number) {
  return readBarcodes(imageData(raster), { formats: ["QRCode"], maxNumberOfSymbols });
}

const require = createRequire(import.meta.url);
const wasmPath = require.resolve("zxing-wasm/reader/zxing_reader.wasm");
await prepareZXingModule({
  overrides: { wasmBinary: readFileSync(wasmPath) },
  fireImmediately: true,
});

const bestSingle = Math.max(...PROFILES.map(({ frameBytes, fps }) => blockLength(frameBytes) * fps));
const samples: Sample[] = [];
let failed = false;

for (const profile of PROFILES) {
  const generated = makeProfileGrid(profile.frameBytes);
  const single = await decode(generated.single, 1);
  if (single.filter((result) => result.isValid).length !== 1) {
    throw new Error(`${profile.name}: the single-code control did not decode`);
  }

  const timings: number[] = [];
  let decodedSeqs: number[] = [];
  for (let repeat = 0; repeat < REPEATS; repeat++) {
    const started = performance.now();
    const results = await decode(generated.grid, 4);
    timings.push(performance.now() - started);
    decodedSeqs = results
      .filter((result) => result.isValid)
      .map((result) => parseFrame(result.bytes)?.header.seq)
      .filter((seq): seq is number => seq !== undefined)
      .sort((a, b) => a - b);
    if (decodedSeqs.join(",") !== generated.expectedSeqs.join(",")) failed = true;
  }

  const payloadBytesPerSecond = blockLength(profile.frameBytes) * profile.fps * 4;
  samples.push({
    ...profile,
    version: generated.version,
    imagePx: generated.grid.size,
    decoded: decodedSeqs.length,
    seqs: decodedSeqs.join(","),
    medianMs: Number(median(timings).toFixed(1)),
    payloadBytesPerSecond,
    versusBestSingle: Number((payloadBytesPerSecond / bestSingle).toFixed(2)),
  });
}

console.table(samples);
console.log(
  `Synthetic scope: perfect front-facing RGBA images, ${MODULE_SCALE}px/module, ` +
    `${REPEATS} repeated decodes/profile. Camera motion, focus, glare, refresh transitions, ` +
    "and device CPU remain untested.",
);
if (failed) {
  console.error("At least one 2x2 decode did not return all expected sequence numbers.");
  process.exitCode = 1;
}
