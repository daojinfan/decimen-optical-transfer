import InlineRasterWorker from "./raster-worker.ts?worker&inline";

export function createRasterWorker(): Worker {
  return new InlineRasterWorker();
}
