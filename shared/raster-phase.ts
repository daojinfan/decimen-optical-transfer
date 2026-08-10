export interface RasterCandidateQuality {
  readonly locatorScore: number;
  readonly referenceContrast: number;
  readonly referenceMismatches: number;
}

export interface RasterPhaseCandidate {
  readonly displayTick: number;
  readonly quality: RasterCandidateQuality;
}

export interface RasterPhaseSelection<T extends RasterPhaseCandidate> {
  readonly committed: T | undefined;
  readonly uniqueTick: boolean;
  readonly replaced: boolean;
}

/** Holds one display tick long enough to choose the best camera exposure. */
export class RasterPhaseSelector<T extends RasterPhaseCandidate> {
  private pending: T | undefined;

  ingest(candidate: T): RasterPhaseSelection<T> {
    const previous = this.pending;
    if (previous === undefined) {
      this.pending = candidate;
      return { committed: undefined, uniqueTick: true, replaced: false };
    }
    if (previous.displayTick !== candidate.displayTick) {
      this.pending = candidate;
      return { committed: previous, uniqueTick: true, replaced: false };
    }
    const replaced = compareRasterCandidateQuality(candidate.quality, previous.quality) > 0;
    if (replaced) this.pending = candidate;
    return { committed: undefined, uniqueTick: false, replaced };
  }

  reset(): void {
    this.pending = undefined;
  }
}

export function compareRasterCandidateQuality(
  left: RasterCandidateQuality,
  right: RasterCandidateQuality,
): number {
  if (left.referenceMismatches !== right.referenceMismatches) {
    return right.referenceMismatches - left.referenceMismatches;
  }
  if (left.referenceContrast !== right.referenceContrast) {
    return left.referenceContrast - right.referenceContrast;
  }
  return left.locatorScore - right.locatorScore;
}
