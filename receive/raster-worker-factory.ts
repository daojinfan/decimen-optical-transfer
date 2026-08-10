export function createRasterWorker(): Worker {
  return new Worker(new URL("./raster-worker.ts", import.meta.url), { type: "module" });
}
