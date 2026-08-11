import {
  RASTER_REFERENCE_CELLS,
  type LogicalRaster,
  type RasterPoint,
  type RasterRgbaFixture,
} from "./raster-grid";
import {
  RASTER_GRID_MODULES,
  RASTER_MARKER_MODULES,
  RASTER_EDGE_MARGIN_MODULES,
  RASTER_LANE_MODULES,
  RASTER_CENTER_GAP_MODULES,
} from "./raster-profile";
import {
  RASTER_BOOTSTRAP_QR_MODULES,
  RASTER_BOOTSTRAP_QR_QUIET_MODULES,
} from "./raster-bootstrap-display";

/** The QR detector reports the black QR square. The display adds this quiet
 * zone around it, while the raster has the same four-module outer margin. */
export const RASTER_QR_QUIET_ZONE_MODULES = RASTER_BOOTSTRAP_QR_QUIET_MODULES;
export const RASTER_LOCATOR_SEARCH_MODULES = 3;

export interface RasterQuadrilateral {
  readonly topLeft: RasterPoint;
  readonly topRight: RasterPoint;
  readonly bottomLeft: RasterPoint;
  readonly bottomRight: RasterPoint;
}

export interface RasterHomography {
  readonly map: (x: number, y: number) => RasterPoint;
}

export interface BootstrapQrRasterBounds {
  readonly scale: number;
  readonly offset: number;
  readonly min: number;
  readonly max: number;
}

export interface RasterSamplerOptions {
  readonly quietZoneModules?: number;
  readonly smoothing?: number;
  readonly locatorSearchModules?: number;
  readonly locatorMinScore?: number;
  readonly referenceMinContrast?: number;
  readonly referenceMaxMismatch?: number;
}

export interface RasterSampleDiagnostics {
  readonly locatorScore: number;
  readonly referenceContrast: number;
  readonly referenceMismatches: number;
}

export interface RasterSampleResult {
  readonly raster: LogicalRaster;
  readonly diagnostics: RasterSampleDiagnostics;
}

export interface RasterSampleOptions {
  readonly trackLocators?: boolean;
}

export interface RasterSamplerContract {
  sample(image: RasterRgbaFixture): LogicalRaster | null;
}

/** Convert a raster module coordinate to the normalized coordinate in the QR
 * quadrilateral. Keeping this operation public makes the quiet-zone offset
 * independently golden-testable and avoids a hidden ratio in the sampler. */
export function rasterModuleToQrCoordinate(
  moduleX: number,
  moduleY: number,
  quietZoneModules = RASTER_QR_QUIET_ZONE_MODULES,
): RasterPoint {
  if (!(quietZoneModules >= 0 && quietZoneModules < RASTER_GRID_MODULES / 2)) {
    throw new RangeError("Raster QR quiet zone is outside the grid.");
  }
  const span = RASTER_GRID_MODULES - quietZoneModules * 2;
  return {
    x: (moduleX - quietZoneModules) / span,
    y: (moduleY - quietZoneModules) / span,
  };
}

export const rasterModuleToQr = rasterModuleToQrCoordinate;

export function qrModulesForVersion(version: number): number {
  if (!Number.isInteger(version) || version < 1 || version > 40) {
    throw new RangeError("Bootstrap QR version is invalid.");
  }
  return 17 + 4 * version;
}

/** Position, in 304-module raster coordinates, of the QR black-symbol edge
 * when both formats occupy the same rendered outer square. */
export function bootstrapQrRasterInset(
  qrModules: number,
  quietZoneModules = RASTER_QR_QUIET_ZONE_MODULES,
): number {
  return bootstrapQrRasterBounds(qrModules, quietZoneModules).min;
}

export function bootstrapQrRasterBounds(
  qrModules: number,
  quietZoneModules = RASTER_QR_QUIET_ZONE_MODULES,
): BootstrapQrRasterBounds {
  if (!Number.isInteger(qrModules) || qrModules < 21) {
    throw new RangeError("Bootstrap QR module count is invalid.");
  }
  if (!Number.isInteger(quietZoneModules) || quietZoneModules < 0) {
    throw new RangeError("Bootstrap QR quiet zone is invalid.");
  }
  const sourceModules = qrModules + quietZoneModules * 2;
  const scale = RASTER_GRID_MODULES / sourceModules;
  const offset = 0;
  const min = quietZoneModules * scale;
  return { scale, offset, min, max: min + qrModules * scale };
}

