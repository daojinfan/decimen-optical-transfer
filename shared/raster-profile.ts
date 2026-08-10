export const RASTER_GRID_MODULES = 304;
export const RASTER_LANE_MODULES = 144;
export const RASTER_LANE_COUNT = 4;
export const RASTER_CENTER_GAP_MODULES = 8;

export const RASTER_EDGE_MARGIN_MODULES = 4;
export const RASTER_MARKER_MODULES = 12;

export const RASTER_RS_CODEWORDS = 9;
export const RASTER_RS_DATA_BYTES = 223;
export const RASTER_RS_ECC_BYTES = 32;
export const RASTER_RS_CODEWORD_BYTES = RASTER_RS_DATA_BYTES + RASTER_RS_ECC_BYTES;
export const RASTER_DATA_BYTES = RASTER_RS_CODEWORDS * RASTER_RS_DATA_BYTES;
export const RASTER_ENCODED_BYTES = RASTER_RS_CODEWORDS * RASTER_RS_CODEWORD_BYTES;
export const RASTER_ENVELOPE_HEADER_BYTES = 8;
export const RASTER_ENVELOPE_CRC_BYTES = 4;
export const RASTER_PACKET_MAX_BYTES =
  RASTER_DATA_BYTES - RASTER_ENVELOPE_HEADER_BYTES - RASTER_ENVELOPE_CRC_BYTES;
export const RASTER_FRAME_HEADER_BYTES = 20;
export const RASTER_FOUNTAIN_BLOCK_MAX_BYTES =
  RASTER_PACKET_MAX_BYTES - RASTER_FRAME_HEADER_BYTES;

export const enum RasterProfileId {
  H1 = 1,
  H2 = 2,
}

export interface RasterProfile {
  readonly id: RasterProfileId;
  readonly name: "H1" | "H2";
  readonly fps: 24 | 30;
  readonly lanes: typeof RASTER_LANE_COUNT;
  readonly packetBytesPerLane: typeof RASTER_PACKET_MAX_BYTES;
  readonly fountainBlockBytes: typeof RASTER_FOUNTAIN_BLOCK_MAX_BYTES;
  readonly payloadBytesPerSecond: number;
}

function makeProfile(id: RasterProfileId, name: "H1" | "H2", fps: 24 | 30): RasterProfile {
  return Object.freeze({
    id,
    name,
    fps,
    lanes: RASTER_LANE_COUNT,
    packetBytesPerLane: RASTER_PACKET_MAX_BYTES,
    fountainBlockBytes: RASTER_FOUNTAIN_BLOCK_MAX_BYTES,
    payloadBytesPerSecond: RASTER_FOUNTAIN_BLOCK_MAX_BYTES * fps * RASTER_LANE_COUNT,
  });
}

export const RASTER_PROFILES = Object.freeze({
  H1: makeProfile(RasterProfileId.H1, "H1", 24),
  H2: makeProfile(RasterProfileId.H2, "H2", 30),
});

export function rasterProfileById(id: number): RasterProfile | null {
  if (id === RasterProfileId.H1) return RASTER_PROFILES.H1;
  if (id === RasterProfileId.H2) return RASTER_PROFILES.H2;
  return null;
}

function assertProfileGeometry(): void {
  if (
    RASTER_EDGE_MARGIN_MODULES * 2 +
      RASTER_LANE_MODULES * 2 +
      RASTER_CENTER_GAP_MODULES !==
    RASTER_GRID_MODULES
  ) {
    throw new Error("Raster geometry constants do not fill the logical grid.");
  }
  if (RASTER_RS_CODEWORD_BYTES !== 255 || RASTER_DATA_BYTES !== 2007) {
    throw new Error("Raster RS capacity constants are inconsistent.");
  }
  if (RASTER_ENCODED_BYTES !== 2295 || RASTER_PACKET_MAX_BYTES !== 1995) {
    throw new Error("Raster envelope capacity constants are inconsistent.");
  }
  if (RASTER_FOUNTAIN_BLOCK_MAX_BYTES !== 1975) {
    throw new Error("Raster fountain capacity is inconsistent with packFrame().");
  }
  const availableModules = RASTER_LANE_MODULES ** 2 - RASTER_MARKER_MODULES ** 2;
  if (availableModules < RASTER_ENCODED_BYTES * 8) {
    throw new Error("Raster lane does not have enough data modules.");
  }
}

assertProfileGeometry();
