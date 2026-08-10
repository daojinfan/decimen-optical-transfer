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
  rasterCodecFor,
  type RasterCodec,
  type RasterBlockLength,
  type RasterFps,
  type RasterProfile,
} from "../shared/raster-profile";
import {
  RasterSampler,
  type RasterQuadrilateral,
  type RasterSampleDiagnostics,
} from "../shared/raster-sampler";
import { RasterGraySampler } from "../shared/raster-gray";
import {
  RasterPhaseSelector,
  type RasterPhaseCandidate,
} from "../shared/raster-phase";
import {
  RASTER_BOOTSTRAP_QR_MODULES,
  RASTER_BOOTSTRAP_QR_VERSION,
} from "../shared/raster-bootstrap-display";

export interface RasterWorkerFrameResult {
  readonly type: "frame";
  readonly id: number;
  readonly displayTick: number | undefined;
  readonly observedDisplayTick: number | undefined;
  readonly packets: Uint8Array[];
  readonly laneSuccess: number;
  readonly locatorRejected: number;
  readonly phaseRejected: number;
  readonly referenceRejected: number;
  readonly rsRejected: number;
  readonly envelopeRejected: number;
  readonly configRejected: number;
  readonly diagnostics: RasterSampleDiagnostics;
  readonly quadrilateral: RasterQuadrilateral | undefined;
  readonly uniqueTick: boolean;
  readonly duplicateCandidate: boolean;
  readonly replacedCandidate: boolean;
  readonly trackingPerformed: boolean;
  readonly candidateDisposition: "rejected" | "buffered" | "duplicate" | "replaced" | "committed";
  readonly timings: RasterWorkerTimings;
}

export interface RasterWorkerTimings {
  readonly samplingMs: number;
  readonly phaseReferenceMs: number;
  readonly rsEnvelopeMs: number;
  readonly totalMs: number;
}

export interface RasterWorkerFrameJob {
  readonly type: "frame";
  readonly id: number;
  readonly buf: ArrayBuffer;
  readonly w: number;
  readonly h: number;
  readonly config: RasterWorkerConfig;
}

export interface RasterWorkerGrayJob {
  readonly type: "gray";
  readonly id: number;
  readonly buf: ArrayBuffer;
  readonly w: number;
  readonly h: number;
  readonly samplingMs: number;
  readonly config: RasterWorkerConfig;
}

export interface RasterWorkerConfig {
  readonly profileId: number;
  readonly fps: RasterFps;
  readonly blockLen: RasterBlockLength;
  readonly codec: RasterCodec;
}

export interface RasterWorkerLockJob {
  readonly type: "lock";
  readonly quadrilateral: RasterQuadrilateral;
  readonly qrVersion: number;
  readonly config: RasterWorkerConfig;
}

export interface RasterWorkerResetJob { readonly type: "reset"; }
export type RasterWorkerJob =
  RasterWorkerFrameJob | RasterWorkerGrayJob | RasterWorkerLockJob | RasterWorkerResetJob;

export function decodeSampledRaster(
  raster: LogicalRaster,
  profile: RasterProfile,
  id = 0,
  diagnostics: RasterSampleDiagnostics = { locatorScore: 1, referenceContrast: 255, referenceMismatches: 0 },
): RasterWorkerFrameResult {
  const started = performance.now();
  const result: MutableResult = emptyResult(id, diagnostics);
  const qualityStarted = performance.now();
  try {
    result.displayTick = readRasterDisplayTick(raster);
    result.observedDisplayTick = result.displayTick;
    result.uniqueTick = true;
  } catch {
    result.phaseRejected = 1;
    result.timings.phaseReferenceMs = performance.now() - qualityStarted;
    finishTiming(result, started);
    return result;
  }
  try {
    validateRasterReferences(raster);
  } catch {
    result.referenceRejected = 1;
    result.timings.phaseReferenceMs = performance.now() - qualityStarted;
    finishTiming(result, started);
    return result;
  }
  result.timings.phaseReferenceMs = performance.now() - qualityStarted;
  const rsStarted = performance.now();
  decodeRasterLanes(raster, profile, result);
  result.timings.rsEnvelopeMs = performance.now() - rsStarted;
  result.candidateDisposition = "committed";
  finishTiming(result, started);
  return result;
}

