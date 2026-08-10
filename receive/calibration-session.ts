import {
  CalibrationAccumulator,
  recommendTransferProfile,
  type CalibrationMetrics,
  type CalibrationRecommendation,
  type ParsedCalibrationFrame,
} from "../shared/calibration";
import { CALIBRATION_PROFILE_MS, TRANSFER_PROFILES } from "../shared/transfer-profiles";

export const RECEIVE_CALIBRATION_TIMEOUT_MS = 30_000;
export const RECEIVE_CALIBRATION_MIN_MS = CALIBRATION_PROFILE_MS * TRANSFER_PROFILES.length;

export type CalibrationSessionPhase = "idle" | "running" | "complete";
export type CalibrationEndReason = "all-profiles" | "timeout" | "manual" | "file-frame";

export interface CalibrationScanMode {
  setCalibrationMode(enabled: boolean): void;
}

export interface CalibrationSessionSnapshot {
  readonly phase: CalibrationSessionPhase;
  readonly runId: number | undefined;
  readonly elapsedMs: number;
  readonly timeoutMs: number;
  readonly sampledProfiles: number;
  readonly metrics: readonly CalibrationMetrics[];
  readonly recommendation: CalibrationRecommendation | undefined;
  readonly endReason: CalibrationEndReason | undefined;
}

export interface CalibrationIngestResult {
  readonly started: boolean;
  readonly accepted: boolean;
  readonly completed: boolean;
  readonly snapshot: CalibrationSessionSnapshot;
}

/** Receiver-only calibration lifecycle. Time and scan-mode effects are injected
 * so protocol routing and timeout behavior stay testable without browser APIs. */
export class ReceiveCalibrationSession {
  private accumulator = new CalibrationAccumulator();
  private phase: CalibrationSessionPhase = "idle";
  private runId: number | undefined;
  private startedAt = 0;
  private completedAt = 0;
  private recommendation: CalibrationRecommendation | undefined;
  private endReason: CalibrationEndReason | undefined;

  constructor(
    private readonly scanMode: CalibrationScanMode,
    private readonly timeoutMs = RECEIVE_CALIBRATION_TIMEOUT_MS,
  ) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new RangeError("Calibration timeout must be positive.");
    }
  }

  get isRunning(): boolean {
    return this.phase === "running";
  }

  ingest(frame: ParsedCalibrationFrame, now: number): CalibrationIngestResult {
    let started = false;
    if (this.phase === "idle" || (this.phase === "complete" && frame.identity.runId !== this.runId)) {
      this.start(frame.identity.runId, now);
      started = true;
    }

    // A late frame from another display or an earlier run must not contaminate
    // the six profiles that make up the active recommendation.
    if (this.phase !== "running" || frame.identity.runId !== this.runId) {
      return { started, accepted: false, completed: false, snapshot: this.snapshot(now) };
    }

    const accepted = this.accumulator.add(frame);
    const completed = this.canCompleteAllProfiles(now);
    if (completed) this.complete(now, "all-profiles");
    return { started, accepted, completed, snapshot: this.snapshot(now) };
  }

  tick(now: number): CalibrationSessionSnapshot {
    if (this.phase === "running") {
      if (this.canCompleteAllProfiles(now)) this.complete(now, "all-profiles");
      else if (now - this.startedAt >= this.timeoutMs) this.complete(now, "timeout");
    }
    return this.snapshot(now);
  }

  finish(now: number, reason: Exclude<CalibrationEndReason, "all-profiles" | "timeout">): CalibrationSessionSnapshot {
    if (this.phase === "running") this.complete(now, reason);
    return this.snapshot(now);
  }

  snapshot(now: number): CalibrationSessionSnapshot {
    const metrics = this.accumulator.results();
    const end = this.phase === "complete" ? this.completedAt : now;
    return {
      phase: this.phase,
      runId: this.runId,
      elapsedMs: this.phase === "idle" ? 0 : Math.max(0, end - this.startedAt),
      timeoutMs: this.timeoutMs,
      sampledProfiles: metrics.filter((item) => item.uniqueCodes > 0).length,
      metrics,
      recommendation: this.recommendation,
      endReason: this.endReason,
    };
  }

  private start(runId: number, now: number): void {
    this.accumulator = new CalibrationAccumulator();
    this.phase = "running";
    this.runId = runId;
    this.startedAt = now;
    this.completedAt = 0;
    this.recommendation = undefined;
    this.endReason = undefined;
    this.scanMode.setCalibrationMode(true);
  }

  private sampledProfiles(): number {
    return this.accumulator.results().filter((item) => item.uniqueCodes > 0).length;
  }

  private canCompleteAllProfiles(now: number): boolean {
    return (
      now - this.startedAt >= RECEIVE_CALIBRATION_MIN_MS &&
      this.sampledProfiles() === TRANSFER_PROFILES.length
    );
  }

  private complete(now: number, reason: CalibrationEndReason): void {
    this.phase = "complete";
    this.completedAt = now;
    this.endReason = reason;
    this.recommendation = recommendTransferProfile(this.accumulator.results());
    this.scanMode.setCalibrationMode(false);
  }
}
