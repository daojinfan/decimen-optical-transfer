import type { RasterTransportConfig } from "./raster-profile";
import { RasterSchedule, type RasterScheduledTick } from "./raster-schedule";

const DEFAULT_REFRESH_HZ = 60;
const MIN_ESTIMATE_SAMPLES = 8;
const MAX_ESTIMATE_SAMPLES = 31;
const MAX_INTEGER_RATE_ERROR = 0.03;
const DEADLINE_EPSILON_MS = 0.25;

export interface RafRefreshObservation {
  readonly refreshHz: number;
  readonly refreshPeriodMs: number;
  readonly elapsedRefreshes: number;
  readonly stable: boolean;
}

/** Median rAF spacing rejects occasional missed callbacks without UA sniffing. */
export class RafRefreshEstimator {
  private readonly samples: number[] = [];
  private lastTimestamp: number | null = null;
  private refreshPeriodMs = 1000 / DEFAULT_REFRESH_HZ;

  observe(timestamp: number): RafRefreshObservation {
    if (!Number.isFinite(timestamp)) throw new RangeError("rAF timestamp must be finite");

    let elapsedRefreshes = 1;
    if (this.lastTimestamp !== null) {
      const elapsedMs = timestamp - this.lastTimestamp;
      if (elapsedMs <= 0) throw new RangeError("rAF timestamps must increase");
      elapsedRefreshes = Math.max(1, Math.round(elapsedMs / this.refreshPeriodMs));
      this.samples.push(elapsedMs);
      if (this.samples.length > MAX_ESTIMATE_SAMPLES) this.samples.shift();
      this.refreshPeriodMs = median(this.samples);
    }
    this.lastTimestamp = timestamp;

    return Object.freeze({
      refreshHz: 1000 / this.refreshPeriodMs,
      refreshPeriodMs: this.refreshPeriodMs,
      elapsedRefreshes,
      stable: this.samples.length >= MIN_ESTIMATE_SAMPLES,
    });
  }
}

export type RasterVsyncMode = "integer" | "timed";

export interface RasterVsyncDecision extends RafRefreshObservation {
  readonly due: boolean;
  readonly mode: RasterVsyncMode;
  readonly holdRefreshes: number | null;
}

/**
 * Turns every rAF callback into a commit opportunity. Compatible refresh rates
 * use exact integer holds; fractional ratios retain an absolute time phase.
 */
export class RasterVsyncClock {
  private readonly estimator = new RafRefreshEstimator();
  private readonly targetIntervalMs: number;
  private committed = false;
  private heldRefreshes = 0;
  private nextTimedDeadline: number | null = null;
  private currentTimestamp: number | null = null;
  private currentMode: RasterVsyncMode = "integer";

  constructor(readonly targetFps: number) {
    if (!Number.isFinite(targetFps) || targetFps <= 0) {
      throw new RangeError("target fps must be positive");
    }
    this.targetIntervalMs = 1000 / targetFps;
  }

  sample(timestamp: number): RasterVsyncDecision {
    const observation = this.estimator.observe(timestamp);
    this.currentTimestamp = timestamp;
    if (this.committed) this.heldRefreshes += observation.elapsedRefreshes;

    const schedulingRefreshHz = observation.stable
      ? observation.refreshHz
      : DEFAULT_REFRESH_HZ;
    const holdRefreshes = integerHold(schedulingRefreshHz, this.targetFps);
    this.currentMode = holdRefreshes === null ? "timed" : "integer";
    const due = !this.committed || (holdRefreshes === null
      ? this.nextTimedDeadline !== null &&
        timestamp + DEADLINE_EPSILON_MS >= this.nextTimedDeadline
      : this.heldRefreshes >= holdRefreshes);

    return Object.freeze({
      ...observation,
      due,
      mode: this.currentMode,
      holdRefreshes,
    });
  }

  /** Confirm one successful canvas submission. A due slot with no image is not committed. */
  commit(): void {
    if (this.currentTimestamp === null) {
      throw new Error("cannot commit before sampling an rAF timestamp");
    }
    this.committed = true;
    this.heldRefreshes = 0;

    if (this.currentMode === "timed" && this.nextTimedDeadline !== null) {
      do {
        this.nextTimedDeadline += this.targetIntervalMs;
      } while (this.nextTimedDeadline <= this.currentTimestamp + DEADLINE_EPSILON_MS);
    } else {
      this.nextTimedDeadline = this.currentTimestamp + this.targetIntervalMs;
    }
  }
}

export interface PreparedRasterTick<T> {
  readonly token: number;
  readonly tick: RasterScheduledTick<T>;
}

/**
 * Keeps speculative rendering separate from the authoritative display clock.
 * Prepared ticks must commit in order, after their image reaches the canvas.
 */
export class CommittedRasterSchedule {
  private readonly committed: RasterSchedule;
  private readonly speculative: RasterSchedule;
  private nextPreparedToken = 0;
  private nextCommitToken = 0;

  constructor(config: RasterTransportConfig) {
    this.committed = new RasterSchedule(config);
    this.speculative = new RasterSchedule(config);
  }

  get displayTick(): number {
    return this.committed.displayTick;
  }

  get fountainSeq(): number {
    return this.committed.fountainSeq;
  }

  prepare<T>(createPacket: (seq: number) => T): PreparedRasterTick<T> {
    return Object.freeze({
      token: this.nextPreparedToken++,
      tick: this.speculative.next(createPacket),
    });
  }

  commit<T>(prepared: PreparedRasterTick<T>): RasterScheduledTick<T> {
    if (prepared.token !== this.nextCommitToken) {
      throw new Error("prepared raster ticks must commit in order");
    }

    const expected = this.committed.next((seq) => seq);
    assertSameTick(expected, prepared.tick);
    this.nextCommitToken++;
    return prepared.tick;
  }
}

function integerHold(refreshHz: number, targetFps: number): number | null {
  const hold = Math.max(1, Math.round(refreshHz / targetFps));
  const actualFps = refreshHz / hold;
  return Math.abs(actualFps - targetFps) / targetFps <= MAX_INTEGER_RATE_ERROR
    ? hold
    : null;
}

function median(values: readonly number[]): number {
  const ordered = [...values].sort((left, right) => left - right);
  const middle = Math.floor(ordered.length / 2);
  if (ordered.length % 2 === 1) return ordered[middle]!;
  return (ordered[middle - 1]! + ordered[middle]!) / 2;
}

function assertSameTick<T>(
  expected: RasterScheduledTick<number>,
  prepared: RasterScheduledTick<T>,
): void {
  if (
    expected.kind !== prepared.kind ||
    expected.displayTick !== prepared.displayTick ||
    (expected.kind === "bootstrap" &&
      (prepared.kind !== "bootstrap" || expected.epoch !== prepared.epoch)) ||
    (expected.kind === "data" &&
      (prepared.kind !== "data" ||
        expected.nextSeq !== prepared.nextSeq ||
        expected.items.some((item, index) => item.seq !== prepared.items[index]?.seq)))
  ) {
    throw new Error("prepared raster tick does not match the committed clock");
  }
}
