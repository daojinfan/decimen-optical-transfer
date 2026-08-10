// Receiver: camera → WASM QR decode in workers → fountain decoder → file.
//
// Field lessons baked in:
// - iOS treats `frameRate: {ideal: 60}` as a suggestion and delivers 30.
//   Demand `exact` first (it works at 1280-wide), fall back to `ideal`.
// - requestVideoFrameCallback chains survive a stopped stream and resume on
//   the next one — a generation counter prevents zombie capture loops.
// - Progress must track frames COLLECTED: LT peeling back-loads its solve
//   cascade, so blocks-solved looks stalled and then teleports to done.
// - Android Chrome exposes torch / focusMode / frameRate.max through
//   getCapabilities; iOS Safari exposes none of them. shared/platform.ts owns
//   the probing, so everything here is capability-gated rather than UA-gated.

import { LTDecoder } from "../shared/fountain";
import {
  estimateTransferProgress,
  expectedFountainOverhead,
  formatDuration,
} from "../shared/progress";
import { createDecodeWorker } from "./worker-factory";
import { NoSignalHintTimer } from "../shared/no-signal";
import {
  DecodeWorkerPool,
  type DecodeJob,
  type DecodeResult,
} from "../shared/worker-pool";
import { ScanModeController } from "../shared/scan-mode";
import { FixedRoiController, type LocatedCode } from "../shared/fixed-roi";
import { isSnippet, snippetText } from "../shared/snippet";
import {
  fnv1a,
  parseFrame,
  streamIdentity,
  unpackFile,
  verifyFile,
  type OpticalFile,
} from "../shared/protocol";
import { NO_SIGNAL_HINT_FRAME_BYTES, NO_SIGNAL_HINT_TX_FPS } from "../shared/send-settings";
import { statusLine } from "../shared/status-line";
import { requestScreenWakeLock } from "../shared/wake-lock";
import { applyAdvancedConstraint, probeCameraCapabilities } from "../shared/platform";
import { closeOnBackdropClick } from "../shared/dialog";
import {
  parseCalibrationFrame,
  type CalibrationMetrics,
  type ParsedCalibrationFrame,
} from "../shared/calibration";
import { getTransferProfile, TRANSFER_PROFILES } from "../shared/transfer-profiles";
import {
  ReceiveCalibrationSession,
  type CalibrationEndReason,
  type CalibrationSessionSnapshot,
} from "./calibration-session";
import type { RasterBootstrap } from "../shared/raster-bootstrap";
import { RASTER_BOOTSTRAP_QR_VERSION } from "../shared/raster-bootstrap-display";
import type { RasterReceiveClient } from "./raster-client";
import type { ParsedRasterPacket } from "./raster-receive";

const startBtn = document.getElementById("start") as HTMLButtonElement;
const video = document.getElementById("video") as HTMLVideoElement;
const preview = document.getElementById("preview")!;
const stats = document.getElementById("stats")!;
const progressEl = document.getElementById("progress")!;
const bar = document.getElementById("bar")!;
const progressStatus = document.getElementById("progress-status")!;
const progressLabel = document.getElementById("progress-label")!;
const etaLabel = document.getElementById("eta-label")!;
const result = document.getElementById("result")!;
const metricsEl = document.getElementById("metrics")!;
const diagnosticsEl = document.getElementById("diagnostics") as HTMLDetailsElement | null;
const settingsEl = document.getElementById("settings")!;
const cfgWidth = document.getElementById("cfg-width") as HTMLSelectElement;
const cfgCapFps = document.getElementById("cfg-capfps") as HTMLSelectElement;
const cfgWorkers = document.getElementById("cfg-workers") as HTMLSelectElement;
const cameraActual = document.getElementById("camera-actual")!;
const noSignalToast = document.getElementById("no-signal")!;
const noSignalDialog = document.getElementById("no-signal-dialog") as HTMLDialogElement;
const noSignalTips = document.getElementById("no-signal-tips")!;
const calibrationPanel = document.getElementById("calibration-panel") as HTMLDetailsElement;
const calibrationMetrics = document.getElementById("calibration-metrics")!;
const calibrationFinish = document.getElementById("calibration-finish") as HTMLButtonElement;
const calibrationResult = document.getElementById("calibration-result") as HTMLDetailsElement;
const calibrationRecommendation = document.getElementById("calibration-recommendation")!;
const calibrationSummary = document.getElementById("calibration-summary")!;
const calibrationResultMetrics = document.getElementById("calibration-result-metrics")!;
const calibrationResultClose = document.getElementById("calibration-result-close") as HTMLButtonElement;
const metric = (id: string) => document.getElementById(id)!;

// Nothing has decoded in this long → the sender is almost certainly too dense
// for this camera. The first nudge comes quickly (a dead link is dead within
// seconds); a dismissed one comes back on a longer leash, because dismissing
// it doesn't make the transfer start working but the advice has been seen.
const NO_SIGNAL_FIRST_MS = 8_000;
const NO_SIGNAL_DISMISSED_MS = 15_000;

