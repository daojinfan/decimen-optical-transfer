export type ScanMode = "single" | "probe" | "multi" | "calibration" | "roi";

export interface ScanRequest {
  mode: ScanMode;
  maxSymbols: 1 | 4;
}

const SINGLE_REQUEST: ScanRequest = { mode: "single", maxSymbols: 1 };
const PROBE_REQUEST: ScanRequest = { mode: "probe", maxSymbols: 4 };
const MULTI_REQUEST: ScanRequest = { mode: "multi", maxSymbols: 4 };
const CALIBRATION_REQUEST: ScanRequest = { mode: "calibration", maxSymbols: 4 };

/** Pure scheduling and lock state for receiver QR scans. Time is supplied by
 *  the caller so the policy can be tested without browser timers. */
export class ScanModeController {
  private submitted = 0;
  private mode: "single" | "multi" | "calibration" = "single";
  private candidateIdentity = "";
  private candidateHits = 0;
  private lockedIdentity = "";
  private lastMultiResultAt = 0;

  constructor(
    private readonly probeEvery = 8,
    private readonly multiTimeoutMs = 3_000,
  ) {
    if (!Number.isInteger(probeEvery) || probeEvery < 1) {
      throw new RangeError("probeEvery must be a positive integer");
    }
    if (!Number.isFinite(multiTimeoutMs) || multiTimeoutMs < 0) {
      throw new RangeError("multiTimeoutMs must be non-negative");
    }
  }

  reset(): void {
    this.submitted = 0;
    this.mode = "single";
    this.clearCandidate();
    this.lockedIdentity = "";
    this.lastMultiResultAt = 0;
  }

  /** Reserved for the future calibration UI. Calibration always scans four
   *  symbols; leaving it starts normal detection from a clean state. */
  setCalibrationMode(enabled: boolean): void {
    if (enabled) {
      this.mode = "calibration";
      this.clearCandidate();
      return;
    }
    if (this.mode === "calibration") this.reset();
  }

  request(now: number): ScanRequest {
    if (this.mode === "calibration") return CALIBRATION_REQUEST;
    if (this.mode === "multi") {
      if (now - this.lastMultiResultAt < this.multiTimeoutMs) return MULTI_REQUEST;
      this.returnToSingle();
    }
    return (this.submitted + 1) % this.probeEvery === 0 ? PROBE_REQUEST : SINGLE_REQUEST;
  }

  /** Count only frames the pool accepted. Dropped camera frames must not make
   *  probe cadence depend on worker speed. */
  recordSubmission(request: ScanRequest): void {
    if (request.mode === "single" || request.mode === "probe") this.submitted++;
  }

  /** Observe the valid Decimen stream identities returned for one scan job. */
  observe(scanMode: ScanMode, identities: readonly string[], now: number): void {
    if (this.mode === "calibration") return;
    const multiIdentity = repeatedIdentity(identities);

    if (this.mode === "multi") {
      if (now - this.lastMultiResultAt >= this.multiTimeoutMs) {
        this.returnToSingle();
        return;
      }
      if (multiIdentity === this.lockedIdentity) this.lastMultiResultAt = now;
      return;
    }
    if (scanMode !== "probe") return;
    if (!multiIdentity) {
      this.clearCandidate();
      return;
    }

    if (multiIdentity === this.candidateIdentity) this.candidateHits++;
    else {
      this.candidateIdentity = multiIdentity;
      this.candidateHits = 1;
    }
    if (this.candidateHits >= 2) {
      this.mode = "multi";
      this.lockedIdentity = multiIdentity;
      this.lastMultiResultAt = now;
      this.clearCandidate();
    }
  }

  private returnToSingle(): void {
    this.mode = "single";
    this.submitted = 0;
    this.clearCandidate();
    this.lockedIdentity = "";
    this.lastMultiResultAt = 0;
  }

  private clearCandidate(): void {
    this.candidateIdentity = "";
    this.candidateHits = 0;
  }
}

function repeatedIdentity(identities: readonly string[]): string | undefined {
  const counts = new Map<string, number>();
  for (const identity of identities) {
    const count = (counts.get(identity) ?? 0) + 1;
    if (count >= 2) return identity;
    counts.set(identity, count);
  }
  return undefined;
}
