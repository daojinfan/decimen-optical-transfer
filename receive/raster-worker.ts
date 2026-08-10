import {
  decodeRasterLane,
  readRasterDisplayTick,
  validateRasterReferences,
  type LogicalRaster,
  type RasterRgbaFixture,
} from "../shared/raster-grid";
import {
  RASTER_CENTER_GAP_MODULES,
  RASTER_EDGE_MARGIN_MODULES,
  RASTER_LANE_COUNT,
  RASTER_LANE_MODULES,
  rasterProfileById,
  type RasterProfile,
} from "../shared/raster-profile";
import {
  RasterSampler,
  type RasterQuadrilateral,
  type RasterSampleDiagnostics,
} from "../shared/raster-sampler";
import {
  RASTER_BOOTSTRAP_QR_MODULES,
  RASTER_BOOTSTRAP_QR_VERSION,
} from "../shared/raster-bootstrap-display";

export interface RasterWorkerFrameResult {
  readonly type: "frame";
  readonly id: number;
  readonly displayTick: number | undefined;
  readonly packets: Uint8Array[];
  readonly laneSuccess: number;
  readonly locatorRejected: number;
  readonly phaseRejected: number;
  readonly referenceRejected: number;
  readonly rsRejected: number;
  readonly envelopeRejected: number;
  readonly diagnostics: RasterSampleDiagnostics;
  readonly quadrilateral: RasterQuadrilateral | undefined;
}

export interface RasterWorkerFrameJob {
  readonly type: "frame";
  readonly id: number;
  readonly buf: ArrayBuffer;
  readonly w: number;
  readonly h: number;
  readonly profileId: number;
}

export interface RasterWorkerLockJob {
  readonly type: "lock";
  readonly quadrilateral: RasterQuadrilateral;
  readonly qrVersion: number;
}

export interface RasterWorkerResetJob { readonly type: "reset"; }
export type RasterWorkerJob = RasterWorkerFrameJob | RasterWorkerLockJob | RasterWorkerResetJob;

export function decodeSampledRaster(
  raster: LogicalRaster,
  profile: RasterProfile,
  id = 0,
  diagnostics: RasterSampleDiagnostics = { locatorScore: 1, referenceContrast: 255, referenceMismatches: 0 },
): RasterWorkerFrameResult {
  const result: MutableResult = emptyResult(id, diagnostics);
  try {
    result.displayTick = readRasterDisplayTick(raster);
  } catch {
    result.phaseRejected = 1;
    return result;
  }
  try {
    validateRasterReferences(raster);
  } catch {
    result.referenceRejected = 1;
    return result;
  }
  for (let lane = 0; lane < RASTER_LANE_COUNT; lane++) {
    try {
      result.packets.push(decodeRasterLane(extractLane(raster, lane), profile, lane));
      result.laneSuccess++;
    } catch (error) {
      if (error instanceof Error && /Reed-Solomon|codeword/i.test(error.message)) result.rsRejected++;
      else result.envelopeRejected++;
    }
  }
  return result;
}

export class RasterFrameProcessor {
  readonly sampler = new RasterSampler();

  lock(quadrilateral: RasterQuadrilateral, qrModules?: number): void {
    if (qrModules === undefined) this.sampler.lock(quadrilateral);
    else this.sampler.lockBootstrap(quadrilateral, qrModules);
  }
  reset(): void { this.sampler.reset(); }

  process(image: RasterRgbaFixture, profile: RasterProfile, id = 0): RasterWorkerFrameResult {
    const sampled = this.sampler.sampleDetailed(image);
    if (!sampled) {
      const result = emptyResult(id, this.sampler.diagnostics);
      if (
        result.diagnostics.referenceContrast > 0 &&
        (result.diagnostics.referenceContrast < 14 || result.diagnostics.referenceMismatches > 0)
      ) result.referenceRejected = 1;
      else result.locatorRejected = 1;
      return result;
    }
    const result = decodeSampledRaster(sampled.raster, profile, id, sampled.diagnostics);
    return { ...result, quadrilateral: this.sampler.currentQuadrilateral };
  }
}

type MutableResult = {
  type: "frame";
  id: number;
  displayTick: number | undefined;
  packets: Uint8Array[];
  laneSuccess: number;
  locatorRejected: number;
  phaseRejected: number;
  referenceRejected: number;
  rsRejected: number;
  envelopeRejected: number;
  diagnostics: RasterSampleDiagnostics;
  quadrilateral: RasterQuadrilateral | undefined;
};

function emptyResult(id: number, diagnostics: RasterSampleDiagnostics): MutableResult {
  return {
    type: "frame", id, displayTick: undefined, packets: [], laneSuccess: 0,
    locatorRejected: 0, phaseRejected: 0, referenceRejected: 0,
    rsRejected: 0, envelopeRejected: 0, diagnostics, quadrilateral: undefined,
  };
}

function extractLane(raster: LogicalRaster, lane: number): Uint8Array {
  const column = lane & 1;
  const row = lane >>> 1;
  const pitch = RASTER_LANE_MODULES + RASTER_CENTER_GAP_MODULES;
  const originX = RASTER_EDGE_MARGIN_MODULES + column * pitch;
  const originY = RASTER_EDGE_MARGIN_MODULES + row * pitch;
  const modules = new Uint8Array(RASTER_LANE_MODULES ** 2);
  for (let y = 0; y < RASTER_LANE_MODULES; y++) {
    const source = (originY + y) * raster.size + originX;
    modules.set(raster.modules.subarray(source, source + RASTER_LANE_MODULES), y * RASTER_LANE_MODULES);
  }
  return modules;
}

const workerScope = typeof self === "undefined" ? undefined : self as unknown as {
  onmessage: ((event: MessageEvent<RasterWorkerJob>) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
};

if (workerScope) {
  const processor = new RasterFrameProcessor();
  workerScope.onmessage = (event) => {
    const job = event.data;
    if (job.type === "lock") {
      if (job.qrVersion === RASTER_BOOTSTRAP_QR_VERSION) {
        processor.lock(job.quadrilateral, RASTER_BOOTSTRAP_QR_MODULES);
      } else {
        processor.reset();
      }
      return;
    }
    if (job.type === "reset") { processor.reset(); return; }
    const profile = rasterProfileById(job.profileId);
    const result = profile === null
      ? emptyResult(job.id, processor.sampler.diagnostics)
      : processor.process({ width: job.w, height: job.h, data: new Uint8ClampedArray(job.buf) }, profile, job.id);
    workerScope.postMessage(result, result.packets.map((packet) => packet.buffer));
  };
}
