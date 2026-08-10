import type { RasterBootstrap } from "../shared/raster-bootstrap";
import { RasterLockController, type RasterFailureKind } from "../shared/raster-lock";
import type { RasterQuadrilateral } from "../shared/raster-sampler";
import { bootstrapQrRasterBounds } from "../shared/raster-sampler";
import { RASTER_BOOTSTRAP_QR_MODULES } from "../shared/raster-bootstrap-display";
import { RollingRasterMetrics, type RasterMetricSnapshot } from "../shared/raster-metrics";
import { createRasterWorker } from "./raster-worker-factory";
import { parseRasterPackets, type ParsedRasterPacket } from "./raster-receive";
import type {
  RasterWorkerFrameJob,
  RasterWorkerGrayJob,
  RasterWorkerFrameResult,
  RasterWorkerConfig,
  RasterWorkerLockJob,
} from "./raster-worker";
import {
  RasterWebGlSampler,
  type RasterWebGlResult,
} from "./raster-webgl";

export type RasterFrameRoute = "qr" | "raster" | "drop";

export interface RasterClientDiagnostics {
  readonly state: string;
  readonly profileName: string | undefined;
  readonly configLabel: string | undefined;
  readonly laneSuccess: number;
  readonly locatorRejected: number;
  readonly rsRejected: number;
  readonly phaseRejected: number;
  readonly referenceRejected: number;
  readonly envelopeRejected: number;
  readonly configRejected: number;
  readonly packetRejected: number;
  readonly relockCount: number;
  readonly duplicateCandidates: number;
  readonly replacedCandidates: number;
  readonly trackingRuns: number;
  readonly samplingPath: string | undefined;
  readonly rates: RasterMetricSnapshot;
}

export interface RasterVideoSampler {
  sample(
    source: TexImageSource,
    quadrilateral: RasterQuadrilateral,
    targetSize?: number,
    sourceBounds?: { readonly min: number; readonly max: number },
  ): RasterWebGlResult;
  dispose(): void;
}

export interface RasterPacketGateResult {
  readonly packets: ParsedRasterPacket[];
  readonly streamKey: string | undefined;
  readonly rejected: number;
}

export class RasterReceiveClient {
  private readonly lockState = new RasterLockController();
  private worker: Worker | null = null;
  private workerGeneration = 0;
  private busy = false;
  private videoSampler: RasterVideoSampler | null = null;
  private quadrilateral: RasterQuadrilateral | undefined;
  private samplingPath: string | undefined;
  private laneSuccess = 0;
  private locatorRejected = 0;
  private rsRejected = 0;
  private phaseRejected = 0;
  private referenceRejected = 0;
  private envelopeRejected = 0;
  private configRejected = 0;
  private packetRejected = 0;
  private streamKey: string | undefined;
  private duplicateCandidates = 0;
  private replacedCandidates = 0;
  private trackingRuns = 0;
  private readonly metrics = new RollingRasterMetrics();

  constructor(
    private readonly onPackets: (frames: ParsedRasterPacket[], now: number) => void,
    private readonly createVideoSampler: () => RasterVideoSampler = () => new RasterWebGlSampler(),
  ) {}

  get diagnostics(): RasterClientDiagnostics {
    const snapshot = this.lockState.snapshot;
    const bootstrap = this.lockState.activeBootstrap;
    return {
      state: snapshot.state,
      profileName: snapshot.profileName,
      configLabel: bootstrap === undefined ? undefined :
        `${bootstrap.fps}帧/秒 · ${bootstrap.blockLen}字节/路 · RS×${bootstrap.codec.rsCodewords}`,
      laneSuccess: this.laneSuccess,
      locatorRejected: this.locatorRejected,
      rsRejected: this.rsRejected,
      phaseRejected: this.phaseRejected,
      referenceRejected: this.referenceRejected,
      envelopeRejected: this.envelopeRejected,
      configRejected: this.configRejected,
      packetRejected: this.packetRejected,
      relockCount: snapshot.relockCount,
      duplicateCandidates: this.duplicateCandidates,
      replacedCandidates: this.replacedCandidates,
      trackingRuns: this.trackingRuns,
      samplingPath: this.samplingPath,
      rates: this.metrics.snapshot(performance.now()),
    };
  }

