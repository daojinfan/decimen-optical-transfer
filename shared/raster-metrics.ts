export interface RasterTimingSample {
  readonly samplingMs: number;
  readonly phaseReferenceMs: number;
  readonly rsEnvelopeMs: number;
  readonly totalMs: number;
}

export interface RasterMetricFrame {
  readonly uniqueTick: boolean;
  readonly laneSuccess: number;
  readonly timings: RasterTimingSample;
}

export interface RasterMetricSnapshot extends RasterTimingSample {
  readonly uniqueRasterFps: number;
  readonly lanePacketsPerSecond: number;
  readonly completeFramesPerSecond: number;
  readonly effectiveKiBPerSecond: number;
}

interface CountEvent { readonly at: number; readonly count: number; }
interface TimingEvent extends RasterTimingSample { readonly at: number; }

export class RollingRasterMetrics {
  private readonly uniqueTicks: CountEvent[] = [];
  private readonly lanePackets: CountEvent[] = [];
  private readonly completeFrames: CountEvent[] = [];
  private readonly effectiveBytes: CountEvent[] = [];
  private readonly timings: TimingEvent[] = [];

  constructor(private readonly windowMs = 2_000) {
    if (!(windowMs > 0)) throw new RangeError("Raster metrics window must be positive.");
  }

  recordFrame(frame: RasterMetricFrame, now: number): void {
    if (frame.uniqueTick) this.uniqueTicks.push({ at: now, count: 1 });
    if (frame.laneSuccess > 0) this.lanePackets.push({ at: now, count: frame.laneSuccess });
    if (frame.laneSuccess === 4) this.completeFrames.push({ at: now, count: 1 });
    this.timings.push({ at: now, ...frame.timings });
    this.prune(now);
  }

  recordEffectiveBytes(bytes: number, now: number): void {
    if (bytes > 0) this.effectiveBytes.push({ at: now, count: bytes });
    this.prune(now);
  }

  snapshot(now: number): RasterMetricSnapshot {
    this.prune(now);
    const seconds = this.windowMs / 1_000;
    const timingCount = this.timings.length || 1;
    return {
      uniqueRasterFps: sumCounts(this.uniqueTicks) / seconds,
      lanePacketsPerSecond: sumCounts(this.lanePackets) / seconds,
      completeFramesPerSecond: sumCounts(this.completeFrames) / seconds,
      effectiveKiBPerSecond: sumCounts(this.effectiveBytes) / 1024 / seconds,
      samplingMs: sumTiming(this.timings, "samplingMs") / timingCount,
      phaseReferenceMs: sumTiming(this.timings, "phaseReferenceMs") / timingCount,
      rsEnvelopeMs: sumTiming(this.timings, "rsEnvelopeMs") / timingCount,
      totalMs: sumTiming(this.timings, "totalMs") / timingCount,
    };
  }

  reset(): void {
    this.uniqueTicks.length = 0;
    this.lanePackets.length = 0;
    this.completeFrames.length = 0;
    this.effectiveBytes.length = 0;
    this.timings.length = 0;
  }

  private prune(now: number): void {
    const cutoff = now - this.windowMs;
    for (const events of [this.uniqueTicks, this.lanePackets, this.completeFrames, this.effectiveBytes]) {
      while (events[0]?.at !== undefined && events[0].at < cutoff) events.shift();
    }
    while (this.timings[0]?.at !== undefined && this.timings[0].at < cutoff) this.timings.shift();
  }
}

function sumCounts(events: readonly CountEvent[]): number {
  return events.reduce((total, event) => total + event.count, 0);
}

function sumTiming(events: readonly TimingEvent[], key: keyof RasterTimingSample): number {
  return events.reduce((total, event) => total + event[key], 0);
}
