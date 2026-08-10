// The sender's transmit tuning, in one place. The dropdowns in send/index.html
// are rendered from these lists via the %TX_FPS_OPTIONS% / %FRAME_BYTES_OPTIONS%
// tokens (see htmlTokens() in vite.config.ts), and the receiver's no-signal
// hint names its fallback values from here too — so the advice can never point
// at a setting the sender doesn't offer.

import {
  DEFAULT_TRANSFER_PROFILE_ID,
  TRANSFER_PROFILES,
  getTransferProfile,
  isTransferProfileId,
  type QrCodesPerTick,
  type TransferProfileId,
} from "./transfer-profiles";

/** What the no-signal hint tells the user to turn the sender down to. */
export const NO_SIGNAL_HINT_FRAME_BYTES = 1465;
export const NO_SIGNAL_HINT_TX_FPS = 24;

const DEFAULT_PROFILE = getTransferProfile(DEFAULT_TRANSFER_PROFILE_ID);

export const DEFAULT_TX_FPS = DEFAULT_PROFILE.fps;
export const DEFAULT_FRAME_BYTES = DEFAULT_PROFILE.frameBytes;
export const TRANSFER_PROFILE_STORAGE_KEY = "decimen.transferProfile";

// The hint values appear in these lists by construction, not by coincidence.
export const TX_FPS_OPTIONS: readonly number[] = [10, 15, 20, NO_SIGNAL_HINT_TX_FPS, 30, 60];
export const FRAME_BYTES_OPTIONS: readonly number[] = [
  500,
  1000,
  NO_SIGNAL_HINT_FRAME_BYTES,
  1850,
  2331,
  2953,
];

/** Invalid or absent persisted values always restore the approved S2 default. */
export function restoreTransferProfileId(value: string | null): TransferProfileId {
  return value !== null && isTransferProfileId(value) ? value : DEFAULT_TRANSFER_PROFILE_ID;
}

/** Match all three display dimensions; S2 and M3 deliberately share fps/bytes. */
export function matchingTransferProfileId(
  fps: number,
  frameBytes: number,
  codesPerTick: QrCodesPerTick,
): TransferProfileId | null {
  const profile = TRANSFER_PROFILES.find(
    (candidate) =>
      candidate.fps === fps &&
      candidate.frameBytes === frameBytes &&
      candidate.codesPerTick === codesPerTick,
  );
  return profile?.id ?? null;
}