  lock(
    bootstrap: RasterBootstrap,
    quadrilateral: RasterQuadrilateral,
    qrVersion: number,
    now: number,
  ): void {
    this.lockState.observeBootstrap(bootstrap, quadrilateral, now);
    this.streamKey = undefined;
    this.destroyWorker();
    this.quadrilateral = quadrilateral;
    try {
      this.videoSampler = this.createVideoSampler();
      this.samplingPath = "WebGL2 就绪";
    } catch {
      this.videoSampler = null;
      this.samplingPath = "CPU RGBA（WebGL2 不可用）";
    }
    const generation = ++this.workerGeneration;
    const worker = createRasterWorker();
    this.worker = worker;
    worker.onmessage = (event: MessageEvent<RasterWorkerFrameResult>) => {
      if (this.worker !== worker || generation !== this.workerGeneration) return;
      this.busy = false;
      this.handleResult(event.data);
    };
    worker.onerror = () => {
      if (this.worker !== worker || generation !== this.workerGeneration) return;
      this.busy = false;
      this.lockState.observeRasterFailure("locator", performance.now());
    };
    const config = workerConfig(bootstrap);
    const message: RasterWorkerLockJob = { type: "lock", quadrilateral, qrVersion, config };
    worker.postMessage(message);
  }

  routeFrame(now: number, calibrationRunning: boolean): RasterFrameRoute {
    const before = this.lockState.state;
    const state = this.lockState.tick(now);
    if (before !== "QR_ACQUIRE" && state === "QR_ACQUIRE") this.destroyWorker();
    if (state !== "RASTER_LOCKED" || calibrationRunning) return "qr";
    return this.busy || !this.worker ? "drop" : "raster";
  }

  submitSource(source: TexImageSource, id: number): boolean {
    const bootstrap = this.lockState.activeBootstrap;
    if (this.busy || !this.worker || !bootstrap || !this.videoSampler || !this.quadrilateral) return false;
    let sampled: RasterWebGlResult;
    try {
      sampled = this.videoSampler.sample(
        source,
        this.quadrilateral,
        undefined,
        bootstrapQrRasterBounds(RASTER_BOOTSTRAP_QR_MODULES),
      );
    } catch {
      this.videoSampler.dispose();
      this.videoSampler = null;
      this.samplingPath = "CPU RGBA（WebGL2 已回退）";
      return false;
    }
    this.samplingPath = `WebGL2 ${sampled.diagnostics.path.toUpperCase()}`;
    const grayBuffer = sampled.gray.buffer as ArrayBuffer;
    const job: RasterWorkerGrayJob = {
      type: "gray",
      id,
      buf: grayBuffer,
      w: sampled.width,
      h: sampled.height,
      samplingMs: sampled.diagnostics.uploadMs + sampled.diagnostics.warpMs + sampled.diagnostics.readbackMs,
      config: workerConfig(bootstrap),
    };
    this.busy = true;
    this.worker.postMessage(job, [grayBuffer]);
    return true;
  }

  submit(image: ImageData, id: number): boolean {
    const bootstrap = this.lockState.activeBootstrap;
    if (this.busy || !this.worker || !bootstrap) return false;
    const job: RasterWorkerFrameJob = {
      type: "frame",
      id,
      buf: image.data.buffer,
      w: image.width,
      h: image.height,
      config: workerConfig(bootstrap),
    };
    this.busy = true;
    this.samplingPath = this.samplingPath?.startsWith("CPU")
      ? this.samplingPath
      : "CPU RGBA";
    this.worker.postMessage(job, [image.data.buffer]);
    return true;
  }

