export const RASTER_GRID_MODULES = 304;
export const RASTER_LANE_MODULES = 144;
export const RASTER_LANE_COUNT = 4;
export const RASTER_CENTER_GAP_MODULES = 8;
export const RASTER_EDGE_MARGIN_MODULES = 4;
export const RASTER_MARKER_MODULES = 12;

export const RASTER_RS_DATA_BYTES = 223;
export const RASTER_RS_ECC_BYTES = 32;
export const RASTER_RS_CODEWORD_BYTES = RASTER_RS_DATA_BYTES + RASTER_RS_ECC_BYTES;
export const RASTER_RS_CODEWORDS = 9;
export const RASTER_DATA_BYTES = RASTER_RS_CODEWORDS * RASTER_RS_DATA_BYTES;
export const RASTER_ENCODED_BYTES = RASTER_RS_CODEWORDS * RASTER_RS_CODEWORD_BYTES;
export const RASTER_ENVELOPE_HEADER_BYTES = 8;
export const RASTER_ENVELOPE_CRC_BYTES = 4;
export const RASTER_FRAME_HEADER_BYTES = 20;
export const RASTER_PACKET_MAX_BYTES =
  RASTER_DATA_BYTES - RASTER_ENVELOPE_HEADER_BYTES - RASTER_ENVELOPE_CRC_BYTES;
export const RASTER_FOUNTAIN_BLOCK_MAX_BYTES =
  RASTER_PACKET_MAX_BYTES - RASTER_FRAME_HEADER_BYTES;

export const RASTER_FPS_OPTIONS = [10, 15, 20, 24, 30, 60] as const;
export const RASTER_BLOCK_LENGTH_OPTIONS = [500, 1000, 1465, 1975] as const;
export type RasterFps = (typeof RASTER_FPS_OPTIONS)[number];
export type RasterBlockLength = (typeof RASTER_BLOCK_LENGTH_OPTIONS)[number];
export type RasterRsCodewords = 3 | 5 | 7 | 9;

export const RASTER_FORMAT_V2 = Object.freeze({ version: 2 as const, id: 1 as const });

export interface RasterTransportConfig {
  readonly kind: "v2";
  /** Internal lookup id. It is never serialized into the v2 wire format. */
  readonly id: number;
  readonly name: string;
  readonly fps: RasterFps;
  readonly blockLen: RasterBlockLength;
  readonly lanes: typeof RASTER_LANE_COUNT;
  readonly packetBytesPerLane: number;
  readonly fountainBlockBytes: RasterBlockLength;
  readonly payloadBytesPerSecond: number;
}

export interface LegacyRasterProfile {
  readonly kind: "v1";
  readonly id: 1 | 2;
  readonly name: "H1" | "H2";
  readonly fps: 24 | 30;
  readonly blockLen: 1975;
  readonly lanes: typeof RASTER_LANE_COUNT;
  readonly packetBytesPerLane: typeof RASTER_PACKET_MAX_BYTES;
  readonly fountainBlockBytes: 1975;
  readonly payloadBytesPerSecond: number;
}

/** Compatibility alias for the already-integrated v1 sender and receiver. */
export type RasterProfile = LegacyRasterProfile | RasterTransportConfig;

export interface RasterCodec {
  readonly kind: "v1" | "v2";
  readonly version: 1 | 2;
  readonly formatId: number;
  readonly rsCodewords: RasterRsCodewords;
  readonly dataBytes: number;
  readonly encodedBytes: number;
  readonly packetBytes: number;
}

function makeTransportConfig(
  fps: RasterFps,
  blockLen: RasterBlockLength,
  id: number,
): RasterTransportConfig {
  return Object.freeze({
    kind: "v2" as const,
    id,
    name: `${fps}fps/${blockLen}B`,
    fps,
    blockLen,
    lanes: RASTER_LANE_COUNT,
    packetBytesPerLane: RASTER_FRAME_HEADER_BYTES + blockLen,
    fountainBlockBytes: blockLen,
    payloadBytesPerSecond: fps * RASTER_LANE_COUNT * blockLen,
  });
}

export const RASTER_TRANSPORT_CONFIGS: readonly RasterTransportConfig[] = Object.freeze(
  RASTER_FPS_OPTIONS.flatMap((fps, fpsIndex) =>
    RASTER_BLOCK_LENGTH_OPTIONS.map((blockLen, blockIndex) =>
      makeTransportConfig(fps, blockLen, 0x100 + fpsIndex * 4 + blockIndex),
    ),
  ),
);