// Sliding window for the capture/decode fps metrics — the per-second rates in
// updateStats() are derived from this, so the window and the divisor can't
// drift apart.
const STATS_WINDOW_MS = 2000;

let stream: MediaStream | null = null;
let decoder: LTDecoder | null = null;
let streamKey = "";
let startTs = 0;
let captureGen = 0;
let done = false;
let settingsWired = false;
let statsTimer: ReturnType<typeof setInterval> | undefined;

let noSignal = new NoSignalHintTimer(NO_SIGNAL_FIRST_MS, NO_SIGNAL_DISMISSED_MS);
const scanMode = new ScanModeController();
const fixedRoi = new FixedRoiController();
const calibration = new ReceiveCalibrationSession(scanMode);
const pool = new DecodeWorkerPool(createDecodeWorker, onWorkerDecoded);
const captureTimes: number[] = [];
let rasterClient: RasterReceiveClient | null = null;
let rasterActivationGeneration = 0;
startBtn.onclick = () => void start();

// The header nav markup is shared verbatim between both tool pages; each page
// marks its own link. Optional because the standalone build swaps the nav for
// a badge. Same story on the sender.
document.querySelector('.mode-nav a[href="../receive/"]')?.setAttribute("aria-current", "page");

const { setStatus, showError } = statusLine(stats);
const calibrationMetricValues = buildCalibrationMetrics(calibrationMetrics);
const calibrationResultMetricValues = buildCalibrationMetrics(calibrationResultMetrics);

// The toast asks one question; the answers live in the dialog. The tip list is
// built here rather than in the HTML so its numbers stay tied to the shared
// send-settings constants the sender's controls are rendered from.
for (const line of [
  `在发送端打开“传输设置”，将“每帧字节数”降至 ${NO_SIGNAL_HINT_FRAME_BYTES}。`,
  `如果仍无法识别，再将发送端的“发送帧率”降至 ${NO_SIGNAL_HINT_TX_FPS}。`,
  "让二维码尽量填满摄像头画面，并固定手机；手持抖动导致的自动对焦变化通常是主要原因。",
  "将发送端屏幕亮度调到最高。",
]) {
  const item = document.createElement("li");
  item.textContent = line;
  noSignalTips.append(item);
}

document.getElementById("no-signal-help")!.addEventListener("click", () => {
  noSignalDialog.showModal();
});
document.getElementById("no-signal-dismiss")!.addEventListener("click", dismissNoSignal);
document.getElementById("no-signal-close")!.addEventListener("click", () => noSignalDialog.close());
// A tap on the backdrop closes too — geometry-tested, see shared/dialog.ts.
closeOnBackdropClick(noSignalDialog);
// close fires on the button, Esc, the backdrop, and the programmatic close
// when a frame finally decodes — all of them mean the advice has been seen.
noSignalDialog.addEventListener("close", dismissNoSignal);

calibrationFinish.addEventListener("click", () => {
  if (!calibration.isRunning) return;
  finishCalibration(performance.now(), "manual");
});
calibrationResultClose.addEventListener("click", () => {
  calibrationResult.style.display = "none";
});

function dismissNoSignal() {
  noSignalToast.hidden = true;
  noSignal.dismiss(performance.now());
}

/** By the time a transfer ends the camera, worker pool and stats timer are all
 *  torn down and `done` is latched, so a reload is the honest way back to a
 *  live receiver — and it drops the recovered bytes from memory on the way. */
function restartButton(label: string): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "secondary-button";
  button.textContent = label;
  button.addEventListener("click", () => window.location.reload());
  return button;
}

/** Put the page back the way it was so a refused camera can be retried without
 *  a reload. Tapping "Block" by accident on the permission prompt is easy, and
 *  a dead page with no button is a bad answer to it. */
function offerRetry(message: string) {
  clearRasterPipeline();
  startBtn.disabled = false;
  startBtn.style.display = "";
  startBtn.textContent = "启动摄像头";
  preview.style.display = "none";
  metricsEl.style.display = "none";
  if (diagnosticsEl) diagnosticsEl.style.display = "none";
  showError(message);
}