  reset(): void {
    this.destroyWorker();
    this.lockState.reset();
    this.laneSuccess = 0;
    this.locatorRejected = 0;
    this.rsRejected = 0;
    this.phaseRejected = 0;
    this.referenceRejected = 0;
    this.envelopeRejected = 0;
    this.configRejected = 0;
    this.packetRejected = 0;
    this.duplicateCandidates = 0;
    this.replacedCandidates = 0;
    this.trackingRuns = 0;
    this.samplingPath = undefined;
    this.metrics.reset();
    this.streamKey = undefined;
  }

  recordEffectiveBytes(bytes: number, now: number): void {
    this.metrics.recordEffectiveBytes(bytes, now);
  }

  private handleResult(frame: RasterWorkerFrameResult): void {
    if (this.lockState.state === "QR_ACQUIRE") return;
    const now = performance.now();
    this.laneSuccess = frame.laneSuccess;
    this.locatorRejected += frame.locatorRejected;
    this.rsRejected += frame.rsRejected;
    this.phaseRejected += frame.phaseRejected;
    this.referenceRejected += frame.referenceRejected;
    this.envelopeRejected += frame.envelopeRejected;
    if (frame.duplicateCandidate) this.duplicateCandidates++;
    if (frame.replacedCandidate) this.replacedCandidates++;
    if (frame.trackingPerformed) this.trackingRuns++;
    this.metrics.recordFrame(frame, now);
    let failure: RasterFailureKind | undefined;
    if (frame.configRejected) {
      this.configRejected += frame.configRejected;
      failure = "config";
    } else if (frame.locatorRejected) failure = "locator";
    else if (frame.phaseRejected) failure = "phase";
    else if (frame.referenceRejected) failure = "reference";
    const bootstrap = this.lockState.activeBootstrap;
    if (bootstrap === undefined) return;
    const gated = gateRasterPackets(parseRasterPackets(frame.packets), bootstrap, this.streamKey);
    this.streamKey = gated.streamKey;
    this.packetRejected += gated.rejected;
    if (gated.rejected > 0 && failure === undefined) failure = "packet";
    if (failure) this.lockState.observeRasterFailure(failure, now);
    else this.lockState.observeRasterSuccess(now);
    if (gated.packets.length > 0) this.onPackets(gated.packets, now);
  }

  private destroyWorker(): void {
    this.workerGeneration++;
    this.worker?.terminate();
    this.worker = null;
    this.busy = false;
    this.videoSampler?.dispose();
    this.videoSampler = null;
    this.quadrilateral = undefined;
  }
}

function workerConfig(bootstrap: RasterBootstrap): RasterWorkerConfig {
  return {
    profileId: bootstrap.profile.id,
    fps: bootstrap.fps,
    blockLen: bootstrap.blockLen,
    codec: bootstrap.codec,
  };
}

function streamIdentityKey(packet: ParsedRasterPacket): string {
  const h = packet.header;
  return `${h.sessionId}:${h.k}:${h.blockLen}:${h.totalLen}:${h.payloadFnv}`;
}

export function gateRasterPackets(
  candidates: readonly ParsedRasterPacket[],
  bootstrap: RasterBootstrap,
  streamKey: string | undefined,
): RasterPacketGateResult {
  const packets: ParsedRasterPacket[] = [];
  let rejected = 0;
  let nextStreamKey = streamKey;
  for (const packet of candidates) {
    if (packet.header.blockLen !== bootstrap.blockLen || packet.header.sessionId !== bootstrap.sessionId) {
      rejected++;
      continue;
    }
    const identity = streamIdentityKey(packet);
    if (nextStreamKey === undefined) nextStreamKey = identity;
    if (nextStreamKey !== identity) {
      rejected++;
      continue;
    }
    packets.push(packet);
  }
  return { packets, streamKey: nextStreamKey, rejected };
}
