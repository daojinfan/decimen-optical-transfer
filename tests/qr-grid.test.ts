import assert from "node:assert/strict";
import test from "node:test";
import {
  composeQrGrid,
  createSequentialBatch,
  fitQrGridScale,
  layoutQrGrid,
  scaleQrRaster,
} from "../shared/qr-grid.ts";
import { rasterizeQr } from "../shared/qr-raster.ts";

const WHITE = 0xffffffff;
const BLACK = 0xff000000;

test("successive four-code batches claim continuous, unique sequence numbers", () => {
  const first = createSequentialBatch(0, 4, (seq) => seq);
  const second = createSequentialBatch(first.nextSeq, 4, (seq) => seq);
  const seqs = [...first.items, ...second.items].map((item) => item.seq);

  assert.deepEqual(seqs, [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(new Set(seqs).size, seqs.length);
  assert.equal(second.nextSeq, 8);
});

test("a batch refuses to wrap the uint32 sequence field", () => {
  assert.throws(() => createSequentialBatch(0xfffffffe, 4, () => null), /cannot wrap/);
});

test("one-code and four-code layouts have stable square dimensions", () => {
  assert.deepEqual(layoutQrGrid(29, 1), {
    columns: 1,
    rows: 1,
    size: 29,
    tiles: [{ x: 0, y: 0, size: 29 }],
  });
  assert.deepEqual(layoutQrGrid(29, 4), {
    columns: 2,
    rows: 2,
    size: 58,
    tiles: [
      { x: 0, y: 0, size: 29 },
      { x: 29, y: 0, size: 29 },
      { x: 0, y: 29, size: 29 },
      { x: 29, y: 29, size: 29 },
    ],
  });
});

test("each tile keeps its own four-module quiet zone in a 2x2 grid", () => {
  const tile = rasterizeQr(3, new Uint8Array(9).fill(1), 4);
  const grid = composeQrGrid([tile, tile, tile, tile]);

  assert.equal(tile.size, 11);
  assert.equal(grid.size, 22);
  for (let tileY = 0; tileY < 2; tileY++) {
    for (let tileX = 0; tileX < 2; tileX++) {
      for (let y = 0; y < tile.size; y++) {
        for (let x = 0; x < tile.size; x++) {
          const withinModules = x >= 4 && x < 7 && y >= 4 && y < 7;
          const gridX = tileX * tile.size + x;
          const gridY = tileY * tile.size + y;
          assert.equal(
            grid.pixels[gridY * grid.size + gridX],
            withinModules ? BLACK : WHITE,
            `tile (${tileX},${tileY}) pixel (${x},${y})`,
          );
        }
      }
    }
  }
});

test("integer scaling replicates whole pixels without interpolation", () => {
  const raster = rasterizeQr(1, [1], 1);
  const scaled = scaleQrRaster(raster, 3);
  assert.equal(scaled.size, 9);
  for (let y = 0; y < scaled.size; y++) {
    for (let x = 0; x < scaled.size; x++) {
      const expected = x >= 3 && x < 6 && y >= 3 && y < 6 ? BLACK : WHITE;
      assert.equal(scaled.pixels[y * scaled.size + x], expected);
    }
  }
  assert.equal(fitQrGridScale(900, 266), 3);
  assert.equal(fitQrGridScale(200, 266), 1);
});
