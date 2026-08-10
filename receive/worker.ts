// QR decode worker: zxing-cpp compiled to WASM. (Safari has never shipped
// BarcodeDetector — WebKit bug 281848 — so WASM is the only portable way.)
// One frame in flight per worker; the main thread drops frames when all
// workers are busy. Frames are disposable — the fountain doesn't care.

import wasmUrl from "./wasm-url";
import { prepareZXingModule, readBarcodes } from "zxing-wasm/reader";
import type { DecodeJob, DecodePosition, DecodeResult } from "../shared/worker-pool";

prepareZXingModule({
  overrides: {
    locateFile: (path: string, prefix: string) =>
      path.endsWith(".wasm") ? wasmUrl : prefix + path,
  },
});

const ctx = self as unknown as {
  onmessage: ((e: MessageEvent) => void) | null;
  postMessage(msg: unknown, transfer?: Transferable[]): void;
};

ctx.onmessage = async (e: MessageEvent) => {
  const { id, buf, w, h, maxSymbols } = e.data as DecodeJob;
  try {
    const img = new ImageData(new Uint8ClampedArray(buf), w, h);
    const decoded = await readBarcodes(img, {
      formats: ["QRCode"],
      maxNumberOfSymbols: maxSymbols,
    });
    // Copy out of ZXing-owned storage before transferring. Each result gets a
    // distinct buffer, so transferring one cannot detach another result.
    const results: Array<DecodeResult & { qrVersion: number | undefined }> = decoded
      .filter((result) => result.isValid && result.bytes.length > 0)
      .map((result) => ({
        bytes: Uint8Array.from(result.bytes),
        qrVersion: Number.isInteger(Number(result.version)) ? Number(result.version) : undefined,
        position: {
          topLeft: { ...result.position.topLeft },
          topRight: { ...result.position.topRight },
          bottomLeft: { ...result.position.bottomLeft },
          bottomRight: { ...result.position.bottomRight },
        } satisfies DecodePosition,
      }));
    ctx.postMessage({ id, results }, results.map((result) => result.bytes.buffer));
  } catch {
    ctx.postMessage({ id, results: [] });
  }
};

// warm the WASM so the first real frame doesn't pay instantiation
void readBarcodes(new ImageData(8, 8), { formats: ["QRCode"] })
  .catch(() => undefined)
  .then(() => ctx.postMessage({ id: -1, results: [] }));
