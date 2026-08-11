// Sender: turn a file into an endless fountain-coded QR stream.
//
// Tuning notes from the experiments this PoC is distilled from:
// - Frame payload sets the QR version; denser wins on goodput as long as the
//   receiver can still decode it. 1465 bytes ≈ V27 is a safe middle ground
//   for arbitrary monitors; 2953 (V40) is the ceiling and works phone-to-
//   phone at close range.
// - The mask pattern is pinned (any declared mask is valid to a decoder);
//   this skips the spec's 8-way mask evaluation and speeds generation ~4×.
// - Displays need each frame shown for ≥2 refresh cycles or captures catch
//   the transition; 24 fps on a 60 Hz screen is comfortable.
// - Error correction stays at L by default: the fountain layer already
//   handles erasures, and a frame is either decoded whole or discarded.

import QRCode from "qrcode";
import { packCalibrationFrame } from "../shared/calibration";
import { fitQrDisplaySize } from "../shared/display";
import { rasterizeQr } from "../shared/qr-raster";
import { composeQrGrid, createSequentialBatch } from "../shared/qr-grid";
import { composeRasterFrame, rasterToRgba } from "../shared/raster-grid";
import { packRasterBootstrap } from "../shared/raster-bootstrap";
import {
  RASTER_BOOTSTRAP_QR_ECC,
  RASTER_BOOTSTRAP_QR_MASK_PATTERN,
  RASTER_BOOTSTRAP_QR_QUIET_MODULES,
  RASTER_BOOTSTRAP_QR_VERSION,
  resizeRasterBootstrapQr,
} from "../shared/raster-bootstrap-display";
import {
  RASTER_GRID_MODULES,
  getRasterTransportConfig,
  rasterCodecFor,
  type RasterTransportConfig,
} from "../shared/raster-profile";
import { rasterTransportMetrics } from "../shared/raster-schedule";
import {
  CommittedRasterSchedule,
  RasterVsyncClock,
  type PreparedRasterTick,
} from "../shared/raster-clock";
import { formatBytes } from "../shared/format";
import {
  MAX_SOURCE_BLOCKS,
  blockLength,
  fitsInOneStream,
  minimumFrameBytes,
  smallestSufficientFrameSize,
  sourceBlockCount,
} from "../shared/frame-capacity";
import { LTEncoder } from "../shared/fountain";
import { MAX_SNIPPET_BYTES, MAX_SNIPPET_LABEL, packSnippet } from "../shared/snippet";
import {
  MAX_FILE_BYTES,
  MAX_FILE_LABEL,
  fnv1a,
  packFile,
  packFrame,
  type FrameHeader,
  type PackedOpticalFile,
} from "../shared/protocol";
import { statusLine } from "../shared/status-line";
import { expectedFountainOverhead } from "../shared/progress";
import { requestScreenWakeLock } from "../shared/wake-lock";
import { wireShareDialog } from "../shared/share-dialog";
import {
  matchingTransferProfileId,
  restoreTransferProfileId,
  TRANSFER_PROFILE_STORAGE_KEY,
} from "../shared/send-settings";
import {
  TRANSFER_PROFILES,
  calibrationTotalTicks,
  calibrationWarmupTicks,
  getTransferProfile,
  isTransferProfileId,
  type QrCodesPerTick,
  type TransferProfile,
  type TransferProfileId,
} from "../shared/transfer-profiles";

const MARGIN = 4; // quiet-zone modules
const LOOKAHEAD = 3;

// `npm run demo` (vite --mode demo). Locks the sender to the two bundled
// payloads so the app can be left running in front of strangers without
// handing them a file picker into the host machine.
const DEMO = import.meta.env.VITE_DEMO === "1";

const canvas = document.getElementById("qr") as HTMLCanvasElement;
const stage = document.getElementById("stage") as HTMLDivElement;
const specs = document.getElementById("specs")!;
const cfgFile = document.getElementById("cfg-file") as HTMLInputElement;
const filePickerLabel = document.getElementById("file-picker-label")!;
const filePickerButton = document.getElementById("file-picker-button")!;
const toolTitle = document.getElementById("tool-title")!;
const snippetText = document.getElementById("snippet-text") as HTMLTextAreaElement;
const snippetLabel = document.getElementById("snippet-label")!;
const sendSnippetBtn = document.getElementById("send-snippet") as HTMLButtonElement;
const paneFile = document.getElementById("pane-file")!;
const paneSnippet = document.getElementById("pane-snippet")!;
const paneDemo = document.getElementById("pane-demo")!;
const modePicker = document.getElementById("mode-picker")!;
const modeInputs = [...document.querySelectorAll<HTMLInputElement>('input[name="send-mode"]')];
const transportInputs = [...document.querySelectorAll<HTMLInputElement>('input[name="transport-mode"]')];
const qrProfileSetting = document.getElementById("qr-profile-setting")!;
const qrFpsSetting = document.getElementById("qr-fps-setting")!;
const qrBytesSetting = document.getElementById("qr-bytes-setting")!;
const qrEccSetting = document.getElementById("qr-ecc-setting")!;
const qrSizeSetting = document.getElementById("qr-size-setting")!;
const rasterFpsSetting = document.getElementById("raster-fps-setting")!;
const rasterBytesSetting = document.getElementById("raster-bytes-setting")!;
const rasterLiveSpec = document.getElementById("raster-live-spec")!;
const cfgRasterFps = document.getElementById("cfg-raster-fps") as HTMLSelectElement;
const cfgRasterBytes = document.getElementById("cfg-raster-bytes") as HTMLSelectElement;
const streamSpecs = document.getElementById("stream-specs")!;
const footerHint = document.getElementById("footer-hint")!;
const spec = (id: string) => document.getElementById(id)!;

