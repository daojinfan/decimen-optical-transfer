import { decodeRasterEcc, encodeRasterEcc } from "./raster-ecc";
import { packRasterEnvelope, padRasterEnvelope, parseRasterEnvelope } from "./raster-envelope";
import {
  RASTER_CENTER_GAP_MODULES,
  RASTER_EDGE_MARGIN_MODULES,
  RASTER_GRID_MODULES,
  RASTER_LANE_COUNT,
  RASTER_LANE_MODULES,
  RASTER_MARKER_MODULES,
  type RasterProfile,
  rasterCodecFor,
} from "./raster-profile";

export interface LogicalRaster {
  readonly size: number;
  readonly modules: Uint8Array;
}

export interface RasterRgbaFixture {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;
}

export interface RasterSamplerContract {
  sample(image: RasterRgbaFixture): LogicalRaster | null;
}

export interface RasterPoint {
  readonly x: number;
  readonly y: number;
}

export interface RasterRect extends RasterPoint {
  readonly width: number;
  readonly height: number;
}

export const RASTER_PHASE_TAG_WIDTH = 8;
export const RASTER_PHASE_TAG_HEIGHT = 4;
const GUTTER_ORIGIN = RASTER_EDGE_MARGIN_MODULES + RASTER_LANE_MODULES;

export const RASTER_PHASE_TAGS = Object.freeze({
  top: Object.freeze({
    x: GUTTER_ORIGIN,
    y: RASTER_EDGE_MARGIN_MODULES,
    width: RASTER_PHASE_TAG_WIDTH,
    height: RASTER_PHASE_TAG_HEIGHT,
  }),
  bottom: Object.freeze({
    x: GUTTER_ORIGIN,
    y: RASTER_GRID_MODULES - RASTER_EDGE_MARGIN_MODULES - RASTER_PHASE_TAG_HEIGHT,
    width: RASTER_PHASE_TAG_WIDTH,
    height: RASTER_PHASE_TAG_HEIGHT,
  }),
});

export type RasterPhasePosition = keyof typeof RASTER_PHASE_TAGS;
export type RasterReferenceKind = "black" | "white" | "checker";

export const RASTER_REFERENCE_SIZE = 8;
export const RASTER_REFERENCE_CELLS: readonly (RasterRect & {
  readonly kind: RasterReferenceKind;
})[] = Object.freeze([
  Object.freeze({
    kind: "black" as const,
    x: RASTER_EDGE_MARGIN_MODULES,
    y: GUTTER_ORIGIN,
    width: RASTER_REFERENCE_SIZE,
    height: RASTER_REFERENCE_SIZE,
  }),
  Object.freeze({
    kind: "white" as const,
    x: RASTER_EDGE_MARGIN_MODULES + RASTER_REFERENCE_SIZE + 4,
    y: GUTTER_ORIGIN,
    width: RASTER_REFERENCE_SIZE,
    height: RASTER_REFERENCE_SIZE,
  }),
  Object.freeze({
    kind: "checker" as const,
    x: RASTER_EDGE_MARGIN_MODULES + (RASTER_REFERENCE_SIZE + 4) * 2,
    y: GUTTER_ORIGIN,
    width: RASTER_REFERENCE_SIZE,
    height: RASTER_REFERENCE_SIZE,
  }),
]);

export interface RasterReferenceReading {
  readonly kind: RasterReferenceKind;
  readonly darkModules: number;
  readonly mismatches: number;
}

export interface DecodedRasterFrame {
  readonly displayTick: number;
  readonly packets: Uint8Array[];
}

function laneOrigin(laneIndex: number): RasterPoint {
  if (!Number.isInteger(laneIndex) || laneIndex < 0 || laneIndex >= RASTER_LANE_COUNT) {
    throw new RangeError("Raster lane index must be between 0 and 3.");
  }
  const column = laneIndex & 1;
  const row = laneIndex >>> 1;
  const pitch = RASTER_LANE_MODULES + RASTER_CENTER_GAP_MODULES;
  return {
    x: RASTER_EDGE_MARGIN_MODULES + column * pitch,
    y: RASTER_EDGE_MARGIN_MODULES + row * pitch,
  };
}

