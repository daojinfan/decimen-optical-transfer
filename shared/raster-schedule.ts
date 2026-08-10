import {
  RASTER_LANE_COUNT,
  type RasterFps,
  type RasterProfile,
  type RasterTransportConfig,
} from "./raster-profile";
import { createSequentialBatch, type Sequenced } from "./qr-grid";

export const RASTER_BOOTSTRAP_INTERVAL_TICKS = 60;
export const RASTER_STARTUP_BOOTSTRAP_MS = 500;
export const RASTER_BOOTSTRAP_PERIOD_MS = 5_000;
export const RASTER_REFRESH_BOOTSTRAP_MS = 200;
export const RASTER_FOUNTAIN_OVERHEAD = 1.15;

export interface RasterTickPlan {
  readonly fps: RasterFps;
  readonly startupBootstrapTicks: number;
  readonly cycleTicks: number;
  readonly refreshBootstrapTicks: number;
  readonly dataTicks: number;
}

export function rasterTickPlan(fps: RasterFps): RasterTickPlan {
  const cycleTicks = fps * (RASTER_BOOTSTRAP_PERIOD_MS / 1000);
  const startupBootstrapTicks = Math.ceil(fps * (RASTER_STARTUP_BOOTSTRAP_MS / 1000));
  const refreshBootstrapTicks = Math.ceil(fps * (RASTER_REFRESH_BOOTSTRAP_MS / 1000));
  return Object.freeze({
    fps,
    startupBootstrapTicks,
    cycleTicks,
    refreshBootstrapTicks,
    dataTicks: cycleTicks - refreshBootstrapTicks,
  });
}

export interface RasterBootstrapTick {
  readonly kind: "bootstrap";
  readonly displayTick: number;
  readonly epoch: number;
}

export interface RasterDataTick<T> {
  readonly kind: "data";
  readonly displayTick: number;
  readonly items: readonly Sequenced<T>[];
  readonly nextSeq: number;
}

export type RasterScheduledTick<T> = RasterBootstrapTick | RasterDataTick<T>;

export interface RasterDisplayMetrics {
  readonly profileName: string;
  readonly fps: number;
  readonly lanePayloadBytes: number;
  readonly theoreticalPayloadBytesPerSecond: number;
}

/** Compatibility metrics for the currently integrated v1 UI. */
export function rasterDisplayMetrics(profile: RasterProfile): RasterDisplayMetrics {
  if (profile.kind === "v2") {
    const metrics = rasterTransportMetrics(profile);
    return {
      profileName: profile.name,
      fps: profile.fps,
      lanePayloadBytes: profile.blockLen,
      theoreticalPayloadBytesPerSecond: metrics.theoreticalPayloadBytesPerSecond,
    };
  }
  return {
    profileName: profile.name,
    fps: profile.fps,
    lanePayloadBytes: profile.fountainBlockBytes,
    theoreticalPayloadBytesPerSecond:
      profile.payloadBytesPerSecond / RASTER_FOUNTAIN_OVERHEAD,
  };
}

export interface RasterTransportMetrics {
  readonly configName: string;
  readonly fps: RasterFps;
  readonly blockLen: number;
  readonly laneCount: typeof RASTER_LANE_COUNT;
  readonly plan: RasterTickPlan;
  readonly theoreticalPayloadBytesPerSecond: number;
}

export function rasterTransportMetrics(config: RasterTransportConfig): RasterTransportMetrics {
  const plan = rasterTickPlan(config.fps);
  return Object.freeze({
    configName: config.name,
    fps: config.fps,
    blockLen: config.blockLen,
    laneCount: RASTER_LANE_COUNT,
    plan,
    theoreticalPayloadBytesPerSecond:
      config.fps *
      RASTER_LANE_COUNT *
      config.blockLen *
      (plan.dataTicks / plan.cycleTicks) /
      RASTER_FOUNTAIN_OVERHEAD,
  });
}

/**
 * Owns display and fountain clocks independently. Passing a v2 config enables
 * time-based bootstrap bursts; omitting it retains the integrated v1 cadence.
 */
export class RasterSchedule {
  private absoluteTick = 0;
  private nextFountainSeq = 0;
  private readonly plan: RasterTickPlan | null;

  constructor(config?: RasterTransportConfig) {
    this.plan = config === undefined ? null : rasterTickPlan(config.fps);
  }

  get displayTick(): number {
    return this.absoluteTick % 0x100;
  }

  get fountainSeq(): number {
    return this.nextFountainSeq;
  }

  next<T>(createPacket: (seq: number) => T): RasterScheduledTick<T> {
    const absoluteTick = this.absoluteTick;
    const displayTick = absoluteTick % 0x100;
    this.absoluteTick++;

    const bootstrapEpoch = this.bootstrapEpoch(absoluteTick);
    if (bootstrapEpoch !== null) {
      if (bootstrapEpoch > 0xffffffff) throw new RangeError("Raster bootstrap epoch cannot wrap");
      return { kind: "bootstrap", displayTick, epoch: bootstrapEpoch };
    }

    const batch = createSequentialBatch(
      this.nextFountainSeq,
      RASTER_LANE_COUNT,
      createPacket,
    );
    this.nextFountainSeq = batch.nextSeq;
    return { kind: "data", displayTick, items: batch.items, nextSeq: batch.nextSeq };
  }

  private bootstrapEpoch(absoluteTick: number): number | null {
    if (this.plan === null) {
      return absoluteTick % RASTER_BOOTSTRAP_INTERVAL_TICKS === 0
        ? absoluteTick / RASTER_BOOTSTRAP_INTERVAL_TICKS
        : null;
    }
    if (absoluteTick < this.plan.startupBootstrapTicks) return 0;
    const epoch = Math.floor(absoluteTick / this.plan.cycleTicks);
    if (epoch === 0) return null;
    return absoluteTick % this.plan.cycleTicks < this.plan.refreshBootstrapTicks
      ? epoch
      : null;
  }
}