/** Panels that only mean something while a stream is up: the spec grid at the
 *  bottom of Transfer settings, and the receiver hint under the status line. */
function showStreamPanels(visible: boolean): void {
  streamSpecs.hidden = !visible;
  footerHint.hidden = !visible;
}

const openShareDialog = wireShareDialog();
const cfgFps = document.getElementById("cfg-fps") as HTMLSelectElement;
const cfgBytes = document.getElementById("cfg-bytes") as HTMLSelectElement;
const cfgEcc = document.getElementById("cfg-ecc") as HTMLSelectElement;
const cfgSize = document.getElementById("cfg-size") as HTMLInputElement;
const cfgProfile = document.getElementById("cfg-profile") as HTMLSelectElement;
const cfgProfileCustom = document.getElementById("cfg-profile-custom") as HTMLOptionElement;
const toggleCalibration = document.getElementById("toggle-calibration") as HTMLButtonElement;

let selectedFile: {
  name: string;
  size: number;
  payload: Uint8Array;
  compression: "none" | "gzip";
  transmittedSize: number;
} | null = null;
let generation = 0; // bumped on every restart; stale loops see it and die
let resizeDisplay: (() => void) | null = null;
let codesPerTick: QrCodesPerTick = 1;
let calibrationRunning = false;
let lastCalibrationRunId: number | null = null;

const specsLine = statusLine(specs);
const setStatus = specsLine.setStatus;

function codeModeLabel(count: QrCodesPerTick): "单码" | "四码（实验）" {
  return count === 4 ? "四码（实验）" : "单码";
}

function stopPreviousActivity(): number {
  generation++;
  resizeDisplay = null;
  calibrationRunning = false;
  toggleCalibration.textContent = "开始校准";
  return generation;
}

function persistProfile(id: TransferProfileId): void {
  try {
    localStorage.setItem(TRANSFER_PROFILE_STORAGE_KEY, id);
  } catch {
    // Private browsing and locked-down embeds may deny storage; transmission still works.
  }
}

function setProfile(profile: TransferProfile, persist: boolean): void {
  codesPerTick = profile.codesPerTick;
  cfgProfile.value = profile.id;
  cfgFps.value = String(profile.fps);
  cfgBytes.value = String(profile.frameBytes);
  if (persist) persistProfile(profile.id);
}

function restoreProfile(): void {
  let stored: string | null = null;
  try {
    stored = localStorage.getItem(TRANSFER_PROFILE_STORAGE_KEY);
  } catch {
    // Fall through to S2 when storage is unavailable.
  }
  setProfile(getTransferProfile(restoreTransferProfileId(stored)), false);
}

function reconcileManualProfile(): void {
  const matched = matchingTransferProfileId(
    Number(cfgFps.value),
    Number(cfgBytes.value),
    codesPerTick,
  );
  if (matched !== null) {
    cfgProfile.value = matched;
    persistProfile(matched);
    return;
  }
  cfgProfileCustom.textContent = `自定义（${codeModeLabel(codesPerTick)}）`;
  cfgProfile.value = "custom";
}

/**
 * Errors also hide the stage — a stale QR stream pulsing away under a
 * rejection message reads as "still working".
 *
 * Callers decide whether the pick survives. A file rejected on size is gone;
 * a stream that can't start at the current bytes/frame is not, because turning
 * that setting back up is the fix.
 */
function showError(message: string): void {
  stopPreviousActivity();
  setStageFullscreen(false);
  stage.hidden = true;
  showStreamPanels(false);
  specsLine.showError(message);
}

function currentMode(): "file" | "snippet" {
  return modeInputs.find((input) => input.checked)?.value === "snippet" ? "snippet" : "file";
}

type TransportMode = "qr" | "raster";

function currentTransport(): TransportMode {
  return transportInputs.find((input) => input.checked)?.value === "raster" ? "raster" : "qr";
}

