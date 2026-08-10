import type { RasterBootstrap } from "../shared/raster-bootstrap";
import { RasterLockController, type RasterFailureKind } from "../shared/raster-lock";
import type { RasterQuadrilateral } from "../shared/raster-sampler";
import { createRasterWorker } from "./raster-worker-factory";
import { parseRasterPackets, type ParsedRasterPacket } from "./raster-receive";
import type {
  RasterWorkerFrameJob,
  RasterWorkerFrameResult,
  RasterWorkerLockJob,
} from "./raster-worker";

export type RasterFrameRoute = "qr" | "raster" | "drop";

export interface RasterClientDiagnostics {
  readonly state: string;
  readonly profileName: string | undefined;
  readonly laneSuccess: number;
  readonly rsRejected: number;
  readonly phaseRejected: number;
  readonly relockCount: number;
}

export class RasterReceiveClient {
  private readonly lockState = new RasterLockController();
  private worker: Worker | null = null;
  private workerGeneration = 0;
  private busy = false;
  private probeCounter = 0;
  private laneSuccess = 0;
  private rsRejected = 0;
  private phaseRejected = 0;

  constructor(private readonly onPackets: (frames: ParsedRasterPacket[], now: number) => void) {}

  get diagnostics(): RasterClientDiagnostics {
    const snapshot = this.lockState.snapshot;
    return {
      state: snapshot.state,
      profileName: snapshot.profileName,
      laneSuccess: this.laneSuccess,
      rsRejected: this.rsRejected,
      phaseRejected: this.phaseRejected,
      relockCount: snapshot.relockCount,
    };
  }

  lock(
    bootstrap: RasterBootstrap,
    quadrilateral: RasterQuadrilateral,
    qrVersion: number,
    now: number,
  ): void {
    this.lockState.observeBootstrap(bootstrap, quadrilateral, now);
    this.destroyWorker();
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
    const message: RasterWorkerLockJob = { type: "lock", quadrilateral, qrVersion };
    worker.postMessage(message);
  }

  routeFrame(now: number, calibrationRunning: boolean): RasterFrameRoute {
    const before = this.lockState.state;
    const state = this.lockState.tick(now);
    if (before !== "QR_ACQUIRE" && state === "QR_ACQUIRE") this.destroyWorker();
    if (state !== "RASTER_LOCKED" || calibrationRunning) return "qr";
    this.probeCounter++;
    if (this.probeCounter % 10 === 0) return "qr";
    return this.busy || !this.worker ? "drop" : "raster";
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
      profileId: bootstrap.profile.id,
    };
    this.busy = true;
    this.worker.postMessage(job, [image.data.buffer]);
    return true;
  }

  reset(): void {
    this.destroyWorker();
    this.lockState.reset();
    this.laneSuccess = 0;
    this.rsRejected = 0;
    this.phaseRejected = 0;
  }

  private handleResult(frame: RasterWorkerFrameResult): void {
    if (this.lockState.state === "QR_ACQUIRE") return;
    const now = performance.now();
    this.laneSuccess = frame.laneSuccess;
    this.rsRejected += frame.rsRejected;
    this.phaseRejected += frame.phaseRejected;
    let failure: RasterFailureKind | undefined;
    if (frame.locatorRejected) failure = "locator";
    else if (frame.phaseRejected) failure = "phase";
    else if (frame.referenceRejected) failure = "reference";
    if (failure) this.lockState.observeRasterFailure(failure, now);
    else this.lockState.observeRasterSuccess(now);
    const parsed = parseRasterPackets(frame.packets);
    if (parsed.length > 0) this.onPackets(parsed, now);
  }

  private destroyWorker(): void {
    this.workerGeneration++;
    this.worker?.terminate();
    this.worker = null;
    this.busy = false;
    this.probeCounter = 0;
  }
}
