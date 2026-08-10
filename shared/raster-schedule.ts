import { expectedFountainOverhead } from "./progress";
import { RASTER_LANE_COUNT, type RasterProfile } from "./raster-profile";
import { createSequentialBatch, type Sequenced } from "./qr-grid";

/** Bootstrap refreshes are display events and do not consume fountain seqs. */
export const RASTER_BOOTSTRAP_INTERVAL_TICKS = 60;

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
  readonly profileName: RasterProfile["name"];
  readonly fps: RasterProfile["fps"];
  readonly lanePayloadBytes: RasterProfile["fountainBlockBytes"];
  readonly theoreticalPayloadBytesPerSecond: number;
}

export function rasterDisplayMetrics(profile: RasterProfile): RasterDisplayMetrics {
  return {
    profileName: profile.name,
    fps: profile.fps,
    lanePayloadBytes: profile.fountainBlockBytes,
    theoreticalPayloadBytesPerSecond:
      profile.payloadBytesPerSecond / expectedFountainOverhead(0xffffffff),
  };
}

/**
 * Own the unbounded display clock and fountain sequence clock independently.
 * The raster phase tag is only uint8; fountain sequence numbers are uint32 and
 * continue across the phase-tag wrap without being reused.
 */
export class RasterSchedule {
  private absoluteTick = 0;
  private nextFountainSeq = 0;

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

    if (absoluteTick % RASTER_BOOTSTRAP_INTERVAL_TICKS === 0) {
      const epoch = absoluteTick / RASTER_BOOTSTRAP_INTERVAL_TICKS;
      if (epoch > 0xffffffff) throw new RangeError("Raster bootstrap epoch cannot wrap");
      return { kind: "bootstrap", displayTick, epoch };
    }

    const batch = createSequentialBatch(
      this.nextFountainSeq,
      RASTER_LANE_COUNT,
      createPacket,
    );
    this.nextFountainSeq = batch.nextSeq;
    return { kind: "data", displayTick, items: batch.items, nextSeq: batch.nextSeq };
  }
}