function currentRasterTransportConfig(): RasterTransportConfig {
  const config = getRasterTransportConfig(Number(cfgRasterFps.value), Number(cfgRasterBytes.value));
  if (config === null) throw new Error("光栅传输配置无效，请重新选择帧率和每路数据量。");
  return config;
}

function updateRasterMetricsPreview(): void {
  const config = getRasterTransportConfig(Number(cfgRasterFps.value), Number(cfgRasterBytes.value));
  const raster = currentTransport() === "raster";
  rasterLiveSpec.hidden = !raster;
  if (!raster || config === null) {
    rasterLiveSpec.textContent = "";
    return;
  }
  const metrics = rasterTransportMetrics(config);
  rasterLiveSpec.textContent =
    `${config.fps} 帧/秒 · ${config.blockLen} 字节/路 · ` +
    `理论有效速度 ${formatBytes(Math.round(metrics.theoreticalPayloadBytesPerSecond))}/秒`;
}

function updateTransportSettings(): void {
  const raster = currentTransport() === "raster";
  for (const element of [qrProfileSetting, qrFpsSetting, qrBytesSetting, qrEccSetting]) {
    element.hidden = raster;
  }
  qrSizeSetting.hidden = false;
  rasterFpsSetting.hidden = !raster;
  rasterBytesSetting.hidden = !raster;
  updateRasterMetricsPreview();
  toggleCalibration.disabled = raster;
}

function idleStatus(): string {
  if (DEMO) return "请选择演示内容以开始";
  return currentMode() === "snippet" ? "请粘贴或输入文本以开始" : "请选择文件以开始";
}

/** The picker reads as state — which file is armed — and the button offers
 *  the next action: pick when idle, stop when streaming. A rejected pick
 *  keeps the idle wording: the status line already names what went wrong,
 *  and nothing is streaming. */
function updateFilePicker(): void {
  const armed = currentMode() === "file" && selectedFile !== null;
  paneFile.classList.toggle("has-file", armed);
  filePickerButton.textContent = armed ? "停止传输" : "选择文件";
  filePickerLabel.textContent =
    armed && selectedFile ? `已选择：${selectedFile.name}` : `任意文件 · 最大 ${MAX_FILE_LABEL}`;
}

/** Tear the stream down and disarm the picker. The input is cleared so the
 *  same file can be picked again (change would not fire otherwise) and so a
 *  mode switch does not silently resurrect the stopped stream. */
function stopTransfer(): void {
  stopPreviousActivity();
  selectedFile = null;
  setStageFullscreen(false);
  stage.hidden = true;
  showStreamPanels(false);
  cfgFile.value = "";
  updateFilePicker();
  setStatus("请选择文件以开始");
}

/** Tap the code to fill the screen with it — a bigger physical code lets the
 *  receiver sit farther back or decode denser frames.
 *
 *  Fullscreen is a page STATE (body.qr-full — see style.css), never a fixed
 *  overlay and never a separate element: Safari 26 latches its chrome tint
 *  onto fixed layers, and an overlay element that merely loses a class is
 *  still there for the heuristic to track. A flow layout that reflows on
 *  exit leaves nothing behind. Tap again (or Esc) to shrink back. */
let scrollBeforeFullscreen = 0;
function setStageFullscreen(on: boolean): void {
  if (on === document.body.classList.contains("qr-full")) return;
  if (on) scrollBeforeFullscreen = window.scrollY;
  document.body.classList.toggle("qr-full", on);
  resizeDisplay?.();
  // Entering: the stage IS the page now, start at its top. Leaving: put the
  // user back on the exact spot they expanded from.
  window.scrollTo(0, on ? 0 : scrollBeforeFullscreen);
}

stage.addEventListener("click", () => {
  setStageFullscreen(!document.body.classList.contains("qr-full"));
});
window.addEventListener("keydown", (event) => {
  if (event.key === "Escape") setStageFullscreen(false);
});

/** Switching what we're sending kills any stream in flight and clears the stage. */
function applyMode(): void {
  stopPreviousActivity();
  selectedFile = null;
  setStageFullscreen(false);
  stage.hidden = true;
  showStreamPanels(false);

  if (DEMO) {
    modePicker.hidden = true;
    paneFile.hidden = true;
    paneSnippet.hidden = true;
    paneDemo.hidden = false;
    setStatus("请选择演示内容以开始");
    return;
  }

  const mode = currentMode();
  paneDemo.hidden = true;
  paneFile.hidden = mode !== "file";
  paneSnippet.hidden = mode !== "snippet";
  // The heading used to say "Send a file" even with Text snippet selected.
  toolTitle.textContent = mode === "snippet" ? "发送文本" : "发送文件";
  setStatus(mode === "snippet" ? "请粘贴或输入文本以开始" : "请选择文件以开始");
  updateFilePicker();
  // A file left in the picker survives the switch, so re-arm it rather than
  // leaving a filename on screen next to "choose a file to begin".
  if (mode === "file" && cfgFile.files?.[0]) void selectFile();
}