async function start() {
  if (!navigator.mediaDevices?.getUserMedia) {
    // On insecure origins the API doesn't exist AT ALL — this is the plain-
    // http-over-LAN case. localhost is exempt; other hosts need https.
    showError(
      "摄像头需要安全上下文。请通过 HTTPS 提供此页面；`npm run dev` 已默认启用 HTTPS。",
    );
    return;
  }
  const captureWidth = Number(cfgWidth.value);
  const captureFps = Number(cfgCapFps.value);
  // Nothing on the page changes until the camera is actually running: the
  // error paths below all have to leave a usable Start button behind.
  startBtn.disabled = true;
  startBtn.textContent = "正在启动...";
  clearRasterPipeline();
  const base: MediaTrackConstraints = {
    facingMode: "environment",
    width: { ideal: captureWidth },
    height: { ideal: Math.round((captureWidth * 3) / 4) },
  };
  try {
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { ...base, frameRate: { exact: captureFps } },
      });
    } catch {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { ...base, frameRate: { ideal: captureFps } },
      });
    }
  } catch (err) {
    const denied = err instanceof DOMException && err.name === "NotAllowedError";
    offerRetry(
      denied
        ? "摄像头权限被拒绝。请允许访问后，再次点击“启动摄像头”。"
        : `摄像头：${err instanceof Error ? err.message : String(err)}`,
    );
    return;
  }

  startBtn.style.display = "none";
  // "": back to the stylesheet's flex — the zone centers the camera box.
  preview.style.display = "";
  metricsEl.style.display = "grid";
  if (diagnosticsEl) diagnosticsEl.style.display = "block";
  video.srcObject = stream;
  await video.play().catch(() => undefined);
  const settings = stream.getVideoTracks()[0]?.getSettings();
  setStatus(
    `摄像头 ${settings?.width}×${settings?.height}@${settings?.frameRate} - 正在搜索数据流...`,
  );

  pool.resize(Number(cfgWorkers.value));
  scanMode.reset();
  fixedRoi.reset();
  reportCameraSettings();
  void applyCameraExtras();
  if (!settingsWired) {
    settingsWired = true;
    for (const el of [cfgWidth, cfgCapFps, cfgWorkers]) {
      el.addEventListener("change", () => void applyReceiveSettings());
    }
  }

  noSignal.cameraStarted(performance.now());
  captureGen++;
  scheduleFrame(captureGen);
  statsTimer = setInterval(updateStats, 500);
  await requestScreenWakeLock();
}

/** Report what the camera actually negotiated — iOS in particular will happily
 *  hand back 30 fps after accepting a request for 60. */
function reportCameraSettings() {
  const track = stream?.getVideoTracks()[0];
  if (!track) return;
  const s = track.getSettings();
  const askedFps = Number(cfgCapFps.value);
  const gotFps = Math.round(s.frameRate ?? 0);
  const fpsNote = gotFps && gotFps !== askedFps ? `（请求 ${askedFps}）` : "";
  cameraActual.textContent =
    `摄像头 ${s.width}×${s.height} @ ${gotFps} 帧/秒${fpsNote} · ` +
    `${pool.size} 个解码线程 · 设置已实时应用`;
}

/** Use what this camera can actually do, probed rather than UA-sniffed.
 *  Continuous autofocus is applied silently — a lens hunting between frames is
 *  the top decode killer, and a camera that refuses is left as it was. Frame
 *  rates the current mode can't reach are grayed out. */
async function applyCameraExtras() {
  const track = stream?.getVideoTracks()[0];
  if (!track) return;
  const caps = probeCameraCapabilities(track);
  if (caps.continuousFocus) {
    await applyAdvancedConstraint(track, { focusMode: "continuous" });
  }
  if (caps.maxFrameRate) {
    for (const option of Array.from(cfgCapFps.options)) {
      option.disabled = Number(option.value) > caps.maxFrameRate;
    }
  }
}

async function applyReceiveSettings() {
  // finish() has already torn the pool down — don't resurrect it.
  if (done) return;
  clearRasterPipeline();
  pool.resize(Number(cfgWorkers.value));
  const track = stream?.getVideoTracks()[0];
  if (!track) return;
  const width = Number(cfgWidth.value);
  try {
    await track.applyConstraints({
      width: { ideal: width },
      height: { ideal: Math.round((width * 3) / 4) },
      frameRate: { ideal: Number(cfgCapFps.value) },
    });
  } catch {
    // Some devices (notably iOS) refuse a live reconfigure. Keep the stream we
    // have rather than tearing down a transfer in progress.
    cameraActual.textContent = "当前摄像头不支持实时修改，请重新启动后应用";
    return;
  }
  fixedRoi.reset();
  scanMode.reset();
  reportCameraSettings();
}

type VideoRVFC = HTMLVideoElement & { requestVideoFrameCallback?: (cb: () => void) => number };

function scheduleFrame(gen: number) {
  if (done || gen !== captureGen) return;
  const v = video as VideoRVFC;
  const next = () => {
    if (done || gen !== captureGen) return;
    captureFrame();
    scheduleFrame(gen);
  };
  if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(next);
  else requestAnimationFrame(next);
}

const grab = document.createElement("canvas");
const roiCanvases = Array.from({ length: 4 }, () => document.createElement("canvas"));
let frameId = 0;

