import type { RasterBootstrap } from "./raster-bootstrap";
import type { RasterQuadrilateral } from "./raster-sampler";

export type RasterReceiveState = "QR_ACQUIRE" | "RASTER_LOCKED" | "RASTER_RECOVERING";
export type RasterFailureKind = "locator" | "phase" | "reference" | "config" | "packet";

export interface RasterLockSnapshot {
  readonly state: RasterReceiveState;
  /** Legacy internal profile key; user-facing labels use profileLabel/configLabel. */
  readonly profileName: string | undefined;
  readonly profileLabel: string | undefined;
  readonly sessionId: number | undefined;
  readonly epoch: number | undefined;
  readonly quadrilateral: RasterQuadrilateral | undefined;
  readonly consecutiveFailures: number;
  readonly relockCount: number;
}

export interface RasterLockOptions {
  readonly failureThreshold?: number;
  readonly staleAfterMs?: number;
  readonly recoveryTimeoutMs?: number;
}

/** Pure receiver lock policy. Camera and worker lifecycles stay with the caller;
 * supplying time explicitly keeps recovery behavior deterministic in tests. */
export class RasterLockController {
  private receiveState: RasterReceiveState = "QR_ACQUIRE";
  private bootstrap: RasterBootstrap | undefined;
  private quad: RasterQuadrilateral | undefined;
  private failures = 0;
  private lastRasterSuccessAt = 0;
  private recoveringAt = 0;
  private relocks = 0;
  private readonly failureThreshold: number;
  private readonly staleAfterMs: number;
  private readonly recoveryTimeoutMs: number;

  constructor(options: RasterLockOptions = {}) {
    this.failureThreshold = options.failureThreshold ?? 3;
    this.staleAfterMs = options.staleAfterMs ?? 1_000;
    this.recoveryTimeoutMs = options.recoveryTimeoutMs ?? 1_750;
    if (!Number.isInteger(this.failureThreshold) || this.failureThreshold < 1) {
      throw new RangeError("Raster failure threshold must be a positive integer.");
    }
    if (!(this.staleAfterMs > 0) || !(this.recoveryTimeoutMs > 0)) {
      throw new RangeError("Raster lock timeouts must be positive.");
    }
  }

  get state(): RasterReceiveState { return this.receiveState; }
  get activeBootstrap(): RasterBootstrap | undefined { return this.bootstrap; }
  get quadrilateral(): RasterQuadrilateral | undefined { return this.quad && cloneQuad(this.quad); }
  get snapshot(): RasterLockSnapshot {
    return {
      state: this.receiveState,
      profileName: this.bootstrap?.profile.name,
      profileLabel: this.bootstrap === undefined ? undefined :
        `${this.bootstrap.fps}帧/秒 · ${this.bootstrap.blockLen}字节/路 · RS×${this.bootstrap.codec.rsCodewords}`,
      sessionId: this.bootstrap?.sessionId,
      epoch: this.bootstrap?.epoch,
      quadrilateral: this.quadrilateral,
      consecutiveFailures: this.failures,
      relockCount: this.relocks,
    };
  }

  observeBootstrap(bootstrap: RasterBootstrap, quadrilateral: RasterQuadrilateral, now: number): void {
    if (!Number.isFinite(now)) throw new RangeError("Raster lock timestamp is invalid.");
    if (this.receiveState === "RASTER_RECOVERING") this.relocks++;
    this.bootstrap = bootstrap;
    this.quad = cloneQuad(quadrilateral);
    this.receiveState = "RASTER_LOCKED";
    this.failures = 0;
    this.lastRasterSuccessAt = now;
    this.recoveringAt = 0;
  }

  observeRasterSuccess(now: number): void {
    if (!this.bootstrap || this.receiveState === "QR_ACQUIRE") return;
    this.receiveState = "RASTER_LOCKED";
    this.failures = 0;
    this.lastRasterSuccessAt = now;
    this.recoveringAt = 0;
  }

  observeRasterFailure(_kind: RasterFailureKind, now: number): void {
    if (this.receiveState !== "RASTER_LOCKED") return;
    this.failures++;
    if (this.failures < this.failureThreshold) return;
    this.receiveState = "RASTER_RECOVERING";
    this.recoveringAt = now;
  }

  tick(now: number): RasterReceiveState {
    if (this.receiveState === "RASTER_LOCKED" && now - this.lastRasterSuccessAt >= this.staleAfterMs) {
      this.receiveState = "RASTER_RECOVERING";
      this.recoveringAt = now;
    } else if (
      this.receiveState === "RASTER_RECOVERING" &&
      now - this.recoveringAt >= this.recoveryTimeoutMs
    ) {
      this.clear(false);
    }
    return this.receiveState;
  }

  reset(): void { this.clear(true); }

  private clear(resetDiagnostics: boolean): void {
    this.receiveState = "QR_ACQUIRE";
    this.bootstrap = undefined;
    this.quad = undefined;
    this.failures = 0;
    this.lastRasterSuccessAt = 0;
    this.recoveringAt = 0;
    if (resetDiagnostics) this.relocks = 0;
  }
}

function cloneQuad(q: RasterQuadrilateral): RasterQuadrilateral {
  return {
    topLeft: { ...q.topLeft },
    topRight: { ...q.topRight },
    bottomLeft: { ...q.bottomLeft },
    bottomRight: { ...q.bottomRight },
  };
}
