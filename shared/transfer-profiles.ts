export const CALIBRATION_WARMUP_MS = 500;
export const CALIBRATION_SAMPLE_MS = 2_000;
export const CALIBRATION_PROFILE_MS = CALIBRATION_WARMUP_MS + CALIBRATION_SAMPLE_MS;

export type TransferProfileId = "S1" | "S2" | "S3" | "M1" | "M2" | "M3";
export type QrCodesPerTick = 1 | 4;

export interface TransferProfile {
  readonly id: TransferProfileId;
  /** Total bytes in each QR code, including the transfer protocol header. */
  readonly frameBytes: number;
  /** Display refreshes per second. A multi-code refresh emits `codesPerTick` codes. */
  readonly fps: number;
  readonly codesPerTick: QrCodesPerTick;
}

/** The canonical profile order used by calibration and future sender/receiver UI. */
export const TRANSFER_PROFILES: readonly TransferProfile[] = [
  { id: "S1", frameBytes: 500, fps: 10, codesPerTick: 1 },
  { id: "S2", frameBytes: 1465, fps: 20, codesPerTick: 1 },
  { id: "S3", frameBytes: 2331, fps: 30, codesPerTick: 1 },
  { id: "M1", frameBytes: 500, fps: 10, codesPerTick: 4 },
  { id: "M2", frameBytes: 1000, fps: 15, codesPerTick: 4 },
  { id: "M3", frameBytes: 1465, fps: 20, codesPerTick: 4 },
] as const;

const PROFILE_BY_ID = new Map(TRANSFER_PROFILES.map((profile) => [profile.id, profile]));

export const DEFAULT_TRANSFER_PROFILE_ID: TransferProfileId = "S2";

export function isTransferProfileId(value: string): value is TransferProfileId {
  return PROFILE_BY_ID.has(value as TransferProfileId);
}

export function getTransferProfile(id: TransferProfileId): TransferProfile {
  return PROFILE_BY_ID.get(id)!;
}

export function calibrationWarmupTicks(profile: TransferProfile): number {
  return Math.ceil((CALIBRATION_WARMUP_MS * profile.fps) / 1_000);
}

export function calibrationSampleTicks(profile: TransferProfile): number {
  return (CALIBRATION_SAMPLE_MS * profile.fps) / 1_000;
}

export function calibrationTotalTicks(profile: TransferProfile): number {
  return calibrationWarmupTicks(profile) + calibrationSampleTicks(profile);
}
