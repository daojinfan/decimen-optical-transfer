import { decodeRasterEcc, encodeRasterEcc } from "./raster-ecc";
import { packRasterEnvelope, padRasterEnvelope, parseRasterEnvelope } from "./raster-envelope";
import {
  RASTER_CENTER_GAP_MODULES,
  RASTER_EDGE_MARGIN_MODULES,
  RASTER_ENCODED_BYTES,
  RASTER_GRID_MODULES,
  RASTER_LANE_COUNT,
  RASTER_LANE_MODULES,
  RASTER_MARKER_MODULES,
  type RasterProfile,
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

interface Point {
  readonly x: number;
  readonly y: number;
}

function laneOrigin(laneIndex: number): Point {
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

function markerOrigin(laneIndex: number): Point {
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

function isMarker(x: number, y: number, origin: Point): boolean {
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
  const encoded = encodeRasterEcc(padRasterEnvelope(packRasterEnvelope(packet, profile)));
  const modules = new Uint8Array(RASTER_LANE_MODULES ** 2);
  const marker = markerOrigin(laneIndex);
  let bitIndex = 0;

  for (let y = 0; y < RASTER_LANE_MODULES; y++) {
    for (let x = 0; x < RASTER_LANE_MODULES; x++) {
      const moduleIndex = y * RASTER_LANE_MODULES + x;
      if (isMarker(x, y, marker)) {
        modules[moduleIndex] = markerValue(x - marker.x, y - marker.y);
      } else if (bitIndex < RASTER_ENCODED_BYTES * 8) {
        modules[moduleIndex] = (encoded[bitIndex >>> 3]! >>> (7 - (bitIndex & 7))) & 1;
        bitIndex++;
      }
    }
  }
  if (bitIndex !== RASTER_ENCODED_BYTES * 8) {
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
  const marker = markerOrigin(laneIndex);
  const encoded = new Uint8Array(RASTER_ENCODED_BYTES);
  let bitIndex = 0;

  for (let y = 0; y < RASTER_LANE_MODULES; y++) {
    for (let x = 0; x < RASTER_LANE_MODULES; x++) {
      const value = modules[y * RASTER_LANE_MODULES + x];
      if (value !== 0 && value !== 1) throw new Error("Raster lane modules must be binary.");
      if (isMarker(x, y, marker)) {
        if (value !== markerValue(x - marker.x, y - marker.y)) {
          throw new Error("Raster lane positioning marker is invalid.");
        }
      } else if (bitIndex < RASTER_ENCODED_BYTES * 8) {
        const byteIndex = bitIndex >>> 3;
        encoded[byteIndex] = encoded[byteIndex]! | (value << (7 - (bitIndex & 7)));
        bitIndex++;
      }
    }
  }

  const data = decodeRasterEcc(encoded);
  return parseRasterEnvelope(data, profile).packet;
}

export function composeRasterFrame(
  packets: readonly Uint8Array[],
  profile: RasterProfile,
): LogicalRaster {
  if (packets.length !== RASTER_LANE_COUNT) {
    throw new RangeError(`Raster frame requires exactly ${RASTER_LANE_COUNT} packets.`);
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
  return { size: RASTER_GRID_MODULES, modules };
}

export function decodeRasterFrame(
  raster: LogicalRaster,
  profile: RasterProfile,
): Uint8Array[] {
  if (raster.size !== RASTER_GRID_MODULES || raster.modules.length !== raster.size ** 2) {
    throw new RangeError("Logical raster dimensions are invalid.");
  }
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
  return packets;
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