function decodeRasterLanes(raster: LogicalRaster, profile: RasterProfile, result: MutableResult): void {
  for (let lane = 0; lane < RASTER_LANE_COUNT; lane++) {
    try {
      result.packets.push(decodeRasterLane(extractLane(raster, lane), profile, lane));
      result.laneSuccess++;
    } catch (error) {
      if (error instanceof Error && /Reed-Solomon|codeword/i.test(error.message)) result.rsRejected++;
      else result.envelopeRejected++;
    }
  }
}

export const RASTER_TRACKING_UNIQUE_TICK_INTERVAL = 4;

interface BufferedRasterCandidate extends RasterPhaseCandidate {
  readonly raster: LogicalRaster;
  readonly diagnostics: RasterSampleDiagnostics;
  readonly quadrilateral: RasterQuadrilateral | undefined;
}

export class RasterFrameProcessor {
  readonly sampler = new RasterSampler();
  readonly graySampler = new RasterGraySampler();
  private readonly candidates = new RasterPhaseSelector<BufferedRasterCandidate>();
  private lastObservedTick: number | undefined;
  private uniqueTicksSinceTracking = 0;
  private forceTracking = true;

  constructor(private readonly trackingInterval = RASTER_TRACKING_UNIQUE_TICK_INTERVAL) {
    if (!Number.isInteger(trackingInterval) || trackingInterval < 1) {
      throw new RangeError("Raster tracking interval must be a positive integer.");
    }
  }

  lock(quadrilateral: RasterQuadrilateral, qrModules?: number): void {
    if (qrModules === undefined) this.sampler.lock(quadrilateral);
    else this.sampler.lockBootstrap(quadrilateral, qrModules);
    this.resetPhaseState();
  }
  reset(): void {
    this.sampler.reset();
    this.resetPhaseState();
  }

  process(image: RasterRgbaFixture, profile: RasterProfile, id = 0): RasterWorkerFrameResult {
    const started = performance.now();
    const result = emptyResult(id, this.sampler.diagnostics);
    let tracking = this.forceTracking;
    let sample = this.sample(image, tracking, result);
    if (!sample && !tracking) {
      tracking = true;
      sample = this.sample(image, true, result);
    }
    result.trackingPerformed = tracking;
    if (!sample) return this.rejectSample(result, started);

    let tick = this.inspectCandidate(sample.raster, result);
    if (tick === undefined && !tracking) {
      tracking = true;
      clearQualityRejections(result);
      sample = this.sample(image, true, result);
      tick = sample ? this.inspectCandidate(sample.raster, result) : undefined;
      result.trackingPerformed = true;
    }
    if (tick === undefined || !sample) return this.rejectSample(result, started);

    let uniqueTick = tick !== this.lastObservedTick;
    if (!tracking && uniqueTick && this.uniqueTicksSinceTracking + 1 >= this.trackingInterval) {
      tracking = true;
      clearQualityRejections(result);
      const trackedSample = this.sample(image, true, result);
      const trackedTick = trackedSample ? this.inspectCandidate(trackedSample.raster, result) : undefined;
      if (trackedTick === undefined || !trackedSample) return this.rejectSample(result, started);
      sample = trackedSample;
      tick = trackedTick;
      uniqueTick = tick !== this.lastObservedTick;
      result.trackingPerformed = true;
    }

    this.forceTracking = false;
    if (tracking) this.uniqueTicksSinceTracking = 0;
    if (uniqueTick) {
      this.lastObservedTick = tick;
      if (!tracking) this.uniqueTicksSinceTracking++;
    }

    return this.ingestCandidate(sample, tick, profile, result, started);
  }