function captureFrame() {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh) return;
  const now = performance.now();
  captureTimes.push(now);
  const rasterRoute = rasterClient?.routeFrame(now, calibration.isRunning) ?? "qr";
  if (rasterRoute === "drop") return;
  if (rasterRoute === "raster") {
    const id = frameId++;
    if (!rasterClient!.submitSource(video, id)) {
      rasterClient!.submit(grabFullFrame(vw, vh), id);
    }
    return;
  }

  if (pool.busyCount === pool.size) return; // all busy — drop it, no harm done
  if (fixedRoi.expire(now)) scanMode.reset();

  if (fixedRoi.active) {
    const available = pool.size - pool.busyCount;
    const regions = fixedRoi.nextRegions(available, vw, vh);
    if (fixedRoi.active) {
      for (const region of regions) {
        const canvas = roiCanvases[region.index]!;
        if (canvas.width !== region.w || canvas.height !== region.h) {
          canvas.width = region.w;
          canvas.height = region.h;
        }
        const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
        ctx.drawImage(
          video,
          region.x,
          region.y,
          region.w,
          region.h,
          0,
          0,
          region.w,
          region.h,
        );
        const img = ctx.getImageData(0, 0, region.w, region.h);
        pool.submit(
          {
            id: frameId++,
            buf: img.data.buffer,
            w: region.w,
            h: region.h,
            maxSymbols: 1,
            scanMode: "roi",
            region: {
              generation: region.generation,
              index: region.index,
              originX: region.x,
              originY: region.y,
            },
          },
          [img.data.buffer],
        );
      }
      return;
    }
    // A live camera resize invalidated the pixel coordinates.
    scanMode.reset();
  }

  const img = grabFullFrame(vw, vh);
  const request = scanMode.request(now);
  const submitted = pool.submit(
    {
      id: frameId++,
      buf: img.data.buffer,
      w: vw,
      h: vh,
      maxSymbols: request.maxSymbols,
      scanMode: request.mode,
    },
    [img.data.buffer],
  );
  if (submitted) scanMode.recordSubmission(request);
}

function grabFullFrame(width: number, height: number): ImageData {
  if (grab.width !== width || grab.height !== height) {
    grab.width = width;
    grab.height = height;
  }
  const ctx = grab.getContext("2d", { willReadFrequently: true })!;
  ctx.drawImage(video, 0, 0);
  return ctx.getImageData(0, 0, width, height);
}

type ParsedFrame = NonNullable<ReturnType<typeof parseFrame>>;

async function onWorkerDecoded(results: DecodeResult[], job: DecodeJob) {
  const now = performance.now();
  const { parseRasterBootstrap } = await import("../shared/raster-bootstrap");
  const frames: Array<{ parsed: ParsedFrame; located: LocatedCode }> = [];
  for (const result of results) {
    let bootstrap: RasterBootstrap | undefined;
    try {
      bootstrap = parseRasterBootstrap(result.bytes);
    } catch {
      bootstrap = undefined;
    }
    if (bootstrap) {
      const qrVersion = (result as DecodeResult & { qrVersion?: number }).qrVersion;
      if (qrVersion !== RASTER_BOOTSTRAP_QR_VERSION) continue;
      void activateRaster(bootstrap, result.position, qrVersion, now);
      continue;
    }
    const calibrationFrame = parseCalibrationFrame(result.bytes);
    if (calibrationFrame) {
      onCalibrationDecoded(calibrationFrame, now);
      continue;
    }
    const parsed = parseFrame(result.bytes);
    if (parsed) {
      if (calibration.isRunning) finishCalibration(now, "file-frame");
      frames.push({
        parsed,
        located: {
          identity: streamIdentity(parsed.header),
          position: result.position,
        },
      });
    }
  }
  if (job.scanMode !== "roi") {
    scanMode.observe(job.scanMode, frames.map(({ located }) => located.identity), now);
    if (job.scanMode === "probe" || job.scanMode === "multi") {
      fixedRoi.observeFull(frames.map(({ located }) => located), job.w, job.h, now);
    }
  } else if (job.region) {
    fixedRoi.observeRegion(
      job.region,
      frames.find(({ located }) => located.identity === fixedRoi.identity)?.located,
      now,
    );
  }
  for (const { parsed } of frames) onDecoded(parsed);
}

async function activateRaster(
  bootstrap: RasterBootstrap,
  quadrilateral: DecodeResult["position"],
  qrVersion: number,
  now: number,
) {
  const generation = rasterActivationGeneration;
  const { RasterReceiveClient } = await import("./raster-client");
  if (done || generation !== rasterActivationGeneration) return;
  if (calibration.isRunning) finishCalibration(now, "file-frame");
  fixedRoi.reset();
  scanMode.reset();
  rasterClient ??= new RasterReceiveClient(onRasterPackets);
  rasterClient.lock(bootstrap, quadrilateral, qrVersion, now);
  markSignalDecoded();
}

function onRasterPackets(frames: ParsedRasterPacket[], now: number) {
  if (done) return;
  let effectiveBytes = 0;
  for (const parsed of frames) {
    if (calibration.isRunning) finishCalibration(now, "file-frame");
    if (onDecoded(parsed)) effectiveBytes += parsed.block.length;
  }
  rasterClient?.recordEffectiveBytes(effectiveBytes, now);
}

function clearRasterPipeline() {
  rasterActivationGeneration++;
  rasterClient?.reset();
  rasterClient = null;
}

function onCalibrationDecoded(frame: ParsedCalibrationFrame, now: number) {
  if (done) return;
  const outcome = calibration.ingest(frame, now);
  if (outcome.started) {
    fixedRoi.reset();
    suppressNoSignalHint();
    calibrationResult.style.display = "none";
    calibrationPanel.style.display = "block";
    setStatus("已进入接收端校准，正在测量六档传输配置...");
  }
  if (outcome.snapshot.phase === "running") renderCalibrationProgress(outcome.snapshot);
  else if (outcome.completed) showCalibrationResult(outcome.snapshot);
}

