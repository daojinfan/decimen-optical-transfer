import type { DecodePosition, DecodeRegionJob } from "./worker-pool";

export interface LocatedCode {
  identity: string;
  position: DecodePosition;
}

export interface FixedRoiRegion {
  generation: number;
  index: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

interface RegionState extends FixedRoiRegion {
  lastSuccessAt: number;
}

interface Candidate {
  identity: string;
  regions: FixedRoiRegion[];
  hits: number;
}

/**
 * Locks four QR positions discovered by full-frame scans, then schedules their
 * crops round-robin. Coordinates remain on the main thread; workers only see
 * the much smaller cropped images.
 */
export class FixedRoiController {
  private candidate: Candidate | undefined;
  private lockedIdentity = "";
  private lockedWidth = 0;
  private lockedHeight = 0;
  private lockedRegions: RegionState[] = [];
  private cursor = 0;
  private generation = 0;

  constructor(
    private readonly confirmations = 2,
    private readonly timeoutMs = 3_000,
    private readonly paddingRatio = 0.12,
    private readonly smoothing = 0.35,
  ) {
    if (!Number.isInteger(confirmations) || confirmations < 1) {
      throw new RangeError("confirmations must be a positive integer");
    }
    if (!(timeoutMs > 0)) throw new RangeError("timeoutMs must be positive");
    if (!(paddingRatio >= 0 && paddingRatio <= 0.5)) {
      throw new RangeError("paddingRatio must be between zero and one half");
    }
    if (!(smoothing > 0 && smoothing <= 1)) {
      throw new RangeError("smoothing must be greater than zero and at most one");
    }
  }

  get active(): boolean {
    return this.lockedRegions.length === 4;
  }

  get identity(): string {
    return this.lockedIdentity;
  }

  reset(): void {
    this.candidate = undefined;
    this.lockedIdentity = "";
    this.lockedWidth = 0;
    this.lockedHeight = 0;
    this.lockedRegions = [];
    this.cursor = 0;
    this.generation++;
  }

  /** Returns true only when this observation establishes a new four-ROI lock. */
  observeFull(codes: readonly LocatedCode[], width: number, height: number, now: number): boolean {
    if (this.active || width <= 0 || height <= 0) return false;
    const grouped = new Map<string, DecodePosition[]>();
    for (const code of codes) {
      if (!code.identity) continue;
      const group = grouped.get(code.identity) ?? [];
      group.push(code.position);
      grouped.set(code.identity, group);
    }
    const match = [...grouped.entries()].find(([, positions]) => positions.length === 4);
    if (!match) {
      this.candidate = undefined;
      return false;
    }

    const [identity, positions] = match;
    const regions = layoutRegions(positions, width, height, this.paddingRatio, this.generation + 1);
    if (!regions) {
      this.candidate = undefined;
      return false;
    }

    if (
      this.candidate?.identity === identity &&
      layoutsAreClose(this.candidate.regions, regions)
    ) {
      this.candidate = { identity, regions, hits: this.candidate.hits + 1 };
    } else {
      this.candidate = { identity, regions, hits: 1 };
    }
    if (this.candidate.hits < this.confirmations) return false;

    this.generation++;
    this.lockedIdentity = identity;
    this.lockedWidth = width;
    this.lockedHeight = height;
    this.lockedRegions = regions.map((region) => ({
      ...region,
      generation: this.generation,
      lastSuccessAt: now,
    }));
    this.cursor = 0;
    this.candidate = undefined;
    return true;
  }

  /** Select at most `count` different crops without starving later regions. */
  nextRegions(count: number, width: number, height: number): FixedRoiRegion[] {
    if (!this.active || count <= 0) return [];
    if (width !== this.lockedWidth || height !== this.lockedHeight) {
      this.reset();
      return [];
    }
    const take = Math.min(4, Math.floor(count));
    const out: FixedRoiRegion[] = [];
    for (let offset = 0; offset < take; offset++) {
      const region = this.lockedRegions[(this.cursor + offset) % 4]!;
      out.push({
        generation: region.generation,
        index: region.index,
        x: region.x,
        y: region.y,
        w: region.w,
        h: region.h,
      });
    }
    this.cursor = (this.cursor + take) % 4;
    return out;
  }

  /** Update one crop from a successful decode whose coordinates are crop-local. */
  observeRegion(
    job: DecodeRegionJob,
    code: LocatedCode | undefined,
    now: number,
  ): boolean {
    if (
      !this.active ||
      job.generation !== this.generation ||
      code?.identity !== this.lockedIdentity
    ) {
      return false;
    }
    const current = this.lockedRegions[job.index];
    if (!current) return false;
    const absolute = offsetPosition(code.position, job.originX, job.originY);
    const measured = paddedRect(absolute, this.lockedWidth, this.lockedHeight, this.paddingRatio);
    if (!measured) return false;
    current.x = mix(current.x, measured.x, this.smoothing);
    current.y = mix(current.y, measured.y, this.smoothing);
    current.w = mix(current.w, measured.w, this.smoothing);
    current.h = mix(current.h, measured.h, this.smoothing);
    current.lastSuccessAt = now;
    return true;
  }