/**
 * The one path from "user picked something" to a running stream.
 *
 * Kills any stream in flight, then packs the payload; a selection that lands
 * mid-pack (the generation guard) or fails to pack (throw → showError) leaves
 * the page idle rather than streaming something stale. Every way of choosing a
 * payload goes through here so the guard can't be subtly wrong in one copy.
 */
async function startSelection(
  status: string,
  prepare: () => Promise<{ name: string; size: number; packed: PackedOpticalFile }>,
): Promise<void> {
  const selectionGeneration = stopPreviousActivity();
  selectedFile = null;
  stage.hidden = true;
  setStatus(status);
  let prepared: { name: string; size: number; packed: PackedOpticalFile };
  try {
    prepared = await prepare();
  } catch (error) {
    if (selectionGeneration !== generation) return;
    showError(error instanceof Error ? error.message : String(error));
    return;
  }
  if (selectionGeneration !== generation) return;
  selectedFile = {
    name: prepared.name,
    size: prepared.size,
    payload: prepared.packed.container,
    compression: prepared.packed.compression,
    transmittedSize: prepared.packed.transmittedSize,
  };
  await startStream(true);
}

/** Demo payloads ship in public/, so they sit at the site root beside /send/. */
async function selectDemo(fileName: string): Promise<void> {
  await startSelection(`正在加载 ${fileName}...`, async () => {
    const response = await fetch(`../${fileName}`);
    if (!response.ok) throw new Error(`无法加载 ${fileName}（${response.status}）`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    return { name: fileName, size: bytes.length, packed: await packFile(fileName, "image/png", bytes) };
  });
}

async function selectFile(): Promise<void> {
  const file = cfgFile.files?.[0];
  if (!file) return;
  await startSelection(`正在准备 ${file.name}...`, async () => {
    // Checked here, off File.size, rather than after reading the bytes: a file
    // well past the limit should be refused instantly instead of after the
    // browser has spent time and memory materialising it. Name the actual size —
    // "too large" without a number leaves you guessing by how much.
    if (file.size === 0) {
      throw new Error(`${file.name} 是空文件，没有可发送的内容。`);
    }
    if (file.size > MAX_FILE_BYTES) {
      throw new Error(`${file.name} 的大小为 ${formatBytes(file.size)}，超过 ${MAX_FILE_LABEL} 限制。`);
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    return { name: file.name, size: file.size, packed: await packFile(file.name, file.type, bytes) };
  });
  updateFilePicker();
}

async function selectSnippet(): Promise<void> {
  await startSelection("正在准备文本...", async () => {
    const packed = await packSnippet(snippetText.value);
    return { name: "文本", size: packed.originalSize, packed };
  });
}

async function main() {
  // Both bounds come from MAX_SNIPPET_BYTES so they can't drift apart. maxLength
  // counts UTF-16 units and the real check counts UTF-8 bytes, which are never
  // fewer — so this is a loose guard and packSnippet() remains authoritative.
  snippetText.maxLength = MAX_SNIPPET_BYTES;
  snippetLabel.textContent = `要发送的文本 · 最大 ${MAX_SNIPPET_LABEL}`;
  restoreProfile();

  document.querySelector('.mode-nav a[href="../send/"]')?.setAttribute("aria-current", "page");
  if (DEMO) {
    const current = document.querySelector('.mode-nav a[href="../send/"]');
    if (current) current.textContent = "演示";
    for (const button of document.querySelectorAll<HTMLButtonElement>("[data-demo]")) {
      button.addEventListener("click", () => void selectDemo(button.dataset.demo!));
    }
  } else {
    cfgFile.addEventListener("change", () => void selectFile());
    // While a file is armed the picker label must NOT open the file dialog:
    // preventDefault cancels the label→input forwarding, and only the button
    // (or a keyboard activation of the hidden input, whose click bubbles up
    // through the label) stops the stream.
    paneFile.addEventListener("click", (event) => {
      if (!paneFile.classList.contains("has-file")) return;
      event.preventDefault();
      const target = event.target instanceof Element ? event.target : null;
      if (target && (target.closest(".file-picker-button") || target === cfgFile)) stopTransfer();
    });
    sendSnippetBtn.addEventListener("click", () => void selectSnippet());
    for (const input of modeInputs) input.addEventListener("change", applyMode);
  }
  for (const input of transportInputs) {
    input.addEventListener("change", () => {
      if (calibrationRunning) stopCalibration();
      updateTransportSettings();
      void startStream();
    });
  }
  applyMode();
  updateTransportSettings();
  window.addEventListener("resize", () => resizeDisplay?.());
  cfgProfile.addEventListener("change", () => {
    if (!isTransferProfileId(cfgProfile.value)) return;
    setProfile(getTransferProfile(cfgProfile.value), true);
    void startStream();
  });
  for (const el of [cfgFps, cfgBytes]) {
    el.addEventListener("change", () => {
      reconcileManualProfile();
      void startStream();
    });
  }
  for (const el of [cfgEcc, cfgSize]) {
    el.addEventListener("change", () => void startStream());
  }
  for (const el of [cfgRasterFps, cfgRasterBytes]) {
    el.addEventListener("change", () => {
      updateRasterMetricsPreview();
      void startStream();
    });
  }
  toggleCalibration.addEventListener("click", () => {
    if (calibrationRunning) stopCalibration();
    else void startCalibration();
  });
  await requestScreenWakeLock();
}

/** Only on a fresh pick — a settings change restarts the stream too, and
 *  yanking the page down every time you nudge tx fps is worse than useless. */
function scrollStageIntoView() {
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  requestAnimationFrame(() => {
    stage.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "start" });
  });
}