function markerOrigin(laneIndex: number): RasterPoint {
  const right = (laneIndex & 1) !== 0;
  const bottom = (laneIndex & 2) !== 0;
  return {
    x: right ? RASTER_LANE_MODULES - RASTER_MARKER_MODULES : 0,
    y: bottom ? RASTER_LANE_MODULES - RASTER_MARKER_MODULES : 0,
  };
}

function markerValue(x: number, y: number): number {
  const distance = Math.min(x, y, RASTER_MARKER_MODULES - 1 - x, RASTER_MARKER_MODULES - 1 - y);
  return distance === 0 || distance >= 4 ? 1 : 0;
}

function isMarker(x: number, y: number, origin: RasterPoint): boolean {
  return (
    x >= origin.x &&
    x < origin.x + RASTER_MARKER_MODULES &&
    y >= origin.y &&
    y < origin.y + RASTER_MARKER_MODULES
  );
}

export function encodeRasterLane(
  packet: Uint8Array,
  profile: RasterProfile,
  laneIndex: number,
): Uint8Array {
  const codec = rasterCodecFor(profile);
  const encoded = encodeRasterEcc(
    padRasterEnvelope(packRasterEnvelope(packet, profile), profile),
    profile,
    laneIndex,
  );
  const modules = new Uint8Array(RASTER_LANE_MODULES ** 2);
  const marker = markerOrigin(laneIndex);
  let bitIndex = 0;

  for (let y = 0; y < RASTER_LANE_MODULES; y++) {
    for (let x = 0; x < RASTER_LANE_MODULES; x++) {
      const moduleIndex = y * RASTER_LANE_MODULES + x;
      if (isMarker(x, y, marker)) {
        modules[moduleIndex] = markerValue(x - marker.x, y - marker.y);
      } else if (bitIndex < codec.encodedBytes * 8) {
        modules[moduleIndex] = (encoded[bitIndex >>> 3]! >>> (7 - (bitIndex & 7))) & 1;
        bitIndex++;
      } else if (profile.kind === "v2") {
        modules[moduleIndex] = rasterLaneFillerBit(laneIndex, bitIndex - codec.encodedBytes * 8);
        bitIndex++;
      }
    }
  }
  if (bitIndex < codec.encodedBytes * 8) {
    throw new Error("Raster lane geometry did not consume the encoded payload.");
  }
  return modules;
}

export function decodeRasterLane(
  modules: Uint8Array,
  profile: RasterProfile,
  laneIndex: number,
): Uint8Array {
  if (modules.length !== RASTER_LANE_MODULES ** 2) {
    throw new RangeError("Raster lane module count is invalid.");
  }
  const codec = rasterCodecFor(profile);
  const marker = markerOrigin(laneIndex);
  const encoded = new Uint8Array(codec.encodedBytes);
  let bitIndex = 0;

  for (let y = 0; y < RASTER_LANE_MODULES; y++) {
    for (let x = 0; x < RASTER_LANE_MODULES; x++) {
      const value = modules[y * RASTER_LANE_MODULES + x];
      if (value !== 0 && value !== 1) throw new Error("Raster lane modules must be binary.");
      if (isMarker(x, y, marker)) {
        if (value !== markerValue(x - marker.x, y - marker.y)) {
          throw new Error("Raster lane positioning marker is invalid.");
        }
      } else if (bitIndex < codec.encodedBytes * 8) {
        const byteIndex = bitIndex >>> 3;
        encoded[byteIndex] = encoded[byteIndex]! | (value << (7 - (bitIndex & 7)));
        bitIndex++;
      }
    }
  }

  const data = decodeRasterEcc(encoded, profile, laneIndex);
  return parseRasterEnvelope(data, profile).packet;
}

