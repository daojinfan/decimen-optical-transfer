import {
  RASTER_REFERENCE_CELLS,
  type LogicalRaster,
} from "./raster-grid";
import {
  RASTER_CENTER_GAP_MODULES,
  RASTER_EDGE_MARGIN_MODULES,
  RASTER_GRID_MODULES,
  RASTER_LANE_MODULES,
  RASTER_MARKER_MODULES,
} from "./raster-profile";
import type {
  RasterSampleDiagnostics,
  RasterSampleResult,
} from "./raster-sampler";

export type RasterGrayRejectReason = "dimensions" | "contrast" | "locator" | "references";

export interface RasterGraySamplerOptions {
  readonly locatorMinScore?: number;
  readonly referenceMinContrast?: number;
  readonly referenceMaxMismatch?: number;
}

export interface RasterGraySampleDiagnostics extends RasterSampleDiagnostics {
  readonly locatorScores: readonly [number, number, number, number];
  readonly darkLevel: number;
  readonly lightLevel: number;
  readonly threshold: number;
  readonly rejectReason?: RasterGrayRejectReason;
}

export interface RasterGraySampleResult extends RasterSampleResult {
  readonly diagnostics: RasterGraySampleDiagnostics;
}

const DEFAULT_LOCATOR_MIN_SCORE = 0.68;
const DEFAULT_REFERENCE_MIN_CONTRAST = 14;
const DEFAULT_REFERENCE_MAX_MISMATCH = 0.22;
const EMPTY_LOCATOR_SCORES = [0, 0, 0, 0] as const;

/** Converts the top-row-first R8 readback into the existing logical raster. */
export class RasterGraySampler {
  private readonly locatorMinScore: number;
  private readonly referenceMinContrast: number;
  private readonly referenceMaxMismatch: number;
  private lastDiagnostics: RasterGraySampleDiagnostics = {
    locatorScore: 0,
    locatorScores: EMPTY_LOCATOR_SCORES,
    referenceContrast: 0,
    referenceMismatches: 0,
    darkLevel: 0,
    lightLevel: 0,
    threshold: 0,
  };

  constructor(options: RasterGraySamplerOptions = {}) {
    this.locatorMinScore = options.locatorMinScore ?? DEFAULT_LOCATOR_MIN_SCORE;
    this.referenceMinContrast = options.referenceMinContrast ?? DEFAULT_REFERENCE_MIN_CONTRAST;
    this.referenceMaxMismatch = options.referenceMaxMismatch ?? DEFAULT_REFERENCE_MAX_MISMATCH;
    if (!(this.locatorMinScore >= 0 && this.locatorMinScore <= 1)) {
      throw new RangeError("Raster gray locator score is invalid.");
    }
    if (!(this.referenceMinContrast >= 0 && this.referenceMinContrast <= 255)) {
      throw new RangeError("Raster gray reference contrast is invalid.");
    }
    if (!(this.referenceMaxMismatch >= 0 && this.referenceMaxMismatch <= 1)) {
      throw new RangeError("Raster gray reference mismatch ratio is invalid.");
    }
  }

  get diagnostics(): RasterGraySampleDiagnostics {
    return this.lastDiagnostics;
  }

  sample(gray: Uint8Array, width: number, height: number): LogicalRaster | null {
    return this.sampleDetailed(gray, width, height)?.raster ?? null;
  }