function onDecoded(parsed: ParsedFrame): boolean {
  if (done) return false;
  const { header, block } = parsed;
  markSignalDecoded();
  // streamIdentity() covers every header field that has to hold constant, not
  // just the session id — see the note on it in protocol.ts.
  const identity = streamIdentity(header);
  if (!decoder || streamKey !== identity) {
    decoder = new LTDecoder(header.k, header.blockLen, header.sessionId, header.totalLen);
    streamKey = identity;
    startTs = performance.now();
    progressEl.style.display = "block";
    progressStatus.style.display = "flex";
  }
  const framesNew = decoder.framesNew;
  decoder.addFrame(header.seq, block);
  const accepted = decoder.framesNew > framesNew;
  updateProgressEstimate();

  if (decoder.isComplete) {
    const payload = decoder.assemble()!;
    const seconds = (performance.now() - startTs) / 1000;
    const ok = fnv1a(payload) === header.payloadFnv;
    void finish(payload, ok, seconds);
  }
  return accepted;
}

function updateProgressEstimate() {
  if (!decoder) return;
  const elapsed = Math.max(0, (performance.now() - startTs) / 1000);
  const estimate = estimateTransferProgress(
    decoder.k,
    decoder.framesNew,
    elapsed,
    decoder.solvedCount,
  );
  const percent = estimate.fraction * 100;
  const shownPercent = percent < 10 ? percent.toFixed(1) : percent.toFixed(0);
  bar.style.width = `${percent.toFixed(1)}%`;
  progressEl.setAttribute("aria-valuenow", String(Math.floor(percent)));
  progressLabel.textContent =
    `${shownPercent}% · ${decoder.solvedCount}/${decoder.k} 个数据块`;
  // Held back for the first few frames — a two-frame sample reads wildly wrong.
  const rate = decoder.framesNew >= 4 ? ` · ${goodputKbs(elapsed).toFixed(1)} KB/s` : "";
  etaLabel.textContent =
    (estimate.etaSeconds === undefined
      ? estimate.phase === "decoding"
        ? `${decoder.framesNew} 帧 · 正在解码`
        : "正在估算时间..."
      : `约 ${formatDuration(estimate.etaSeconds)} · ${decoder.framesNew} 帧`) + rate;
}

/** Payload KB/s, discounting the frames the fountain spends on overhead. That
 *  discount is k-dependent — assuming a flat 1.18 over-reported small transfers
 *  by up to 2×, because a short stream needs far more redundancy per block. */
function goodputKbs(elapsed: number): number {
  if (!decoder) return 0;
  return (
    (decoder.framesNew * decoder.blockLen) /
    expectedFountainOverhead(decoder.k) /
    1024 /
    Math.max(0.1, elapsed)
  );
}

