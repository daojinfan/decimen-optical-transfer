import { createHash } from "node:crypto";
import { composeRasterFrame, rasterToRgba, type RasterRgbaFixture } from "../shared/raster-grid";
import { RASTER_PACKET_MAX_BYTES, getRasterTransportConfig } from "../shared/raster-profile";

interface FixtureResult {
  name: string;
  width: number;
  height: number;
  rgbaBytes: number;
  sha256: string;
  transform: Record<string, number | string>;
}

function mapRgb(
  fixture: RasterRgbaFixture,
  transform: (channel: number, pixel: number) => number,
): RasterRgbaFixture {
  const data = fixture.data.slice();
  for (let offset = 0; offset < data.length; offset += 4) {
    const pixel = offset / 4;
    for (let channel = 0; channel < 3; channel++) {
      data[offset + channel] = transform(data[offset + channel]!, pixel);
    }
  }
  return { ...fixture, data };
}

function addNoise(fixture: RasterRgbaFixture, amplitude: number): RasterRgbaFixture {
  let state = 0x5eed1234;
  return mapRgb(fixture, (value, pixel) => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    const noise = ((state >>> 24) / 255 - 0.5) * 2 * amplitude;
    return Math.round(value + noise + (pixel & 1) * 0);
  });
}

function applyBrightness(fixture: RasterRgbaFixture, gain: number, offset: number): RasterRgbaFixture {
  return mapRgb(fixture, (value) => Math.round(value * gain + offset));
}

function perspectiveFixture(fixture: RasterRgbaFixture, insetFraction: number): RasterRgbaFixture {
  const { width, height } = fixture;
  const data = new Uint8ClampedArray(fixture.data.length);
  data.fill(255);
  const inset = width * insetFraction;
  for (let y = 0; y < height; y++) {
    const normalizedY = y / (height - 1);
    const left = inset * (1 - normalizedY);
    const right = width - inset * (1 - normalizedY);
    const span = right - left;
    for (let x = Math.ceil(left); x < Math.floor(right); x++) {
      const sourceX = Math.min(width - 1, Math.max(0, Math.round(((x - left) / span) * (width - 1))));
      const sourceOffset = (y * width + sourceX) * 4;
      const targetOffset = (y * width + x) * 4;
      data.set(fixture.data.subarray(sourceOffset, sourceOffset + 4), targetOffset);
    }
  }
  return { width, height, data };
}

function describe(
  name: string,
  fixture: RasterRgbaFixture,
  transform: FixtureResult["transform"],
): FixtureResult {
  return {
    name,
    width: fixture.width,
    height: fixture.height,
    rgbaBytes: fixture.data.byteLength,
    sha256: createHash("sha256").update(fixture.data).digest("hex"),
    transform,
  };
}

const packets = Array.from({ length: 4 }, (_, lane) =>
  Uint8Array.from(
    { length: RASTER_PACKET_MAX_BYTES },
    (_, index) => (lane * 83 + index * 157 + (index >>> 2)) & 0xff,
  ),
);
const displayTick = 0x5a;
const transport = getRasterTransportConfig(24, 1975)!;
const logical = composeRasterFrame(packets, transport, displayTick);
const clean = rasterToRgba(logical, 2);
const fixtures = [
  describe("clean", clean, { kind: "identity" }),
  describe("dim", applyBrightness(clean, 0.58, 24), { kind: "brightness", gain: 0.58, offset: 24 }),
  describe("noise", addNoise(clean, 28), { kind: "uniform-noise", amplitude: 28, seed: "0x5eed1234" }),
  describe("perspective", perspectiveFixture(clean, 0.08), { kind: "keystone", insetFraction: 0.08 }),
];

console.log(
  JSON.stringify(
    {
      schemaVersion: 1,
      status: "fixture-only",
      transport: transport.name,
      displayTick,
      logicalGrid: { widthModules: logical.size, heightModules: logical.size, moduleScale: 2 },
      fixtures,
      samplerContract: {
        input: "RasterRgbaFixture { width, height, data: Uint8ClampedArray RGBA8888 }",
        output:
          "LogicalRaster { size: 304, modules: Uint8Array of binary row-major samples } | null; " +
          "decodeRasterFrame returns displayTick and packets",
        nextStep: "Locate four outer markers, estimate a homography, sample module centers, then call decodeRasterFrame.",
      },
    },
    null,
    2,
  ),
);
