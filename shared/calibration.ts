import { HEADER_LEN } from "./protocol";
import {
  CALIBRATION_SAMPLE_MS,
  DEFAULT_TRANSFER_PROFILE_ID,
  TRANSFER_PROFILES,
  calibrationSampleTicks,
  calibrationTotalTicks,
  calibrationWarmupTicks,
  getTransferProfile,
  type TransferProfile,
  type TransferProfileId,
} from "./transfer-profiles";

const MAGIC = new Uint8Array([0x44, 0x43, 0x41, 0x4c]); // DCAL
const CHECKSUM_OFFSET = 20;
const CHECKSUM_LEN = 4;

export const CALIBRATION_VERSION = 1;
export const CALIBRATION_HEADER_LEN = 24;

export interface CalibrationFrameIdentity {
  readonly runId: number;
  readonly profileId: TransferProfileId;
  readonly slot: number;
  readonly tick: number;
}

export interface ParsedCalibrationFrame {
  readonly identity: CalibrationFrameIdentity;
  readonly profile: TransferProfile;
}

function isUint32(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= 0xffff_ffff;
}

function checksum(bytes: Uint8Array): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < bytes.length; index++) {
    const value =
      index >= CHECKSUM_OFFSET && index < CHECKSUM_OFFSET + CHECKSUM_LEN ? 0 : bytes[index]!;
    hash ^= value;
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function fillerSeed(identity: CalibrationFrameIdentity, profileIndex: number): number {
  let seed = identity.runId ^ Math.imul(identity.tick + 1, 0x9e3779b1);
  seed ^= Math.imul(profileIndex + 1, 0x85ebca6b);
  seed ^= Math.imul(identity.slot + 1, 0xc2b2ae35);
  return seed >>> 0;
}

function writeFiller(
  bytes: Uint8Array,
  identity: CalibrationFrameIdentity,
  profileIndex: number,
): void {
  let state = fillerSeed(identity, profileIndex);
  for (let index = CALIBRATION_HEADER_LEN; index < bytes.length; index++) {
    state = (state + 0x9e3779b9) | 0;
    let value = state ^ (state >>> 16);
    value = Math.imul(value, 0x21f0aaad);
    value ^= value >>> 15;
    value = Math.imul(value, 0x735a2d97);
    value ^= value >>> 15;
    bytes[index] = value & 0xff;
  }
}

function fillerMatches(
  bytes: Uint8Array,
  identity: CalibrationFrameIdentity,
  profileIndex: number,
): boolean {
  let state = fillerSeed(identity, profileIndex);
  for (let index = CALIBRATION_HEADER_LEN; index < bytes.length; index++) {
    state = (state + 0x9e3779b9) | 0;
    let value = state ^ (state >>> 16);
    value = Math.imul(value, 0x21f0aaad);
    value ^= value >>> 15;
    value = Math.imul(value, 0x735a2d97);
    value ^= value >>> 15;
    if (bytes[index] !== (value & 0xff)) return false;
  }
  return true;
}

function validateIdentity(identity: CalibrationFrameIdentity, profile: TransferProfile): void {
  if (!isUint32(identity.runId)) throw new RangeError("Calibration runId must be a uint32.");
  if (!Number.isInteger(identity.slot) || identity.slot < 0 || identity.slot >= profile.codesPerTick) {
    throw new RangeError(`Calibration slot is outside profile ${profile.id}.`);
  }
  if (
    !Number.isInteger(identity.tick) ||
    identity.tick < 0 ||
    identity.tick >= calibrationTotalTicks(profile)
  ) {
    throw new RangeError(`Calibration tick is outside profile ${profile.id}.`);
  }
}

export function calibrationFrameKey(identity: CalibrationFrameIdentity): string {
  return `${identity.runId}:${identity.profileId}:${identity.tick}:${identity.slot}`;
}

/** Pack a self-contained calibration QR frame. Formal file frames remain untouched. */
export function packCalibrationFrame(identity: CalibrationFrameIdentity): Uint8Array {
  const profile = getTransferProfile(identity.profileId);
  validateIdentity(identity, profile);
  const profileIndex = TRANSFER_PROFILES.indexOf(profile);
  const bytes = new Uint8Array(profile.frameBytes);
  const view = new DataView(bytes.buffer);

  bytes.set(MAGIC, 0);
  view.setUint8(4, CALIBRATION_VERSION);
  view.setUint8(5, profileIndex);
  view.setUint8(6, identity.slot);
  view.setUint8(7, profile.codesPerTick);
  view.setUint32(8, identity.runId, true);
  view.setUint32(12, identity.tick, true);
  view.setUint16(16, profile.frameBytes, true);
  view.setUint16(18, 0, true);
  writeFiller(bytes, identity, profileIndex);
  view.setUint32(CHECKSUM_OFFSET, checksum(bytes), true);
  return bytes;
}

export function parseCalibrationFrame(bytes: Uint8Array): ParsedCalibrationFrame | null {
  if (bytes.length < CALIBRATION_HEADER_LEN) return null;
  for (let index = 0; index < MAGIC.length; index++) {
    if (bytes[index] !== MAGIC[index]) return null;
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint8(4) !== CALIBRATION_VERSION) return null;
  const profileIndex = view.getUint8(5);
  const profile = TRANSFER_PROFILES[profileIndex];
  if (profile === undefined) return null;
  if (bytes.length !== profile.frameBytes || view.getUint16(16, true) !== bytes.length) return null;
  if (view.getUint8(7) !== profile.codesPerTick || view.getUint16(18, true) !== 0) return null;

  const identity: CalibrationFrameIdentity = {
    runId: view.getUint32(8, true),
    profileId: profile.id,
    slot: view.getUint8(6),
    tick: view.getUint32(12, true),
  };
  try {
    validateIdentity(identity, profile);
  } catch {
    return null;
  }
  if (view.getUint32(CHECKSUM_OFFSET, true) !== checksum(bytes)) return null;
  if (!fillerMatches(bytes, identity, profileIndex)) return null;
  return { identity, profile };
}

export function isCalibrationSampleTick(profile: TransferProfile, tick: number): boolean {
  return tick >= calibrationWarmupTicks(profile) && tick < calibrationTotalTicks(profile);
}

export interface CalibrationMetrics {
  readonly profileId: TransferProfileId;
  readonly runCount: number;
  readonly uniqueCodes: number;
  readonly expectedCodes: number;
  readonly sampledSeconds: number;
  readonly uniqueCodesPerSecond: number;
  readonly successRate: number;
  readonly maxNoFrameGapSeconds: number;
  readonly predictedEffectiveBytesPerSecond: number;
}

interface RunSamples {
  readonly profile: TransferProfile;
  readonly seen: Set<string>;
  readonly ticksWithFrames: Set<number>;
  firstSampleTick: number;
}

/** Pure in-memory statistics; callers can feed parsed frames in any arrival order. */
export class CalibrationAccumulator {
  private readonly runs = new Map<string, RunSamples>();

  add(frame: ParsedCalibrationFrame | CalibrationFrameIdentity): boolean {
    const identity = "identity" in frame ? frame.identity : frame;
    const profile = getTransferProfile(identity.profileId);
    validateIdentity(identity, profile);
    const runKey = `${identity.runId}:${identity.profileId}`;
    let run = this.runs.get(runKey);
    const sampleStart = calibrationWarmupTicks(profile);
    if (run === undefined) {
      run = {
        profile,
        seen: new Set(),
        ticksWithFrames: new Set(),
        firstSampleTick: Math.max(sampleStart, identity.tick),
      };
      this.runs.set(runKey, run);
    } else {
      run.firstSampleTick = Math.min(run.firstSampleTick, Math.max(sampleStart, identity.tick));
    }

    if (!isCalibrationSampleTick(profile, identity.tick)) return false;
    const key = calibrationFrameKey(identity);
    if (run.seen.has(key)) return false;
    run.seen.add(key);
    run.ticksWithFrames.add(identity.tick);
    return true;
  }

  metrics(profileId: TransferProfileId): CalibrationMetrics {
    const profile = getTransferProfile(profileId);
    let runCount = 0;
    let uniqueCodes = 0;
    let expectedCodes = 0;
    let sampledTicks = 0;
    let maxGapTicks = 0;
    const endTick = calibrationWarmupTicks(profile) + calibrationSampleTicks(profile);

    for (const run of this.runs.values()) {
      if (run.profile.id !== profileId) continue;
      runCount++;
      const opportunityTicks = endTick - run.firstSampleTick;
      sampledTicks += opportunityTicks;
      expectedCodes += opportunityTicks * profile.codesPerTick;
      uniqueCodes += run.seen.size;

      const ticks = [...run.ticksWithFrames].sort((a, b) => a - b);
      if (ticks.length === 0) {
        maxGapTicks = Math.max(maxGapTicks, opportunityTicks);
        continue;
      }
      maxGapTicks = Math.max(maxGapTicks, ticks[0]! - run.firstSampleTick);
      for (let index = 1; index < ticks.length; index++) {
        maxGapTicks = Math.max(maxGapTicks, ticks[index]! - ticks[index - 1]!);
      }
      maxGapTicks = Math.max(maxGapTicks, endTick - ticks[ticks.length - 1]!);
    }

    const sampledSeconds = sampledTicks / profile.fps;
    const uniqueCodesPerSecond = sampledSeconds === 0 ? 0 : uniqueCodes / sampledSeconds;
    const successRate = expectedCodes === 0 ? 0 : uniqueCodes / expectedCodes;
    const maxNoFrameGapSeconds = runCount === 0 ? Infinity : maxGapTicks / profile.fps;
    return {
      profileId,
      runCount,
      uniqueCodes,
      expectedCodes,
      sampledSeconds,
      uniqueCodesPerSecond,
      successRate,
      maxNoFrameGapSeconds,
      predictedEffectiveBytesPerSecond:
        uniqueCodesPerSecond * Math.max(0, profile.frameBytes - HEADER_LEN),
    };
  }

  results(): CalibrationMetrics[] {
    return TRANSFER_PROFILES.map((profile) => this.metrics(profile.id));
  }
}

export const MIN_CALIBRATION_SUCCESS_RATE = 0.3;
export const MIN_CALIBRATION_CODES_PER_SECOND = 2;
export const MAX_CALIBRATION_GAP_SECONDS = 1.5;
export const PROFILE_UPGRADE_MIN_GAIN = 0.15;

export function passesCalibrationThresholds(metrics: CalibrationMetrics): boolean {
  return (
    metrics.successRate >= MIN_CALIBRATION_SUCCESS_RATE &&
    metrics.uniqueCodesPerSecond >= MIN_CALIBRATION_CODES_PER_SECOND &&
    metrics.maxNoFrameGapSeconds < MAX_CALIBRATION_GAP_SECONDS
  );
}

function nominalEffectiveBytesPerSecond(profile: TransferProfile): number {
  return (profile.frameBytes - HEADER_LEN) * profile.fps * profile.codesPerTick;
}

function isMoreStable(candidate: CalibrationMetrics, current: CalibrationMetrics): boolean {
  if (candidate.successRate !== current.successRate) {
    return candidate.successRate > current.successRate;
  }
  if (candidate.maxNoFrameGapSeconds !== current.maxNoFrameGapSeconds) {
    return candidate.maxNoFrameGapSeconds < current.maxNoFrameGapSeconds;
  }
  return candidate.uniqueCodesPerSecond > current.uniqueCodesPerSecond;
}

export interface CalibrationRecommendation {
  readonly profileId: TransferProfileId;
  readonly reason: "measured" | "fallback";
  readonly metrics: CalibrationMetrics | undefined;
}

export function recommendTransferProfile(
  metrics: readonly CalibrationMetrics[],
): CalibrationRecommendation {
  const passing = metrics.filter(passesCalibrationThresholds);
  if (passing.length === 0) {
    return { profileId: DEFAULT_TRANSFER_PROFILE_ID, reason: "fallback", metrics: undefined };
  }

  passing.sort(
    (a, b) => b.predictedEffectiveBytesPerSecond - a.predictedEffectiveBytesPerSecond,
  );
  let selected = passing[0]!;
  const selectedNominal = () => nominalEffectiveBytesPerSecond(getTransferProfile(selected.profileId));

  const lowerProfiles = passing
    .slice(1)
    .filter(
      (candidate) =>
        nominalEffectiveBytesPerSecond(getTransferProfile(candidate.profileId)) < selectedNominal(),
    )
    .sort(
      (a, b) =>
        nominalEffectiveBytesPerSecond(getTransferProfile(b.profileId)) -
        nominalEffectiveBytesPerSecond(getTransferProfile(a.profileId)),
  );

  for (const lower of lowerProfiles) {
    const upgradeThreshold =
      lower.predictedEffectiveBytesPerSecond * (1 + PROFILE_UPGRADE_MIN_GAIN);
    if (
      selected.predictedEffectiveBytesPerSecond < upgradeThreshold &&
      isMoreStable(lower, selected)
    ) {
      selected = lower;
    }
  }
  return { profileId: selected.profileId, reason: "measured", metrics: selected };
}

/** Exposed for UI estimates without duplicating formal-frame payload arithmetic. */
export function predictedEffectiveBytesPerSecond(
  profileId: TransferProfileId,
  uniqueCodesPerSecond: number,
): number {
  return Math.max(0, uniqueCodesPerSecond) * (getTransferProfile(profileId).frameBytes - HEADER_LEN);
}

export const CALIBRATION_SAMPLE_SECONDS = CALIBRATION_SAMPLE_MS / 1_000;