export function rasterModuleToBootstrapQrCoordinate(
  moduleX: number,
  moduleY: number,
  qrModules: number,
  quietZoneModules = RASTER_QR_QUIET_ZONE_MODULES,
): RasterPoint {
  const bounds = bootstrapQrRasterBounds(qrModules, quietZoneModules);
  const span = bounds.max - bounds.min;
  return { x: (moduleX - bounds.min) / span, y: (moduleY - bounds.min) / span };
}

export function createPointHomography(
  source: readonly RasterPoint[],
  target: readonly RasterPoint[],
): RasterHomography {
  if (source.length !== 4 || target.length !== 4) throw new RangeError("Homography needs four points.");
  const matrix: number[][] = [];
  for (let index = 0; index < 4; index++) {
    const s = source[index]!;
    const t = target[index]!;
    matrix.push([s.x, s.y, 1, 0, 0, 0, -t.x * s.x, -t.x * s.y, t.x]);
    matrix.push([0, 0, 0, s.x, s.y, 1, -t.y * s.x, -t.y * s.y, t.y]);
  }
  for (let column = 0; column < 8; column++) {
    let pivot = column;
    for (let row = column + 1; row < 8; row++) {
      if (Math.abs(matrix[row]![column]!) > Math.abs(matrix[pivot]![column]!)) pivot = row;
    }
    if (Math.abs(matrix[pivot]![column]!) < 1e-10) throw new Error("Raster quadrilateral is degenerate.");
    [matrix[column], matrix[pivot]] = [matrix[pivot]!, matrix[column]!];
    const divisor = matrix[column]![column]!;
    for (let j = column; j <= 8; j++) {
      matrix[column]![j] = matrix[column]![j]! / divisor;
    }
    for (let row = 0; row < 8; row++) {
      if (row === column) continue;
      const factor = matrix[row]![column]!;
      for (let j = column; j <= 8; j++) {
        matrix[row]![j] = matrix[row]![j]! - factor * matrix[column]![j]!;
      }
    }
  }
  const h = matrix.map((row) => row[8]!);
  return {
    map(x, y) {
      const denominator = h[6]! * x + h[7]! * y + 1;
      if (Math.abs(denominator) < 1e-9) throw new Error("Raster homography maps outside its domain.");
      return {
        x: (h[0]! * x + h[1]! * y + h[2]!) / denominator,
        y: (h[3]! * x + h[4]! * y + h[5]!) / denominator,
      };
    },
  };
}

/** Build the projective map from raster logical coordinates to camera pixels. */
export function buildRasterHomography(
  quadrilateral: RasterQuadrilateral,
  quietZoneModules = RASTER_QR_QUIET_ZONE_MODULES,
): RasterHomography {
  rasterModuleToQrCoordinate(0, 0, quietZoneModules);
  return buildRasterHomographyFromBounds(quadrilateral, {
    min: quietZoneModules,
    max: RASTER_GRID_MODULES - quietZoneModules,
  });
}

export function buildRasterHomographyFromBounds(
  quadrilateral: RasterQuadrilateral,
  bounds: Pick<BootstrapQrRasterBounds, "min" | "max">,
): RasterHomography {
  const corners = [
    { x: bounds.min, y: bounds.min },
    { x: bounds.max, y: bounds.min },
    { x: bounds.min, y: bounds.max },
    { x: bounds.max, y: bounds.max },
  ];
  const target = [
    quadrilateral.topLeft,
    quadrilateral.topRight,
    quadrilateral.bottomLeft,
    quadrilateral.bottomRight,
  ];
  return createPointHomography(corners, target);
}

export const createRasterHomography = buildRasterHomography;

function luminance(image: RasterRgbaFixture, x: number, y: number): number {
  const ix = Math.max(0, Math.min(image.width - 1, Math.floor(x)));
  const iy = Math.max(0, Math.min(image.height - 1, Math.floor(y)));
  const offset = (iy * image.width + ix) * 4;
  const alpha = image.data[offset + 3] ?? 255;
  const r = image.data[offset] ?? 0;
  const g = image.data[offset + 1] ?? r;
  const b = image.data[offset + 2] ?? r;
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) * (alpha / 255) + 255 * (1 - alpha / 255);
}