export function getRasterTransportConfig(
  fps: number,
  blockLen: number,
): RasterTransportConfig | null {
  return RASTER_TRANSPORT_CONFIGS.find(
    (config) => config.fps === fps && config.blockLen === blockLen,
  ) ?? null;
}

function makeLegacyProfile(id: 1 | 2, name: "H1" | "H2", fps: 24 | 30): LegacyRasterProfile {
  return Object.freeze({
    kind: "v1" as const,
    id,
    name,
    fps,
    blockLen: 1975 as const,
    lanes: RASTER_LANE_COUNT,
    packetBytesPerLane: RASTER_PACKET_MAX_BYTES,
    fountainBlockBytes: 1975 as const,
    payloadBytesPerSecond: RASTER_FOUNTAIN_BLOCK_MAX_BYTES * fps * RASTER_LANE_COUNT,
  });
}

/** @deprecated Only for v1 bootstrap parsing and old profile-mask decoding. */
export const RASTER_PROFILES = Object.freeze({
  H1: makeLegacyProfile(1, "H1", 24),
  H2: makeLegacyProfile(2, "H2", 30),
});

/** Internal compatibility lookup used by the already-integrated raster worker. */
export function rasterProfileById(id: number): RasterProfile | null {
  if (id === RASTER_PROFILES.H1.id) return RASTER_PROFILES.H1;
  if (id === RASTER_PROFILES.H2.id) return RASTER_PROFILES.H2;
  return RASTER_TRANSPORT_CONFIGS.find((config) => config.id === id) ?? null;
}

export function rasterRsCodewords(blockLen: RasterBlockLength): RasterRsCodewords {
  const packetBytes = RASTER_FRAME_HEADER_BYTES + blockLen;
  const dataBytes = packetBytes + RASTER_ENVELOPE_HEADER_BYTES + RASTER_ENVELOPE_CRC_BYTES;
  const words = Math.ceil(dataBytes / RASTER_RS_DATA_BYTES);
  if (words !== 3 && words !== 5 && words !== 7 && words !== 9) {
    throw new Error("Raster block length does not map to an approved RS group count.");
  }
  return words;
}

export function rasterCodecFor(source: RasterProfile): RasterCodec {
  if (source.kind === "v1") {
    return Object.freeze({
      kind: "v1" as const,
      version: 1 as const,
      formatId: source.id,
      rsCodewords: 9 as const,
      dataBytes: RASTER_DATA_BYTES,
      encodedBytes: RASTER_ENCODED_BYTES,
      packetBytes: RASTER_PACKET_MAX_BYTES,
    });
  }
  const rsCodewords = rasterRsCodewords(source.blockLen);
  return Object.freeze({
    kind: "v2" as const,
    version: RASTER_FORMAT_V2.version,
    formatId: RASTER_FORMAT_V2.id,
    rsCodewords,
    dataBytes: rsCodewords * RASTER_RS_DATA_BYTES,
    encodedBytes: rsCodewords * RASTER_RS_CODEWORD_BYTES,
    packetBytes: source.packetBytesPerLane,
  });
}

function assertRasterConstants(): void {
  if (
    RASTER_EDGE_MARGIN_MODULES * 2 +
      RASTER_LANE_MODULES * 2 +
      RASTER_CENTER_GAP_MODULES !==
    RASTER_GRID_MODULES
  ) {
    throw new Error("Raster geometry constants do not fill the logical grid.");
  }
  if (RASTER_TRANSPORT_CONFIGS.length !== 24) {
    throw new Error("Raster transport matrix must contain 24 combinations.");
  }
  const expectedWords = [3, 5, 7, 9];
  if (!RASTER_BLOCK_LENGTH_OPTIONS.every((blockLen, index) =>
    rasterRsCodewords(blockLen) === expectedWords[index])) {
    throw new Error("Raster block lengths do not match the approved RS capacities.");
  }
  const availableModules = RASTER_LANE_MODULES ** 2 - RASTER_MARKER_MODULES ** 2;
  if (availableModules < RASTER_ENCODED_BYTES * 8) {
    throw new Error("Raster lane does not have enough modules for the largest codec.");
  }
}

assertRasterConstants();
