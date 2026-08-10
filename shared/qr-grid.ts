import type { QrRaster } from "./qr-raster";

const MAX_SEQUENCE = 0xffffffff;
const WHITE = 0xffffffff;

export type QrGridCount = 1 | 4;

export interface Sequenced<T> {
  seq: number;
  value: T;
}

export interface SequentialBatch<T> {
  items: Sequenced<T>[];
  nextSeq: number;
}

/** Claim all sequence numbers for one display tick before doing expensive QR work. */
export function createSequentialBatch<T>(
  startSeq: number,
  count: QrGridCount,
  create: (seq: number) => T,
): SequentialBatch<T> {
  if (!Number.isInteger(startSeq) || startSeq < 0 || startSeq > MAX_SEQUENCE) {
    throw new RangeError("startSeq must be a uint32");
  }
  if (startSeq + count - 1 > MAX_SEQUENCE) {
    throw new RangeError("a QR batch cannot wrap and repeat sequence numbers");
  }

  const items: Sequenced<T>[] = [];
  for (let offset = 0; offset < count; offset++) {
    const seq = startSeq + offset;
    items.push({ seq, value: create(seq) });
  }
  return { items, nextSeq: startSeq + count };
}

export interface QrGridTile {
  x: number;
  y: number;
  size: number;
}

export interface QrGridLayout {
  columns: 1 | 2;
  rows: 1 | 2;
  size: number;
  tiles: QrGridTile[];
}

/**
 * Lay out complete QR rasters, including each raster's own quiet zone.
 * Adjacent tiles need no extra gap: their two independent quiet zones meet.
 */
export function layoutQrGrid(tileSize: number, count: QrGridCount): QrGridLayout {
  if (!Number.isInteger(tileSize) || tileSize <= 0) {
    throw new RangeError("tileSize must be a positive integer");
  }
  const columns = count === 1 ? 1 : 2;
  const rows = columns;
  const tiles = Array.from({ length: count }, (_, index) => ({
    x: (index % columns) * tileSize,
    y: Math.floor(index / columns) * tileSize,
    size: tileSize,
  }));
  return { columns, rows, size: columns * tileSize, tiles };
}

/** Compose one QR or a 2x2 batch at one pixel per module. */
export function composeQrGrid(rasters: readonly QrRaster[]): QrRaster {
  if (rasters.length !== 1 && rasters.length !== 4) {
    throw new RangeError("a QR grid must contain exactly 1 or 4 rasters");
  }
  const count = rasters.length as QrGridCount;
  const tileSize = rasters[0]!.size;
  const layout = layoutQrGrid(tileSize, count);
  const pixels = new Uint32Array(layout.size * layout.size);
  pixels.fill(WHITE);

  for (let index = 0; index < rasters.length; index++) {
    const raster = rasters[index]!;
    if (raster.size !== tileSize || raster.pixels.length !== tileSize * tileSize) {
      throw new RangeError("all QR grid rasters must be square and the same size");
    }
    const tile = layout.tiles[index]!;
    for (let y = 0; y < tileSize; y++) {
      const sourceStart = y * tileSize;
      const targetStart = (tile.y + y) * layout.size + tile.x;
      pixels.set(raster.pixels.subarray(sourceStart, sourceStart + tileSize), targetStart);
    }
  }
  return { size: layout.size, pixels };
}

/** Nearest-neighbour integer scaling keeps every QR module edge pixel-aligned. */
export function scaleQrRaster(raster: QrRaster, scale: number): QrRaster {
  if (!Number.isInteger(scale) || scale <= 0) {
    throw new RangeError("QR scale must be a positive integer");
  }
  if (scale === 1) return raster;

  const size = raster.size * scale;
  const pixels = new Uint32Array(size * size);
  for (let y = 0; y < raster.size; y++) {
    for (let repeatY = 0; repeatY < scale; repeatY++) {
      const targetRow = (y * scale + repeatY) * size;
      for (let x = 0; x < raster.size; x++) {
        pixels.fill(
          raster.pixels[y * raster.size + x]!,
          targetRow + x * scale,
          targetRow + (x + 1) * scale,
        );
      }
    }
  }
  return { size, pixels };
}

/** Largest whole-module scale that fits a square pixel budget. */
export function fitQrGridScale(pixelBudget: number, moduleGridSize: number): number {
  if (!(pixelBudget > 0) || !Number.isInteger(moduleGridSize) || moduleGridSize <= 0) {
    throw new RangeError("pixelBudget and moduleGridSize must be positive");
  }
  return Math.max(1, Math.floor(pixelBudget / moduleGridSize));
}