type EccLevel = "L" | "M" | "Q" | "H";

interface QrBatchImage {
  readonly image: ImageData;
  readonly version: number;
}

/** Build one display refresh. Each input byte array remains a complete QR with its own margin. */
function createQrBatchImage(
  payloads: readonly Uint8Array[],
  ecc: EccLevel,
  lockedVersion?: number,
): QrBatchImage {
  let version = lockedVersion;
  const rasters = payloads.map((bytes) => {
    const qr = QRCode.create(
      [{ data: bytes, mode: "byte" } as unknown as QRCode.QRCodeSegment],
      { errorCorrectionLevel: ecc, version, maskPattern: 4 },
    );
    version ??= qr.version;
    return rasterizeQr(qr.modules.size, qr.modules.data, MARGIN);
  });
  const grid = composeQrGrid(rasters);
  return {
    image: new ImageData(new Uint8ClampedArray(grid.pixels.buffer), grid.size, grid.size),
    version: version!,
  };
}

/** Render a bootstrap QR into the same 304-module square as a raster frame. */
function createRasterBootstrapImage(payload: Uint8Array): ImageData {
  const qr = QRCode.create(
    [{ data: payload, mode: "byte" } as unknown as QRCode.QRCodeSegment],
    {
      errorCorrectionLevel: RASTER_BOOTSTRAP_QR_ECC,
      version: RASTER_BOOTSTRAP_QR_VERSION,
      maskPattern: RASTER_BOOTSTRAP_QR_MASK_PATTERN,
    },
  );
  const source = rasterizeQr(
    qr.modules.size,
    qr.modules.data,
    RASTER_BOOTSTRAP_QR_QUIET_MODULES,
  );
  const raster = resizeRasterBootstrapQr(source);
  return new ImageData(
    new Uint8ClampedArray(raster.pixels.buffer),
    RASTER_GRID_MODULES,
    RASTER_GRID_MODULES,
  );
}

/** Own the unscaled raster and enlarge it only by a whole physical-pixel module scale. */
function createCanvasDisplay(displayPx: number, revealStage: boolean) {
  const staging = document.createElement("canvas");
  let rasterSize = 0;
  let scale = 1;
  let revealed = false;

  const sizeCanvas = () => {
    if (rasterSize === 0) return;
    const dpr = window.devicePixelRatio || 1;
    let cssBudget: number;
    if (document.body.classList.contains("qr-full")) {
      cssBudget = Math.min(window.innerWidth, window.innerHeight);
    } else {
      const containerWidth =
        stage.parentElement?.getBoundingClientRect().width ?? window.innerWidth;
      const stageStyle = getComputedStyle(stage);
      const horizontalChrome =
        Number.parseFloat(stageStyle.paddingLeft) +
        Number.parseFloat(stageStyle.paddingRight) +
        Number.parseFloat(stageStyle.borderLeftWidth) +
        Number.parseFloat(stageStyle.borderRightWidth);
      cssBudget = fitQrDisplaySize(
        window.innerWidth,
        window.innerHeight,
        containerWidth,
        displayPx,
        horizontalChrome,
      );
    }
    scale = Math.max(1, Math.floor((cssBudget * dpr) / rasterSize));
    staging.width = rasterSize;
    staging.height = rasterSize;
    canvas.width = rasterSize * scale;
    canvas.height = rasterSize * scale;
    canvas.style.width = `${(rasterSize * scale) / dpr}px`;
    canvas.style.height = `${(rasterSize * scale) / dpr}px`;
  };

  const setRasterSize = (size: number) => {
    if (rasterSize === size) return;
    rasterSize = size;
    sizeCanvas();
    resizeDisplay = sizeCanvas;
    if (revealStage && !revealed) {
      revealed = true;
      scrollStageIntoView();
    }
  };

  const draw = (image: ImageData) => {
    setRasterSize(image.width);
    staging.getContext("2d")!.putImageData(image, 0, 0);
    const context = canvas.getContext("2d")!;
    context.imageSmoothingEnabled = false;
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.drawImage(staging, 0, 0, canvas.width, canvas.height);
  };

  return { draw, setRasterSize };
}