  /** Any dead lane means the grid moved or a crop drifted; rediscover all four. */
  expire(now: number): boolean {
    if (!this.active) return false;
    if (this.lockedRegions.every((region) => now - region.lastSuccessAt < this.timeoutMs)) {
      return false;
    }
    this.reset();
    return true;
  }
}

function layoutRegions(
  positions: readonly DecodePosition[],
  width: number,
  height: number,
  paddingRatio: number,
  generation: number,
): FixedRoiRegion[] | undefined {
  const measured = positions
    .map((position) => ({ position, center: positionCenter(position) }))
    .sort((a, b) => a.center.y - b.center.y);
  if (measured.length !== 4) return undefined;
  const ordered = [
    ...measured.slice(0, 2).sort((a, b) => a.center.x - b.center.x),
    ...measured.slice(2).sort((a, b) => a.center.x - b.center.x),
  ];
  const regions = ordered.map(({ position }, index) => {
    const rect = paddedRect(position, width, height, paddingRatio);
    return rect ? { generation, index, ...rect } : undefined;
  });
  if (!regions.every((region) => region !== undefined)) return undefined;
  const complete = regions as FixedRoiRegion[];
  for (let left = 0; left < complete.length; left++) {
    for (let right = left + 1; right < complete.length; right++) {
      if (overlapRatio(complete[left]!, complete[right]!) > 0.35) return undefined;
    }
  }
  return complete;
}

function paddedRect(
  position: DecodePosition,
  frameWidth: number,
  frameHeight: number,
  paddingRatio: number,
): Omit<FixedRoiRegion, "generation" | "index"> | undefined {
  const points = positionPoints(position);
  const minX = Math.min(...points.map(({ x }) => x));
  const maxX = Math.max(...points.map(({ x }) => x));
  const minY = Math.min(...points.map(({ y }) => y));
  const maxY = Math.max(...points.map(({ y }) => y));
  const codeWidth = maxX - minX;
  const codeHeight = maxY - minY;
  if (!Number.isFinite(codeWidth) || !Number.isFinite(codeHeight) || codeWidth < 16 || codeHeight < 16) {
    return undefined;
  }
  const padX = Math.max(6, codeWidth * paddingRatio);
  const padY = Math.max(6, codeHeight * paddingRatio);
  const x = Math.max(0, Math.floor(minX - padX));
  const y = Math.max(0, Math.floor(minY - padY));
  const right = Math.min(frameWidth, Math.ceil(maxX + padX));
  const bottom = Math.min(frameHeight, Math.ceil(maxY + padY));
  if (right - x < 24 || bottom - y < 24) return undefined;
  return { x, y, w: right - x, h: bottom - y };
}

function layoutsAreClose(a: readonly FixedRoiRegion[], b: readonly FixedRoiRegion[]): boolean {
  if (a.length !== 4 || b.length !== 4) return false;
  return a.every((left, index) => {
    const right = b[index]!;
    const leftX = left.x + left.w / 2;
    const leftY = left.y + left.h / 2;
    const rightX = right.x + right.w / 2;
    const rightY = right.y + right.h / 2;
    return (
      Math.abs(leftX - rightX) <= Math.max(left.w, right.w) * 0.35 &&
      Math.abs(leftY - rightY) <= Math.max(left.h, right.h) * 0.35
    );
  });
}

function overlapRatio(a: FixedRoiRegion, b: FixedRoiRegion): number {
  const width = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const height = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  return (width * height) / Math.min(a.w * a.h, b.w * b.h);
}

function offsetPosition(position: DecodePosition, x: number, y: number): DecodePosition {
  const offset = (point: { x: number; y: number }) => ({ x: point.x + x, y: point.y + y });
  return {
    topLeft: offset(position.topLeft),
    topRight: offset(position.topRight),
    bottomLeft: offset(position.bottomLeft),
    bottomRight: offset(position.bottomRight),
  };
}

function positionCenter(position: DecodePosition): { x: number; y: number } {
  const points = positionPoints(position);
  return {
    x: points.reduce((sum, point) => sum + point.x, 0) / points.length,
    y: points.reduce((sum, point) => sum + point.y, 0) / points.length,
  };
}

function positionPoints(position: DecodePosition) {
  return [position.topLeft, position.topRight, position.bottomLeft, position.bottomRight];
}

function mix(current: number, measured: number, weight: number): number {
  return Math.round(current * (1 - weight) + measured * weight);
}