async function finish(container: Uint8Array, hashOk: boolean, seconds: number) {
  done = true;
  captureGen++;
  // Tear the whole capture pipeline down: the camera, the stats timer, and the
  // decode pool. Each worker holds its own ~940 KB zxing WASM instance, which
  // is worth reclaiming on a phone the moment the last frame is in.
  stream?.getTracks().forEach((t) => t.stop());
  clearInterval(statsTimer);
  statsTimer = undefined;
  pool.resize(0);
  clearRasterPipeline();
  preview.style.display = "none";
  // The transfer is over and the pipeline is gone: settings for a camera that
  // no longer exists would just be a dead control panel.
  settingsEl.style.display = "none";
  // The metrics stay, frozen at their last tick — but "Live" is no longer
  // true, so the panel relabels itself as the record of the run it now is.
  const diagnosticsLabel = diagnosticsEl?.querySelector("summary");
  if (diagnosticsLabel) diagnosticsLabel.textContent = "传输摘要";
  bar.style.width = "100%";
  progressEl.setAttribute("aria-valuenow", "100");
  etaLabel.textContent = `总计 ${formatDuration(seconds)}`;
  try {
    if (!hashOk) throw new Error("光学数据流校验值不匹配。");
    const file = await unpackFile(container);
    if (!(await verifyFile(file))) throw new Error("恢复的文件未通过 SHA-256 校验。");

    // The container carries its own media type, so the receiver never has to be
    // told in advance whether a file or a text snippet is coming.
    const rate = (container.length / 1024 / seconds).toFixed(1);
    const gzipNote = file.compression === "gzip" ? "已解压 gzip · " : "";
    if (isSnippet(file)) {
      progressLabel.textContent = "100% · 文本已恢复";
      setStatus("");
      showSnippet(
        snippetText(file),
        `文本 · ${seconds.toFixed(1)} 秒 · ${rate} KB/s · ${gzipNote}SHA-256 校验通过 ✓`,
      );
      return;
    }

    progressLabel.textContent = "100% · 文件已恢复";
    const kb = Math.round(file.bytes.length / 1024);
    // The run's numbers belong under the heading, not up in the camera status
    // line — which is done for good and goes quiet.
    setStatus("");
    const summary = document.createElement("p");
    summary.className = "hint";
    summary.textContent =
      `${kb} KB · ${seconds.toFixed(1)} 秒 · ${rate} KB/s · ${gzipNote}SHA-256 校验通过 ✓`;
    const heading = document.createElement("div");
    heading.className = "done";
    heading.textContent = "传输完成";
    const url = URL.createObjectURL(new Blob([file.bytes as BlobPart], { type: file.type }));
    const download = document.createElement("a");
    download.className = "download";
    download.href = url;
    download.download = file.name;
    download.textContent = `保存 ${file.name}`;
    // Reading order of the finished page: heading, the run's numbers, the
    // thing that arrived, Save under it, "Receive another file", and the
    // Transfer summary panel last in its natural spot after #result.
    result.replaceChildren(heading, summary);
    if (file.type.startsWith("image/")) {
      const image = document.createElement("img");
      image.className = "received";
      image.alt = `已接收文件预览：${file.name}`;
      image.src = url;
      result.append(image);
    } else if (file.type.startsWith("video/") || file.type.startsWith("audio/")) {
      const player = document.createElement(file.type.startsWith("video/") ? "video" : "audio");
      player.className = "received";
      player.controls = true;
      player.preload = "metadata";
      player.setAttribute("aria-label", `已接收文件：${file.name}`);
      // Inline, and never autoplay — the user taps play (which is also the
      // gesture that lets it start with sound).
      if (player instanceof HTMLVideoElement) player.playsInline = true;
      const src = await servableMediaUrl(file, url);
      if (src !== url) {
        // AVFoundation has been seen bypassing service workers for media
        // loads; if the cache path 404s, fall back to the blob rather than
        // leaving a dead player.
        player.addEventListener("error", () => { player.src = url; }, { once: true });
      }
      player.src = src;
      result.append(player);
    }
    const actions = document.createElement("div");
    actions.className = "note-actions";
    actions.append(download);
    const endActions = document.createElement("div");
    endActions.className = "note-actions";
    endActions.append(restartButton("继续接收文件"));
    // The received bytes sit in the Cache API so the media player can range
    // over them (see servableMediaUrl) — which means they outlive the page.
    // Offer the scrub right where the transfer ends.
    if ("caches" in window) endActions.append(clearCacheButton());
    result.append(actions, endActions);
  } catch (error) {
    // Everything is already torn down by this point, so the only way back to a
    // live receiver is a reload. Offer it: a failed checksum used to leave the
    // page dead with nothing but an error string on it.
    bar.classList.add("error");
    etaLabel.textContent = "传输失败";
    showError(error instanceof Error ? error.message : String(error));
    const heading = document.createElement("div");
    heading.className = "failed";
    heading.textContent = "传输失败";
    const detail = document.createElement("p");
    detail.className = "received-note";
    detail.textContent =
      "未能从该数据流恢复出可用内容。请重新启动发送端，然后再次扫描；" +
      "未完成的传输只会损失本次等待时间。";
    result.replaceChildren(heading, detail, restartButton("重试"));
  }
}

/** Deletes the received-media cache — the one thing Decimen persists (see
 *  servableMediaUrl). Handing the phone over shouldn't mean handing over the
 *  last transfer. A player still streaming from the cache falls back to its
 *  blob URL via the error listener wired in finish(). */
function clearCacheButton(): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "secondary-button";
  button.textContent = "清除 Decimen 缓存";
  button.addEventListener("click", () => {
    button.disabled = true;
    caches.delete("received-media").then(
      () => {
        button.textContent = "缓存已清除";
      },
      () => {
        button.textContent = "清除失败，请重试";
        button.disabled = false;
      },
    );
  });
  return button;
}

/** A playable URL for received media. iOS Safari will not reliably play media
 *  handed to <video>/<audio> as a blob: URL — WebKit's media loader wants real
 *  HTTP semantics, Range requests included (a lesson inherited from the
 *  original demo's range-shim worker). The bytes go into the Cache API and
 *  come back out through the service worker's range-aware route at a real URL
 *  (see runtimeCaching in vite.config.ts). The blob URL stands in when no
 *  worker controls the page: first ever visit, or the standalone file. */
async function servableMediaUrl(file: OpticalFile, blobUrl: string): Promise<string> {
  try {
    if (!navigator.serviceWorker?.controller) return blobUrl;
    // Resolved against the page (one directory deep), landing on the site
    // root — where the worker's route matches under any deploy subpath.
    const target = new URL("../received-media/current", window.location.href).href;
    const cache = await caches.open("received-media");
    await cache.put(
      target,
      new Response(new Blob([file.bytes as BlobPart]), {
        headers: {
          "Content-Type": file.type,
          "Content-Length": String(file.bytes.length),
        },
      }),
    );
    // The query defeats the media element's memory of this URL from an
    // earlier transfer; the worker matches with ignoreSearch.
    return `${target}?v=${Date.now()}`;
  } catch {
    return blobUrl;
  }
}

