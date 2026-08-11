import assert from "node:assert/strict";
import test from "node:test";
import {
  RASTER_WEBGL_FRAGMENT_SHADER,
  RASTER_WEBGL_VERTEX_SHADER,
  buildRasterWarpTransform,
  detectRasterWebGlSupport,
} from "../receive/raster-webgl.ts";
import {
  buildRasterHomography,
  buildRasterHomographyFromBounds,
  bootstrapQrRasterBounds,
  type RasterQuadrilateral,
} from "../shared/raster-sampler.ts";
import { RASTER_BOOTSTRAP_QR_MODULES } from "../shared/raster-bootstrap-display.ts";

const keystone: RasterQuadrilateral = {
  topLeft: { x: 24, y: 20 },
  topRight: { x: 640, y: 32 },
  bottomLeft: { x: 30, y: 640 },
  bottomRight: { x: 650, y: 650 },
};

test("WebGL warp transform matches the TypeScript raster homography", () => {
  const cpu = buildRasterHomography(keystone);
  for (const target of [304, { width: 608, height: 456 }] as const) {
    const gpu = buildRasterWarpTransform(keystone, target);
    const width = typeof target === "number" ? target : target.width;
    const height = typeof target === "number" ? target : target.height;
    for (const [x, y] of [[0.5, 0.5], [4, 4], [97.25, 181.75], [300, 300], [303.5, 303.5]]) {
      const actual = gpu.map(x * width / 304, y * height / 304);
      const expected = cpu.map(x, y);
      close(actual.x, expected.x);
      close(actual.y, expected.y);
    }
  }
});

test("WebGL bootstrap warp uses the scaled QR black-symbol bounds", () => {
  const bounds = bootstrapQrRasterBounds(RASTER_BOOTSTRAP_QR_MODULES);
  const cpu = buildRasterHomographyFromBounds(keystone, bounds);
  const gpu = buildRasterWarpTransform(keystone, 304, bounds);
  for (const [x, y] of [[0.5, 0.5], [42, 42], [152, 152], [262, 262], [303.5, 303.5]]) {
    const actual = gpu.map(x, y);
    const expected = cpu.map(x, y);
    close(actual.x, expected.x);
    close(actual.y, expected.y);
  }
});

test("column-major shader upload preserves the public row-major transform", () => {
  const transform = buildRasterWarpTransform(keystone);
  const rowMajor = transform.matrix;
  const uploaded = [
    rowMajor[0], rowMajor[3], rowMajor[6],
    rowMajor[1], rowMajor[4], rowMajor[7],
    rowMajor[2], rowMajor[5], rowMajor[8],
  ];
  const x = 133.5;
  const y = 219.5;
  // GLSL mat3 consumes the flat array as columns.
  const projected = {
    x: uploaded[0]! * x + uploaded[3]! * y + uploaded[6]!,
    y: uploaded[1]! * x + uploaded[4]! * y + uploaded[7]!,
    z: uploaded[2]! * x + uploaded[5]! * y + uploaded[8]!,
  };
  const expected = transform.map(x, y);
  close(projected.x / projected.z, expected.x);
  close(projected.y / projected.z, expected.y);
});

test("shader contract uses WebGL2 pixel centers and CPU-equivalent alpha luminance", () => {
  assert.match(RASTER_WEBGL_VERTEX_SHADER, /^#version 300 es/);
  assert.match(RASTER_WEBGL_FRAGMENT_SHADER, /^#version 300 es/);
  assert.match(RASTER_WEBGL_FRAGMENT_SHADER, /gl_FragCoord\.xy/);
  assert.match(RASTER_WEBGL_FRAGMENT_SHADER, /0\.2126, 0\.7152, 0\.0722/);
  assert.match(RASTER_WEBGL_FRAGMENT_SHADER, /luminance \* color\.a \+ \(1\.0 - color\.a\)/);
});

test("feature detection is side-effect-free in a non-browser test runtime", () => {
  assert.deepEqual(detectRasterWebGlSupport(), {
    supported: false,
    reason: "No canvas implementation is available for WebGL2 detection.",
  });
});

test("warp transform rejects invalid dimensions and degenerate quadrilaterals", () => {
  assert.throws(() => buildRasterWarpTransform(keystone, 0), /positive integer dimensions/);
  const point = { x: 1, y: 1 };
  assert.throws(() => buildRasterWarpTransform({
    topLeft: point,
    topRight: point,
    bottomLeft: point,
    bottomRight: point,
  }), /degenerate/);
});

function close(actual: number, expected: number): void {
  assert.ok(Math.abs(actual - expected) < 1e-7, `${actual} != ${expected}`);
}