  processGray(
    gray: Uint8Array,
    width: number,
    height: number,
    profile: RasterProfile,
    id = 0,
    upstreamSamplingMs = 0,
  ): RasterWorkerFrameResult {
    const started = performance.now();
    const result = emptyResult(id, this.graySampler.diagnostics);
    result.timings.samplingMs = upstreamSamplingMs;
    const samplingStarted = performance.now();
    const sample = this.graySampler.sampleDetailed(gray, width, height);
    result.timings.samplingMs += performance.now() - samplingStarted;
    if (!sample) {
      this.forceTracking = true;
      result.diagnostics = this.graySampler.diagnostics;
      switch (this.graySampler.diagnostics.rejectReason) {
        case "dimensions": result.configRejected = 1; break;
        case "contrast":
        case "references": result.referenceRejected = 1; break;
        default: result.locatorRejected = 1;
      }
      finishTiming(result, started);
      return result;
    }
    const tick = this.inspectCandidate(sample.raster, result);
    if (tick === undefined) {
      finishTiming(result, started);
      return result;
    }
    return this.ingestCandidate(sample, tick, profile, result, started);
  }

  private ingestCandidate(
    sample: { readonly raster: LogicalRaster; readonly diagnostics: RasterSampleDiagnostics },
    tick: number,
    profile: RasterProfile,
    result: MutableResult,
    started: number,
  ): RasterWorkerFrameResult {
    const candidate: BufferedRasterCandidate = {
      displayTick: tick,
      raster: sample.raster,
      diagnostics: sample.diagnostics,
      quadrilateral: this.sampler.currentQuadrilateral,
      quality: sample.diagnostics,
    };
    const selection = this.candidates.ingest(candidate);
    result.observedDisplayTick = tick;
    result.uniqueTick = selection.uniqueTick;
    result.duplicateCandidate = !selection.uniqueTick;
    result.replacedCandidate = selection.replaced;
    result.diagnostics = sample.diagnostics;
    result.quadrilateral = candidate.quadrilateral;
    result.candidateDisposition = selection.uniqueTick ? "buffered" : selection.replaced ? "replaced" : "duplicate";
    if (selection.committed) {
      const rsStarted = performance.now();
      decodeRasterLanes(selection.committed.raster, profile, result);
      result.timings.rsEnvelopeMs += performance.now() - rsStarted;
      result.displayTick = selection.committed.displayTick;
      result.diagnostics = selection.committed.diagnostics;
      result.quadrilateral = selection.committed.quadrilateral;
      result.candidateDisposition = "committed";
    }
    finishTiming(result, started);
    return result;
  }

  private sample(
    image: RasterRgbaFixture,
    trackLocators: boolean,
    result: MutableResult,
  ): ReturnType<RasterSampler["sampleDetailed"]> {
    const started = performance.now();
    const sample = this.sampler.sampleDetailed(image, { trackLocators });
    result.timings.samplingMs += performance.now() - started;
    return sample;
  }

  private inspectCandidate(raster: LogicalRaster, result: MutableResult): number | undefined {
    const started = performance.now();
    try {
      const tick = readRasterDisplayTick(raster);
      validateRasterReferences(raster);
      return tick;
    } catch (error) {
      if (error instanceof Error && /phase/i.test(error.message)) result.phaseRejected = 1;
      else result.referenceRejected = 1;
      return undefined;
    } finally {
      result.timings.phaseReferenceMs += performance.now() - started;
    }
  }

  private rejectSample(result: MutableResult, started: number): RasterWorkerFrameResult {
    this.forceTracking = true;
    result.diagnostics = this.sampler.diagnostics;
    if (result.phaseRejected === 0 && result.referenceRejected === 0) {
      if (
        result.diagnostics.referenceContrast > 0 &&
        (result.diagnostics.referenceContrast < 14 || result.diagnostics.referenceMismatches > 0)
      ) result.referenceRejected = 1;
      else result.locatorRejected = 1;
    }
    finishTiming(result, started);
    return result;
  }

  private resetPhaseState(): void {
    this.candidates.reset();
    this.lastObservedTick = undefined;
    this.uniqueTicksSinceTracking = 0;
    this.forceTracking = true;
  }
}

type MutableResult = {
  type: "frame";
  id: number;
  displayTick: number | undefined;
  observedDisplayTick: number | undefined;
  packets: Uint8Array[];
  laneSuccess: number;
  locatorRejected: number;
  phaseRejected: number;
  referenceRejected: number;
  rsRejected: number;
  envelopeRejected: number;
  configRejected: number;
  diagnostics: RasterSampleDiagnostics;
  quadrilateral: RasterQuadrilateral | undefined;
  uniqueTick: boolean;
  duplicateCandidate: boolean;
  replacedCandidate: boolean;
  trackingPerformed: boolean;
  candidateDisposition: RasterWorkerFrameResult["candidateDisposition"];
  timings: { samplingMs: number; phaseReferenceMs: number; rsEnvelopeMs: number; totalMs: number };
};