function startStream(revealStage = false): Promise<void> {
  return currentTransport() === "raster"
    ? startRasterStream(revealStage)
    : startQrStream(revealStage);
}

async function startQrStream(revealStage = false) {
  const gen = stopPreviousActivity();
  showStreamPanels(false);
  if (!selectedFile) {
    setStageFullscreen(false);
    stage.hidden = true;
    setStatus(idleStatus());
    return;
  }
  const { name, size: fileSize, payload, compression, transmittedSize } = selectedFile;
  const txFps = Number(cfgFps.value);
  const frameBytes = Number(cfgBytes.value);
  const ecc = cfgEcc.value as EccLevel;
  const displayPx = Number(cfgSize.value);
  const batchCodeCount = codesPerTick;

  const sessionId = (Math.floor(Math.random() * 0xffff) + 1) & 0xffff;
  const blockLen = blockLength(frameBytes);
  if (!fitsInOneStream(payload.length, frameBytes)) {
    const offered = [...cfgBytes.options].map((option) => Number(option.value));
    const suggestion =
      smallestSufficientFrameSize(payload.length, offered) ?? minimumFrameBytes(payload.length);
    showError(
      `${formatBytes(payload.length)} 的载荷在每帧 ${frameBytes} 字节时需要 ` +
        `${sourceBlockCount(payload.length, frameBytes).toLocaleString()} 个数据块，` +
        `但单条流最多只能编号 ${MAX_SOURCE_BLOCKS.toLocaleString()} 个数据块。` +
        `请将每帧字节数提高到 ${suggestion} 或更高。`,
    );
    return;
  }
  const encoder = new LTEncoder(payload, blockLen, sessionId);
  const header: FrameHeader = {
    sessionId,
    seq: 0,
    k: encoder.k,
    blockLen,
    totalLen: payload.length,
    payloadFnv: fnv1a(payload),
  };

  let version: number | undefined;
  let nextSeq = 0;
  let streamReady = false;
  let generatorFailed = false;
  const queue: ImageData[] = [];
  const display = createCanvasDisplay(displayPx, revealStage);
  stage.hidden = false;

  const makeBatch = (): ImageData => {
    const batch = createSequentialBatch(nextSeq, batchCodeCount, (seq) =>
      packFrame({ ...header, seq }, encoder.encode(seq)),
    );
    nextSeq = batch.nextSeq;
    const rendered = createQrBatchImage(
      batch.items.map((item) => item.value),
      ecc,
      version,
    );
    version = rendered.version;
    if (!streamReady) {
      streamReady = true;
      display.setRasterSize(rendered.image.width);
      const matched = matchingTransferProfileId(txFps, frameBytes, batchCodeCount);
      spec("spec-profile").textContent = matched ?? "自定义";
      spec("spec-grid").textContent = `兼容二维码 · ${codeModeLabel(batchCodeCount)}`;
      spec("spec-fps").textContent = `${txFps} 帧/秒`;
      spec("spec-frame").textContent = `${frameBytes} 字节/码`;
      spec("spec-throughput").textContent = `${formatBytes(
        (frameBytes * txFps * batchCodeCount) / expectedFountainOverhead(encoder.k),
      )} /秒`;
      spec("spec-qr").textContent = `每码版本 V${version} · 纠错 ${ecc}`;
      spec("spec-rs").textContent = "不适用";
      spec("spec-payload").textContent = `${name} · ${formatBytes(fileSize)}`;
      spec("spec-compression").textContent =
        compression === "gzip" ? `gzip → ${formatBytes(transmittedSize)}` : "无压缩";
      spec("spec-k").textContent = `数据块数 K = ${encoder.k}`;
      showStreamPanels(true);
      setStatus(`正在发送 ${name}（兼容二维码 · ${matched ?? "自定义"} · ${codeModeLabel(batchCodeCount)}） - `);
      const share = document.createElement("button");
      share.type = "button";
      share.className = "text-button";
      share.textContent = "分享接收端链接";
      share.addEventListener("click", openShareDialog);
      specs.append(share);
    }
    return rendered.image;
  };

  // LOOKAHEAD counts display refresh batches, so an M profile queues 3 grids, not 3 codes.
  const pump = (max = LOOKAHEAD) => {
    if (generatorFailed || gen !== generation) return;
    try {
      for (let count = 0; count < max && queue.length < LOOKAHEAD; count++) {
        queue.push(makeBatch());
      }
    } catch (error) {
      generatorFailed = true;
      showError(error instanceof Error ? error.message : String(error));
    }
  };
  pump();

  const interval = 1000 / txFps;
  let nextAt = performance.now();
  const tick = (now: number) => {
    if (gen !== generation || generatorFailed) return;
    requestAnimationFrame(tick);
    if (now < nextAt) return;
    const image = queue.shift();
    pump(1);
    if (!image) {
      nextAt = now + interval;
      return;
    }
    display.draw(image);
    nextAt += interval;
    if (now - nextAt > 3 * interval) nextAt = now + interval;
  };
  requestAnimationFrame(tick);
}