  sampleDetailed(gray: Uint8Array, width: number, height: number): RasterGraySampleResult | null {
    if (
      width !== RASTER_GRID_MODULES || height !== RASTER_GRID_MODULES ||
      gray.length !== RASTER_GRID_MODULES ** 2
    ) {
      this.lastDiagnostics = rejectedDiagnostics("dimensions");
      return null;
    }

    const levels = referenceLevels(gray);
    const contrast = levels.light - levels.dark;
    if (contrast < this.referenceMinContrast) {
      this.lastDiagnostics = rejectedDiagnostics("contrast", {
        referenceContrast: contrast,
        darkLevel: levels.dark,
        lightLevel: levels.light,
        threshold: levels.threshold,
      });
      return null;
    }

    const modules = new Uint8Array(gray.length);
    for (let index = 0; index < gray.length; index++) {
      modules[index] = gray[index]! < levels.threshold ? 1 : 0;
    }
    const locatorScores = fixedLocatorScores(modules);
    const locatorScore = locatorScores.reduce((total, score) => total + score, 0) / locatorScores.length;
    if (locatorScores.some((score) => score < this.locatorMinScore)) {
      this.lastDiagnostics = rejectedDiagnostics("locator", {
        locatorScore: Math.min(...locatorScores),
        locatorScores,
        referenceContrast: contrast,
        darkLevel: levels.dark,
        lightLevel: levels.light,
        threshold: levels.threshold,
      });
      return null;
    }

    let mismatches = 0;
    let references = 0;
    for (const cell of RASTER_REFERENCE_CELLS) {
      for (let y = 0; y < cell.height; y++) {
        for (let x = 0; x < cell.width; x++) {
          const index = (cell.y + y) * RASTER_GRID_MODULES + cell.x + x;
          const expected = referenceValue(cell.kind, x, y);
          references++;
          if (modules[index] !== expected) mismatches++;
          modules[index] = expected;
        }
      }
    }
    const diagnostics: RasterGraySampleDiagnostics = {
      locatorScore,
      locatorScores,
      referenceContrast: contrast,
      referenceMismatches: mismatches,
      darkLevel: levels.dark,
      lightLevel: levels.light,
      threshold: levels.threshold,
    };
    if (mismatches > references * this.referenceMaxMismatch) {
      this.lastDiagnostics = { ...diagnostics, rejectReason: "references" };
      return null;
    }
    this.lastDiagnostics = diagnostics;
    return {
      raster: { size: RASTER_GRID_MODULES, modules },
      diagnostics,
    };
  }
}

export function sampleRasterGray(
  gray: Uint8Array,
  width: number,
  height: number,
  options?: RasterGraySamplerOptions,
): RasterGraySampleResult | null {
  return new RasterGraySampler(options).sampleDetailed(gray, width, height);
}

function referenceLevels(gray: Uint8Array): {
  readonly dark: number;
  readonly light: number;
  readonly threshold: number;
} {
  const black: number[] = [];
  const white: number[] = [];
  for (const cell of RASTER_REFERENCE_CELLS) {
    if (cell.kind === "checker") continue;
    const values = cell.kind === "black" ? black : white;
    for (let y = 0; y < cell.height; y++) {
      const offset = (cell.y + y) * RASTER_GRID_MODULES + cell.x;
      for (let x = 0; x < cell.width; x++) values.push(gray[offset + x]!);
    }
  }
  const dark = median(black);
  const light = median(white);
  return { dark, light, threshold: (dark + light) / 2 };
}

function fixedLocatorScores(modules: Uint8Array): readonly [number, number, number, number] {
  return [0, 1, 2, 3].map((lane) => fixedLocatorScore(modules, lane)) as
    [number, number, number, number];
}

function fixedLocatorScore(modules: Uint8Array, lane: number): number {
  const pitch = RASTER_LANE_MODULES + RASTER_CENTER_GAP_MODULES;
  const column = lane & 1;
  const row = lane >>> 1;
  const originX = RASTER_EDGE_MARGIN_MODULES + column * pitch +
    (column === 0 ? 0 : RASTER_LANE_MODULES - RASTER_MARKER_MODULES);
  const originY = RASTER_EDGE_MARGIN_MODULES + row * pitch +
    (row === 0 ? 0 : RASTER_LANE_MODULES - RASTER_MARKER_MODULES);
  let matches = 0;
  for (let y = 0; y < RASTER_MARKER_MODULES; y++) {
    for (let x = 0; x < RASTER_MARKER_MODULES; x++) {
      const actual = modules[(originY + y) * RASTER_GRID_MODULES + originX + x];
      if (actual === locatorValue(x, y)) matches++;
    }
  }
  return matches / (RASTER_MARKER_MODULES ** 2);
}

function locatorValue(x: number, y: number): number {
  const distance = Math.min(x, y, RASTER_MARKER_MODULES - 1 - x, RASTER_MARKER_MODULES - 1 - y);
  return distance === 0 || distance >= 4 ? 1 : 0;
}

function referenceValue(kind: "black" | "white" | "checker", x: number, y: number): number {
  return kind === "black" ? 1 : kind === "white" ? 0 : (x + y) & 1;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

function rejectedDiagnostics(
  rejectReason: RasterGrayRejectReason,
  values: Partial<RasterGraySampleDiagnostics> = {},
): RasterGraySampleDiagnostics {
  return {
    locatorScore: values.locatorScore ?? 0,
    locatorScores: values.locatorScores ?? EMPTY_LOCATOR_SCORES,
    referenceContrast: values.referenceContrast ?? 0,
    referenceMismatches: values.referenceMismatches ?? 0,
    darkLevel: values.darkLevel ?? 0,
    lightLevel: values.lightLevel ?? 0,
    threshold: values.threshold ?? 0,
    rejectReason,
  };
}