/**
 * Seconds of camera and not one decoded frame.
 *
 * Both real fixes are on the SENDER, which is the non-obvious part — someone
 * staring at a blank receiver reaches for the phone. The defaults (2953 bytes
 * per frame at 60 fps) are tuned for a close-range phone-to-phone demo and are
 * exactly the combination that fails on an ordinary monitor at arm's length.
 *
 * The toast itself only asks the question; the sender-side advice sits behind
 * its Help button in a modal. It stops for good on the first frame that
 * parses, which is the only thing that actually means it worked.
 */
function showNoSignalHint() {
  noSignalToast.hidden = false;
}

/** Nothing is persisted: the text lives here until the page is closed. The
 *  summary line mirrors the file path — run stats under the heading, not up
 *  in the camera status line. */
function showSnippet(text: string, summaryLine: string) {
  const heading = document.createElement("div");
  heading.className = "done";
  heading.textContent = "已接收文本";

  const summary = document.createElement("p");
  summary.className = "hint";
  summary.textContent = summaryLine;

  const body = document.createElement("p");
  body.className = "received-note";
  body.textContent = text;

  const actions = document.createElement("div");
  actions.className = "note-actions";
  const copy = document.createElement("button");
  copy.type = "button";
  copy.className = "text-button";
  copy.textContent = "复制";
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(text);
      copy.textContent = "已复制";
      setTimeout(() => { copy.textContent = "复制"; }, 1500);
    } catch {
      copy.textContent = "复制失败";
    }
  });
  actions.append(copy, restartButton("继续接收文件"));

  result.replaceChildren(heading, summary, body, actions);
}

function updateStats() {
  if (done) return;
  const now = performance.now();
  const prune = (a: number[]) => {
    while (a.length > 0 && a[0]! < now - STATS_WINDOW_MS) a.shift();
  };
  prune(captureTimes);
  const perSecond = (a: number[]) => a.length / (STATS_WINDOW_MS / 1000);
  metric("m-cap").textContent = perSecond(captureTimes).toFixed(0);
  metric("m-mode").textContent = fixedRoi.active ? "固定四区" : "全帧搜索";
  const raster = rasterClient?.diagnostics;
  const rates = raster?.rates;
  metric("m-raster-profile").textContent = raster?.configLabel ?? "—";
  metric("m-raster-path").textContent = raster?.samplingPath ?? "—";
  metric("m-raster-unique").textContent = rates?.uniqueRasterFps.toFixed(1) ?? "—";
  metric("m-raster-packets").textContent = rates?.lanePacketsPerSecond.toFixed(1) ?? "—";
  metric("m-raster-full").textContent = rates?.completeFramesPerSecond.toFixed(1) ?? "—";
  metric("m-raster-rate").textContent = rates
    ? `${rates.effectiveKiBPerSecond.toFixed(1)} KiB/s`
    : decoder ? `${goodputKbs(Math.max(0.1, (now - startTs) / 1000)).toFixed(1)} KiB/s` : "—";
  metric("m-raster-stages").textContent = rates
    ? `${rates.samplingMs.toFixed(1)} / ${rates.phaseReferenceMs.toFixed(1)} / ${rates.rsEnvelopeMs.toFixed(1)} / ${rates.totalMs.toFixed(1)} ms`
    : "—";
  metric("m-raster-rejects").textContent = raster
    ? `定位 ${raster.locatorRejected} · Phase ${raster.phaseRejected} · 参考 ${raster.referenceRejected} · RS ${raster.rsRejected} · 包络 ${raster.envelopeRejected} · 配置 ${raster.configRejected} · 包 ${raster.packetRejected}`
    : "—";
  metric("m-raster-candidates").textContent = raster
    ? `重复 ${raster.duplicateCandidates} · 替换 ${raster.replacedCandidates} · 定位 ${raster.trackingRuns}`
    : "—";
  metric("m-raster-relock").textContent = String(raster?.relockCount ?? 0);
  if (raster && raster.state !== "QR_ACQUIRE") metric("m-mode").textContent = raster.state;
  if (calibration.isRunning) {
    const snapshot = calibration.tick(now);
    if (snapshot.phase === "complete") showCalibrationResult(snapshot);
    else renderCalibrationProgress(snapshot);
  } else if (noSignal.tick(now)) showNoSignalHint();
  if (!decoder) return;
  const elapsed = (now - startTs) / 1000;
  updateProgressEstimate();
  metric("m-time").textContent = `${elapsed.toFixed(0)} 秒`;
  metric("m-frames").textContent = `${decoder.framesNew}/${decoder.framesDup}`;
  metric("m-k").textContent = String(decoder.k);
  metric("m-block").textContent = `${decoder.blockLen} B`;
  metric("m-payload").textContent = `${Math.round(decoder.totalLen / 1024)} KB`;
}

function markSignalDecoded() {
  if (!noSignal.frameDecoded()) return;
  noSignalToast.hidden = true;
  // The dialog's premise ("nothing decoded") just became false mid-read.
  if (noSignalDialog.open) noSignalDialog.close();
}

function suppressNoSignalHint() {
  noSignalToast.hidden = true;
  if (noSignalDialog.open) noSignalDialog.close();
}