async function startRasterStream(revealStage = false): Promise<void> {
  const gen = stopPreviousActivity();
  showStreamPanels(false);
  if (!selectedFile) {
    setStageFullscreen(false);
    stage.hidden = true;
    setStatus(idleStatus());
    return;
  }

  const { name, size: fileSize, payload, compression, transmittedSize } = selectedFile;
  const config = currentRasterTransportConfig();
  const metrics = rasterTransportMetrics(config);
  const codec = rasterCodecFor(config);
  const displayPx = Number(cfgSize.value);
  const sessionId = (Math.floor(Math.random() * 0xffff) + 1) & 0xffff;
  if (!fitsInOneStream(payload.length, config.packetBytesPerLane)) {
    showError(
      `${formatBytes(payload.length)} 的载荷超过高速光栅单条流容量，` +
        `需要 ${sourceBlockCount(payload.length, config.packetBytesPerLane).toLocaleString()} 个数据块。`,
    );
    return;
  }

  const encoder = new LTEncoder(payload, config.blockLen, sessionId);
  const header: FrameHeader = {
    sessionId,
    seq: 0,
    k: encoder.k,
    blockLen: config.blockLen,
    totalLen: payload.length,
    payloadFnv: fnv1a(payload),
  };
  const schedule = new CommittedRasterSchedule(config);
  const vsyncClock = new RasterVsyncClock(config.fps);
  let streamReady = false;
  let generatorFailed = false;
  const queue: Array<{
    image: ImageData;
    prepared: PreparedRasterTick<Uint8Array>;
  }> = [];
  const display = createCanvasDisplay(displayPx, revealStage);
  stage.hidden = false;

  const makeFrame = () => {
    const prepared = schedule.prepare((seq) =>
      packFrame({ ...header, seq }, encoder.encode(seq))
    );
    const tick = prepared.tick;
    let image: ImageData;
    if (tick.kind === "bootstrap") {
      image = createRasterBootstrapImage(packRasterBootstrap(config, sessionId, tick.epoch));
    } else {
      const raster = composeRasterFrame(
        tick.items.map((item) => item.value),
        config,
        tick.displayTick,
      );
      const rgba = rasterToRgba(raster);
      image = new ImageData(
        rgba.data as Uint8ClampedArray<ArrayBuffer>,
        rgba.width,
        rgba.height,
      );
    }

    if (!streamReady) {
      streamReady = true;
      display.setRasterSize(image.width);
      spec("spec-profile").textContent = `${config.fps} 帧/秒 · ${config.blockLen} 字节/路`;
      spec("spec-grid").textContent = "高速光栅（实验）";
      spec("spec-fps").textContent = `${metrics.fps} 帧/秒`;
      spec("spec-frame").textContent = `${metrics.blockLen} 字节/路`;
      spec("spec-throughput").textContent = `${formatBytes(
        Math.round(metrics.theoreticalPayloadBytesPerSecond),
      )} /秒`;
      spec("spec-qr").textContent = "全屏引导 QR · 启动 500 毫秒 / 每 5 秒刷新";
      spec("spec-rs").textContent = `${codec.rsCodewords} 组`;
      spec("spec-payload").textContent = `${name} · ${formatBytes(fileSize)}`;
      spec("spec-compression").textContent =
        compression === "gzip" ? `gzip → ${formatBytes(transmittedSize)}` : "无压缩";
      spec("spec-k").textContent = `数据块数 K = ${encoder.k}`;
      showStreamPanels(true);
      setStatus(`正在发送 ${name}（高速光栅（实验） · ${config.fps} 帧/秒 · ${config.blockLen} 字节/路） - `);
      const share = document.createElement("button");
      share.type = "button";
      share.className = "text-button";
      share.textContent = "分享接收端链接";
      share.addEventListener("click", openShareDialog);
      specs.append(share);
    }
    return { image, prepared };
  };

  const pump = (max = LOOKAHEAD) => {
    if (generatorFailed || gen !== generation) return;
    try {
      for (let count = 0; count < max && queue.length < LOOKAHEAD; count++) {
        queue.push(makeFrame());
      }
    } catch (error) {
      generatorFailed = true;
      showError(error instanceof Error ? error.message : String(error));
    }
  };
  pump();

  const tick = (now: number) => {
    if (gen !== generation || generatorFailed) return;
    requestAnimationFrame(tick);
    if (!vsyncClock.sample(now).due) return;
    const frame = queue.shift();
    if (!frame) {
      pump(1);
      return;
    }
    display.draw(frame.image);
    schedule.commit(frame.prepared);
    vsyncClock.commit();
    window.setTimeout(() => pump(1), 0);
  };
  requestAnimationFrame(tick);
}