function emptyResult(id: number, diagnostics: RasterSampleDiagnostics): MutableResult {
  return {
    type: "frame", id, displayTick: undefined, observedDisplayTick: undefined, packets: [], laneSuccess: 0,
    locatorRejected: 0, phaseRejected: 0, referenceRejected: 0,
    rsRejected: 0, envelopeRejected: 0, diagnostics, quadrilateral: undefined,
    configRejected: 0,
    uniqueTick: false, duplicateCandidate: false, replacedCandidate: false,
    trackingPerformed: false, candidateDisposition: "rejected",
    timings: { samplingMs: 0, phaseReferenceMs: 0, rsEnvelopeMs: 0, totalMs: 0 },
  };
}

function clearQualityRejections(result: MutableResult): void {
  result.locatorRejected = 0;
  result.phaseRejected = 0;
  result.referenceRejected = 0;
}

function finishTiming(result: MutableResult, started: number): void {
  result.timings.totalMs = performance.now() - started;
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

function sameCodec(left: RasterCodec | undefined, right: RasterCodec | undefined): boolean {
  if (left === undefined || right === undefined) return false;
  return left.kind === right.kind && left.version === right.version &&
    left.formatId === right.formatId && left.rsCodewords === right.rsCodewords &&
    left.dataBytes === right.dataBytes && left.encodedBytes === right.encodedBytes &&
    left.packetBytes === right.packetBytes;
}

export function resolveRasterWorkerConfig(config: RasterWorkerConfig | undefined): RasterProfile | null {
  if (config === undefined) return null;
  const profile = rasterProfileById(config.profileId);
  if (profile === null || profile.fps !== config.fps || profile.blockLen !== config.blockLen) return null;
  return sameCodec(rasterCodecFor(profile), config.codec) ? profile : null;
}

const workerScope = typeof self === "undefined" ? undefined : self as unknown as {
  onmessage: ((event: MessageEvent<RasterWorkerJob>) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
};

if (workerScope) {
  const processor = new RasterFrameProcessor();
  let activeConfig: RasterWorkerConfig | undefined;
  let activeProfile: RasterProfile | undefined;
  workerScope.onmessage = (event) => {
    const job = event.data;
    if (job.type === "lock") {
      const profile = resolveRasterWorkerConfig(job.config);
      if (profile !== null && job.qrVersion === RASTER_BOOTSTRAP_QR_VERSION) {
        processor.lock(job.quadrilateral, RASTER_BOOTSTRAP_QR_MODULES);
        activeConfig = job.config;
        activeProfile = profile;
      } else {
        processor.reset();
        activeConfig = undefined;
        activeProfile = undefined;
      }
      return;
    }
    if (job.type === "reset") {
      processor.reset();
      activeConfig = undefined;
      activeProfile = undefined;
      return;
    }
    const profile = activeProfile !== undefined && activeConfig !== undefined &&
      resolveRasterWorkerConfig(job.config) !== null && sameConfig(activeConfig, job.config)
      ? activeProfile
      : null;
    const result = profile === null
      ? { ...emptyResult(job.id, processor.sampler.diagnostics), configRejected: 1 }
      : job.type === "gray"
        ? processor.processGray(
            new Uint8Array(job.buf), job.w, job.h, profile, job.id, job.samplingMs,
          )
        : processor.process(
            { width: job.w, height: job.h, data: new Uint8ClampedArray(job.buf) },
            profile,
            job.id,
          );
    workerScope.postMessage(result, result.packets.map((packet) => packet.buffer));
  };
}

function sameConfig(left: RasterWorkerConfig | undefined, right: RasterWorkerConfig | undefined): boolean {
  if (left === undefined || right === undefined) return false;
  return left.profileId === right.profileId && left.fps === right.fps &&
    left.blockLen === right.blockLen && sameCodec(left.codec, right.codec);
}