function sampleModule(image: RasterRgbaFixture, homography: RasterHomography, x: number, y: number): number {
  const points: readonly (readonly [number, number])[] = [
    [0, 0], [0.27, 0], [-0.27, 0], [0, 0.27], [0, -0.27],
  ];
  let total = 0;
  for (const [dx, dy] of points) {
    const point = homography.map(x + 0.5 + dx, y + 0.5 + dy);
    total += luminance(image, point.x, point.y);
  }
  return total / points.length;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

function locatorLogicalOrigin(lane: number): RasterPoint {
  const column = lane & 1;
  const row = lane >>> 1;
  const pitch = RASTER_LANE_MODULES + RASTER_CENTER_GAP_MODULES;
  return {
    x: RASTER_EDGE_MARGIN_MODULES + column * pitch + (column ? RASTER_LANE_MODULES - RASTER_MARKER_MODULES : 0),
    y: RASTER_EDGE_MARGIN_MODULES + row * pitch + (row ? RASTER_LANE_MODULES - RASTER_MARKER_MODULES : 0),
  };
}

function locatorValue(x: number, y: number): number {
  const distance = Math.min(x, y, RASTER_MARKER_MODULES - 1 - x, RASTER_MARKER_MODULES - 1 - y);
  return distance === 0 || distance >= 4 ? 1 : 0;
}

function expectedReference(kind: "black" | "white" | "checker", x: number, y: number): number {
  return kind === "black" ? 1 : kind === "white" ? 0 : (x + y) & 1;
}

function cloneQuadrilateral(q: RasterQuadrilateral): RasterQuadrilateral {
  return { topLeft: { ...q.topLeft }, topRight: { ...q.topRight }, bottomLeft: { ...q.bottomLeft }, bottomRight: { ...q.bottomRight } };
}

function corners(q: RasterQuadrilateral): RasterPoint[] {
  return [q.topLeft, q.topRight, q.bottomLeft, q.bottomRight];
}

export class RasterSampler implements RasterSamplerContract {
  private quadrilateral: RasterQuadrilateral | undefined;
  private quietZoneModules: number;
  private sourceBounds: Pick<BootstrapQrRasterBounds, "min" | "max">;
  private readonly smoothing: number;
  private readonly locatorSearchModules: number;
  private readonly locatorMinScore: number;
  private readonly referenceMinContrast: number;
  private readonly referenceMaxMismatch: number;
  private trackingThreshold: number | undefined;
  private lastDiagnostics: RasterSampleDiagnostics = { locatorScore: 0, referenceContrast: 0, referenceMismatches: 0 };

  constructor(options: RasterSamplerOptions = {}) {
    this.quietZoneModules = options.quietZoneModules ?? RASTER_QR_QUIET_ZONE_MODULES;
    this.sourceBounds = {
      min: this.quietZoneModules,
      max: RASTER_GRID_MODULES - this.quietZoneModules,
    };
    this.smoothing = options.smoothing ?? 0.35;
    this.locatorSearchModules = options.locatorSearchModules ?? RASTER_LOCATOR_SEARCH_MODULES;
    this.locatorMinScore = options.locatorMinScore ?? 0.68;
    this.referenceMinContrast = options.referenceMinContrast ?? 14;
    this.referenceMaxMismatch = options.referenceMaxMismatch ?? 0.22;
    if (!(this.smoothing > 0 && this.smoothing <= 1)) throw new RangeError("Raster smoothing is invalid.");
  }

  get locked(): boolean { return this.quadrilateral !== undefined; }
  get currentQuadrilateral(): RasterQuadrilateral | undefined {
    return this.quadrilateral && cloneQuadrilateral(this.quadrilateral);
  }
  get diagnostics(): RasterSampleDiagnostics { return this.lastDiagnostics; }

  lock(quadrilateral: RasterQuadrilateral): void {
    this.quadrilateral = cloneQuadrilateral(quadrilateral);
    this.sourceBounds = {
      min: this.quietZoneModules,
      max: RASTER_GRID_MODULES - this.quietZoneModules,
    };
    this.trackingThreshold = undefined;
  }
  lockBootstrap(quadrilateral: RasterQuadrilateral, qrModules: number): void {
    if (qrModules !== RASTER_BOOTSTRAP_QR_MODULES) {
      throw new RangeError(`Raster bootstrap QR must use ${RASTER_BOOTSTRAP_QR_MODULES} modules.`);
    }
    this.quadrilateral = cloneQuadrilateral(quadrilateral);
    this.sourceBounds = bootstrapQrRasterBounds(qrModules);
    this.trackingThreshold = undefined;
  }
  reset(): void { this.quadrilateral = undefined; this.trackingThreshold = undefined; }

  sample(image: RasterRgbaFixture): LogicalRaster | null {
    return this.sampleDetailed(image)?.raster ?? null;
  }

  sampleDetailed(image: RasterRgbaFixture, options: RasterSampleOptions = {}): RasterSampleResult | null {
    if (!this.quadrilateral || image.width <= 0 || image.height <= 0 || image.data.length < image.width * image.height * 4) return null;
    const homography = buildRasterHomographyFromBounds(this.quadrilateral, this.sourceBounds);
    const initialLevels = this.trackingThreshold === undefined
      ? referenceLevels(image, homography)
      : undefined;
    if (initialLevels !== undefined && initialLevels.contrast < this.referenceMinContrast) {
      this.lastDiagnostics = {
        locatorScore: 0,
        referenceContrast: initialLevels.contrast,
        referenceMismatches: 0,
      };
      return null;
    }
    const threshold = this.trackingThreshold ?? initialLevels!.threshold;
    const locatorScore = options.trackLocators === false
      ? this.scoreLocators(image, homography, threshold)
      : this.trackLocators(image, homography, threshold);
    if (locatorScore === null) return null;
    const current = this.quadrilateral;
    const nextHomography = buildRasterHomographyFromBounds(current, this.sourceBounds);
    const levels = referenceLevels(image, nextHomography);
    const contrast = levels.contrast;
    this.lastDiagnostics = { locatorScore, referenceContrast: contrast, referenceMismatches: 0 };
    if (!(contrast >= this.referenceMinContrast)) return null;
    const sampleThreshold = levels.threshold;
    this.trackingThreshold = sampleThreshold;
    const modules = new Uint8Array(RASTER_GRID_MODULES ** 2);
    for (let y = 0; y < RASTER_GRID_MODULES; y++) for (let x = 0; x < RASTER_GRID_MODULES; x++) {
      modules[y * RASTER_GRID_MODULES + x] = sampleModule(image, nextHomography, x, y) < sampleThreshold ? 1 : 0;
    }
    let mismatches = 0;
    let references = 0;
    for (const cell of RASTER_REFERENCE_CELLS) for (let y = 0; y < cell.height; y++) for (let x = 0; x < cell.width; x++) {
      references++;
      const expected = expectedReference(cell.kind, x, y);
      if (modules[(cell.y + y) * RASTER_GRID_MODULES + cell.x + x] !== expected) mismatches++;
      modules[(cell.y + y) * RASTER_GRID_MODULES + cell.x + x] = expected;
    }
    this.lastDiagnostics = { locatorScore, referenceContrast: contrast, referenceMismatches: mismatches };
    if (mismatches > references * this.referenceMaxMismatch) return null;
    return { raster: { size: RASTER_GRID_MODULES, modules }, diagnostics: this.lastDiagnostics };
  }

  private scoreLocators(
    image: RasterRgbaFixture,
    homography: RasterHomography,
    threshold: number,
  ): number | null {
    let total = 0;
    for (let lane = 0; lane < 4; lane++) {
      const origin = locatorLogicalOrigin(lane);
      let matches = 0;
      for (let y = 0; y < RASTER_MARKER_MODULES; y++) for (let x = 0; x < RASTER_MARKER_MODULES; x++) {
        const point = homography.map(origin.x + x + 0.5, origin.y + y + 0.5);
        const actual = luminance(image, point.x, point.y) < threshold ? 1 : 0;
        if (actual === locatorValue(x, y)) matches++;
      }
      const score = matches / (RASTER_MARKER_MODULES ** 2);
      total += score;
      if (score < this.locatorMinScore) {
        this.lastDiagnostics = { locatorScore: score, referenceContrast: 0, referenceMismatches: 0 };
        return null;
      }
    }
    return total / 4;
  }

  private trackLocators(
    image: RasterRgbaFixture,
    homography: RasterHomography,
    threshold: number,
  ): number | null {
    let total = 0;
    const q = this.quadrilateral!;
    const qCorners = corners(q);
    const deltas: RasterPoint[] = [];
    for (let lane = 0; lane < 4; lane++) {
      const origin = locatorLogicalOrigin(lane);
      const predicted = homography.map(origin.x + 6, origin.y + 6);
      const basisX = homography.map(origin.x + 7, origin.y + 6);
      const basisY = homography.map(origin.x + 6, origin.y + 7);
      const dx = basisX.x - predicted.x;
      const dy = basisX.y - predicted.y;
      const ex = basisY.x - predicted.x;
      const ey = basisY.y - predicted.y;
      const radius = Math.max(2, Math.ceil(Math.hypot(dx, dy, ex, ey) * this.locatorSearchModules));
      let bestScore = -1;
      let best = predicted;
      let bestDistance = Infinity;
      for (let sy = -radius; sy <= radius; sy++) for (let sx = -radius; sx <= radius; sx++) {
        let matches = 0;
        for (let y = 0; y < RASTER_MARKER_MODULES; y++) for (let x = 0; x < RASTER_MARKER_MODULES; x++) {
          const px = predicted.x + sx + dx * (x - 5.5) + ex * (y - 5.5);
          const py = predicted.y + sy + dy * (x - 5.5) + ey * (y - 5.5);
          const expected = locatorValue(x, y);
          const actual = luminance(image, px, py) < threshold ? 1 : 0;
          if (actual === expected) matches++;
        }
        const score = matches / (RASTER_MARKER_MODULES ** 2);
        const distance = sx * sx + sy * sy;
        if (score > bestScore || (score === bestScore && distance < bestDistance)) {
          bestScore = score;
          bestDistance = distance;
          best = { x: predicted.x + sx, y: predicted.y + sy };
        }
      }
      total += bestScore;
      deltas.push({ x: best.x - predicted.x, y: best.y - predicted.y });
      if (bestScore < this.locatorMinScore) {
        this.lastDiagnostics = {
          locatorScore: bestScore,
          referenceContrast: 0,
          referenceMismatches: 0,
        };
        return null;
      }
    }
    const smoothed: RasterPoint[] = [];
    for (let index = 0; index < qCorners.length; index++) {
      const current = qCorners[index]!;
      const delta = deltas[index]!;
      const updated = { x: current.x + delta.x, y: current.y + delta.y };
      smoothed.push({
        x: current.x * (1 - this.smoothing) + updated.x * this.smoothing,
        y: current.y * (1 - this.smoothing) + updated.y * this.smoothing,
      });
    }
    this.quadrilateral = {
      topLeft: smoothed[0]!,
      topRight: smoothed[1]!,
      bottomLeft: smoothed[2]!,
      bottomRight: smoothed[3]!,
    };
    return total / 4;
  }
}

function referenceLevels(image: RasterRgbaFixture, homography: RasterHomography): {
  dark: number;
  light: number;
  contrast: number;
  threshold: number;
} {
  const black: number[] = [];
  const white: number[] = [];
  for (const cell of RASTER_REFERENCE_CELLS) {
    if (cell.kind === "checker") continue;
    const target = cell.kind === "black" ? black : white;
    for (let y = 0; y < cell.height; y++) for (let x = 0; x < cell.width; x++) {
      target.push(sampleModule(image, homography, cell.x + x, cell.y + y));
    }
  }
  const dark = median(black);
  const light = median(white);
  return { dark, light, contrast: light - dark, threshold: (dark + light) / 2 };
}

export function sampleRaster(
  image: RasterRgbaFixture,
  quadrilateral: RasterQuadrilateral,
  options?: RasterSamplerOptions,
): LogicalRaster | null {
  const sampler = new RasterSampler(options);
  sampler.lock(quadrilateral);
  return sampler.sample(image);
}