function newCalibrationRunId(): number {
  let runId: number;
  if (lastCalibrationRunId === null) {
    const value = new Uint32Array(1);
    crypto.getRandomValues(value);
    runId = value[0]!;
  } else {
    runId = (lastCalibrationRunId + 1) >>> 0;
  }
  lastCalibrationRunId = runId;
  return runId;
}

function stopCalibration(): void {
  stopPreviousActivity();
  setStageFullscreen(false);
  stage.hidden = true;
  showStreamPanels(false);
  setStatus(idleStatus());
}

async function startCalibration(): Promise<void> {
  if (currentTransport() === "raster") return;
  const gen = stopPreviousActivity();
  const runId = newCalibrationRunId();
  calibrationRunning = true;
  toggleCalibration.textContent = "停止校准";
  selectedFile = null;
  cfgFile.value = "";
  updateFilePicker();
  setStageFullscreen(false);
  stage.hidden = true;
  showStreamPanels(false);

  let profileIndex = 0;
  while (gen === generation && calibrationRunning) {
    const completed = await displayCalibrationProfile(gen, runId, TRANSFER_PROFILES[profileIndex]!);
    if (!completed) return;
    profileIndex = (profileIndex + 1) % TRANSFER_PROFILES.length;
  }
}

function displayCalibrationProfile(
  gen: number,
  runId: number,
  profile: TransferProfile,
): Promise<boolean> {
  const ecc = cfgEcc.value as EccLevel;
  const display = createCanvasDisplay(Number(cfgSize.value), false);
  const totalTicks = calibrationTotalTicks(profile);
  const warmupTicks = calibrationWarmupTicks(profile);
  const queue: ImageData[] = [];
  let nextTickToGenerate = 0;
  let displayedTicks = 0;
  let version: number | undefined;
  let generatorFailed = false;

  const makeBatch = (): ImageData => {
    const tick = nextTickToGenerate++;
    const payloads = Array.from({ length: profile.codesPerTick }, (_, slot) =>
      packCalibrationFrame({ runId, profileId: profile.id, tick, slot }),
    );
    const rendered = createQrBatchImage(payloads, ecc, version);
    if (version === undefined) {
      version = rendered.version;
      display.setRasterSize(rendered.image.width);
      spec("spec-profile").textContent = profile.id;
      spec("spec-grid").textContent = `兼容二维码 · ${codeModeLabel(profile.codesPerTick)}`;
      spec("spec-fps").textContent = `${profile.fps} 帧/秒`;
      spec("spec-frame").textContent = `${profile.frameBytes} 字节/码`;
      spec("spec-throughput").textContent = "不适用";
      spec("spec-qr").textContent = `每码版本 V${version} · 纠错 ${ecc}`;
      spec("spec-payload").textContent = "独立校准帧（DCAL）";
      spec("spec-compression").textContent = "不适用";
      spec("spec-k").textContent = "不适用";
      showStreamPanels(true);
      stage.hidden = false;
    }
    return rendered.image;
  };

  const pump = (max = LOOKAHEAD) => {
    if (generatorFailed || gen !== generation) return;
    try {
      for (
        let count = 0;
        count < max && queue.length < LOOKAHEAD && nextTickToGenerate < totalTicks;
        count++
      ) {
        queue.push(makeBatch());
      }
    } catch (error) {
      generatorFailed = true;
      showError(error instanceof Error ? error.message : String(error));
    }
  };
  pump();

  const interval = 1000 / profile.fps;
  let nextAt = performance.now();
  return new Promise((resolve) => {
    const tick = (now: number) => {
      if (gen !== generation || generatorFailed) {
        resolve(false);
        return;
      }
      if (now < nextAt) {
        requestAnimationFrame(tick);
        return;
      }
      if (displayedTicks === totalTicks) {
        resolve(true);
        return;
      }
      const image = queue.shift();
      pump(1);
      if (!image) {
        nextAt = now + interval;
        requestAnimationFrame(tick);
        return;
      }
      display.draw(image);
      const phase = displayedTicks < warmupTicks ? "预热" : "采样";
      const phaseTick =
        phase === "预热" ? displayedTicks + 1 : displayedTicks - warmupTicks + 1;
      const phaseTotal = phase === "预热" ? warmupTicks : totalTicks - warmupTicks;
      setStatus(
        `正在校准 ${profile.id} · ${codeModeLabel(profile.codesPerTick)} · ` +
          `${phase} ${phaseTick}/${phaseTotal}`,
      );
      displayedTicks++;
      nextAt += interval;
      if (now - nextAt > 3 * interval) nextAt = now + interval;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

void main();