function buildCalibrationMetrics(container: HTMLElement): Map<string, HTMLElement> {
  const values = new Map<string, HTMLElement>();
  for (const profile of TRANSFER_PROFILES) {
    const item = document.createElement("div");
    item.className = "metric";
    const key = document.createElement("div");
    key.className = "k";
    key.textContent = `${profile.id} · ${profile.codesPerTick === 1 ? "单码" : "四码（实验）"}`;
    const value = document.createElement("div");
    value.className = "v";
    value.textContent = "等待有效样本";
    item.append(key, value);
    container.append(item);
    values.set(profile.id, value);
  }
  return values;
}

function renderCalibrationMetrics(
  metrics: readonly CalibrationMetrics[],
  values: ReadonlyMap<string, HTMLElement>,
) {
  for (const item of metrics) {
    const value = values.get(item.profileId)!;
    if (item.uniqueCodes === 0) {
      value.textContent = item.runCount > 0 ? "预热中或暂无有效样本" : "等待有效样本";
      continue;
    }
    const gap = Number.isFinite(item.maxNoFrameGapSeconds)
      ? `${item.maxNoFrameGapSeconds.toFixed(2)} 秒`
      : "无样本";
    value.replaceChildren(
      `有效码率 ${item.uniqueCodesPerSecond.toFixed(1)} 码/秒`,
      document.createElement("br"),
      `成功率 ${(item.successRate * 100).toFixed(0)}%`,
      document.createElement("br"),
      `最大空窗 ${gap}`,
    );
  }
}

function renderCalibrationProgress(snapshot: CalibrationSessionSnapshot) {
  renderCalibrationMetrics(snapshot.metrics, calibrationMetricValues);
  progressEl.style.display = "block";
  progressStatus.style.display = "flex";
  progressEl.setAttribute("aria-label", "校准进度");
  const profileProgress = (snapshot.sampledProfiles / TRANSFER_PROFILES.length) * 100;
  const timeProgress = (snapshot.elapsedMs / snapshot.timeoutMs) * 100;
  const percent = Math.min(99, Math.max(profileProgress, timeProgress));
  bar.style.width = `${percent.toFixed(1)}%`;
  progressEl.setAttribute("aria-valuenow", String(Math.floor(percent)));
  progressLabel.textContent = `校准 ${snapshot.sampledProfiles}/6 档`;
  const secondsLeft = Math.max(0, Math.ceil((snapshot.timeoutMs - snapshot.elapsedMs) / 1_000));
  etaLabel.textContent = `最长等待还剩 ${secondsLeft} 秒`;
}

function finishCalibration(now: number, reason: Exclude<CalibrationEndReason, "all-profiles" | "timeout">) {
  const snapshot = calibration.finish(now, reason);
  if (snapshot.phase === "complete") showCalibrationResult(snapshot);
}

function showCalibrationResult(snapshot: CalibrationSessionSnapshot) {
  const recommendation = snapshot.recommendation;
  if (!recommendation) return;
  calibrationPanel.style.display = "none";
  noSignal = new NoSignalHintTimer(NO_SIGNAL_FIRST_MS, NO_SIGNAL_DISMISSED_MS);
  noSignal.cameraStarted(performance.now());
  restoreTransferProgress();
  renderCalibrationMetrics(snapshot.metrics, calibrationResultMetricValues);

  const profile = getTransferProfile(recommendation.profileId);
  const selectedMetrics =
    recommendation.metrics ?? snapshot.metrics.find(({ profileId }) => profileId === profile.id)!;
  calibrationRecommendation.textContent =
    `推荐 ${profile.id} · ${profile.codesPerTick === 1 ? "单码" : "四码（实验）"} · ` +
    `预测有效速率 ${(selectedMetrics.predictedEffectiveBytesPerSecond / 1024).toFixed(1)} KB/s`;

  const reason =
    snapshot.endReason === "all-profiles"
      ? "已完成完整校准周期，六档均取得有效样本。"
      : snapshot.endReason === "timeout"
        ? "已达到 30 秒等待上限。"
        : snapshot.endReason === "file-frame"
          ? "已检测到正式文件帧，校准已结束并继续接收。"
          : "已按你的操作结束校准。";
  calibrationSummary.textContent =
    reason +
    (recommendation.reason === "fallback"
      ? " 校准数据未达到可靠阈值，已明确回退到 S2。"
      : " 推荐结果来自本次实测。") +
    " 摄像头保持运行，可直接扫描文件。";
  calibrationResult.open = true;
  calibrationResult.style.display = "block";
  setStatus("校准已结束，摄像头正在继续搜索文件流...");
}

function restoreTransferProgress() {
  progressEl.setAttribute("aria-label", "传输恢复进度");
  if (decoder) {
    progressEl.style.display = "block";
    progressStatus.style.display = "flex";
    updateProgressEstimate();
    return;
  }
  progressEl.style.display = "none";
  progressStatus.style.display = "none";
  bar.style.width = "0%";
  progressEl.setAttribute("aria-valuenow", "0");
  progressLabel.textContent = "0% · 0 帧";
  etaLabel.textContent = "正在估算时间...";
}