export function rasterLaneFillerBit(laneIndex: number, fillerIndex: number): number {
  if (!Number.isInteger(laneIndex) || laneIndex < 0 || laneIndex >= RASTER_LANE_COUNT) {
    throw new RangeError("Raster filler lane index is invalid.");
  }
  if (!Number.isInteger(fillerIndex) || fillerIndex < 0) {
    throw new RangeError("Raster filler index is invalid.");
  }
  let value = (
    Math.imul(fillerIndex + 1, 0x45d9f3b) ^
    Math.imul(laneIndex + 1, 0x9e3779b1) ^
    0x52f1a7c3
  ) >>> 0;
  value = Math.imul(value ^ (value >>> 16), 0x45d9f3b) >>> 0;
  return (value >>> 31) & 1;
}

function assertRasterShape(raster: LogicalRaster): void {
  if (raster.size !== RASTER_GRID_MODULES || raster.modules.length !== raster.size ** 2) {
    throw new RangeError("Logical raster dimensions are invalid.");
  }
}

function moduleAt(raster: LogicalRaster, x: number, y: number): number {
  const value = raster.modules[y * raster.size + x];
  if (value !== 0 && value !== 1) throw new Error("Logical raster modules must be binary.");
  return value;
}

function grayToBinary(gray: number): number {
  let binary = gray;
  for (let shift = 1; shift < 8; shift <<= 1) binary ^= binary >>> shift;
  return binary & 0xff;
}

function writeRasterPhaseTag(modules: Uint8Array, rect: RasterRect, displayTick: number): void {
  const gray = displayTick ^ (displayTick >>> 1);
  for (let row = 0; row < rect.height; row++) {
    for (let bit = 0; bit < rect.width; bit++) {
      const value = (gray >>> (7 - bit)) & 1;
      modules[(rect.y + row) * RASTER_GRID_MODULES + rect.x + bit] =
        (row & 1) === 0 ? value : 1 - value;
    }
  }
}

export function readRasterPhaseTag(
  raster: LogicalRaster,
  position: RasterPhasePosition,
): number {
  assertRasterShape(raster);
  const rect = RASTER_PHASE_TAGS[position];
  let gray = 0;
  for (let bit = 0; bit < rect.width; bit++) {
    const first = moduleAt(raster, rect.x + bit, rect.y);
    const complement = moduleAt(raster, rect.x + bit, rect.y + 1);
    const repeated = moduleAt(raster, rect.x + bit, rect.y + 2);
    const repeatedComplement = moduleAt(raster, rect.x + bit, rect.y + 3);
    if (first !== repeated || complement !== repeatedComplement || first === complement) {
      throw new Error(`Raster ${position} phase tag repetition or complement is invalid.`);
    }
    gray = (gray << 1) | first;
  }
  return grayToBinary(gray);
}

export function readRasterDisplayTick(raster: LogicalRaster): number {
  const top = readRasterPhaseTag(raster, "top");
  const bottom = readRasterPhaseTag(raster, "bottom");
  if (top !== bottom) throw new Error("Raster top and bottom phase tags disagree.");
  return top;
}

function referenceValue(kind: RasterReferenceKind, x: number, y: number): number {
  if (kind === "black") return 1;
  if (kind === "white") return 0;
  return (x + y) & 1;
}

function writeRasterReferences(modules: Uint8Array): void {
  for (const cell of RASTER_REFERENCE_CELLS) {
    for (let y = 0; y < cell.height; y++) {
      for (let x = 0; x < cell.width; x++) {
        modules[(cell.y + y) * RASTER_GRID_MODULES + cell.x + x] =
          referenceValue(cell.kind, x, y);
      }
    }
  }
}

export function readRasterReferences(raster: LogicalRaster): RasterReferenceReading[] {
  assertRasterShape(raster);
  return RASTER_REFERENCE_CELLS.map((cell) => {
    let darkModules = 0;
    let mismatches = 0;
    for (let y = 0; y < cell.height; y++) {
      for (let x = 0; x < cell.width; x++) {
        const actual = moduleAt(raster, cell.x + x, cell.y + y);
        darkModules += actual;
        if (actual !== referenceValue(cell.kind, x, y)) mismatches++;
      }
    }
    return { kind: cell.kind, darkModules, mismatches };
  });
}

export function validateRasterReferences(raster: LogicalRaster): void {
  if (readRasterReferences(raster).some(({ mismatches }) => mismatches !== 0)) {
    throw new Error("Raster black, white, or checker reference cell is invalid.");
  }
}

export function composeRasterFrame(
  packets: readonly Uint8Array[],
  profile: RasterProfile,
  displayTick: number,
): LogicalRaster {
  if (packets.length !== RASTER_LANE_COUNT) {
    throw new RangeError(`Raster frame requires exactly ${RASTER_LANE_COUNT} packets.`);
  }
  if (!Number.isInteger(displayTick) || displayTick < 0 || displayTick > 0xff) {
    throw new RangeError("Raster display tick must fit in uint8.");
  }
  const modules = new Uint8Array(RASTER_GRID_MODULES ** 2);
  for (let laneIndex = 0; laneIndex < RASTER_LANE_COUNT; laneIndex++) {
    const lane = encodeRasterLane(packets[laneIndex]!, profile, laneIndex);
    const origin = laneOrigin(laneIndex);
    for (let y = 0; y < RASTER_LANE_MODULES; y++) {
      const sourceOffset = y * RASTER_LANE_MODULES;
      const targetOffset = (origin.y + y) * RASTER_GRID_MODULES + origin.x;
      modules.set(lane.subarray(sourceOffset, sourceOffset + RASTER_LANE_MODULES), targetOffset);
    }
  }
  writeRasterPhaseTag(modules, RASTER_PHASE_TAGS.top, displayTick);
  writeRasterPhaseTag(modules, RASTER_PHASE_TAGS.bottom, displayTick);
  writeRasterReferences(modules);
  return { size: RASTER_GRID_MODULES, modules };
}

export function decodeRasterFrame(
  raster: LogicalRaster,
  profile: RasterProfile,
): DecodedRasterFrame {
  assertRasterShape(raster);
  const displayTick = readRasterDisplayTick(raster);
  validateRasterReferences(raster);
  const packets: Uint8Array[] = [];
  for (let laneIndex = 0; laneIndex < RASTER_LANE_COUNT; laneIndex++) {
    const origin = laneOrigin(laneIndex);
    const lane = new Uint8Array(RASTER_LANE_MODULES ** 2);
    for (let y = 0; y < RASTER_LANE_MODULES; y++) {
      const sourceOffset = (origin.y + y) * RASTER_GRID_MODULES + origin.x;
      lane.set(
        raster.modules.subarray(sourceOffset, sourceOffset + RASTER_LANE_MODULES),
        y * RASTER_LANE_MODULES,
      );
    }
    packets.push(decodeRasterLane(lane, profile, laneIndex));
  }
  return { displayTick, packets };
}

export function rasterToRgba(raster: LogicalRaster, moduleScale = 1): RasterRgbaFixture {
  if (!Number.isInteger(moduleScale) || moduleScale < 1) {
    throw new RangeError("Raster RGBA module scale must be a positive integer.");
  }
  if (raster.modules.length !== raster.size ** 2) {
    throw new RangeError("Logical raster dimensions are invalid.");
  }
  const size = raster.size * moduleScale;
  const data = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const module = raster.modules[Math.floor(y / moduleScale) * raster.size + Math.floor(x / moduleScale)];
      const channel = module === 1 ? 0 : 255;
      const offset = (y * size + x) * 4;
      data[offset] = channel;
      data[offset + 1] = channel;
      data[offset + 2] = channel;
      data[offset + 3] = 255;
    }
  }
  return { width: size, height: size, data };
}
