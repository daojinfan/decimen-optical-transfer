import assert from "node:assert/strict";
import test from "node:test";
import {
  composeRasterFrame,
  RASTER_PHASE_TAGS,
  RASTER_REFERENCE_CELLS,
  type LogicalRaster,
} from "../shared/raster-grid.ts";
import { packRasterBootstrap, parseRasterBootstrap } from "../shared/raster-bootstrap.ts";
import { encodeRasterEcc } from "../shared/raster-ecc.ts";
import { packRasterEnvelope, padRasterEnvelope } from "../shared/raster-envelope.ts";
import { RasterLockController } from "../shared/raster-lock.ts";
import {
  RASTER_CENTER_GAP_MODULES,
  RASTER_EDGE_MARGIN_MODULES,
  RASTER_ENCODED_BYTES,
  RASTER_LANE_MODULES,
  RASTER_MARKER_MODULES,
  RASTER_BLOCK_LENGTH_OPTIONS,
  RASTER_PROFILES,
  getRasterTransportConfig,
  rasterCodecFor,
} from "../shared/raster-profile.ts";
import {
  decodeSampledRaster,
  resolveRasterWorkerConfig,
  type RasterWorkerFrameResult,
} from "../receive/raster-worker.ts";
import {
  gateRasterPackets,
  RasterReceiveClient,
  type RasterVideoSampler,
} from "../receive/raster-client.ts";
import { parseRasterPackets } from "../receive/raster-receive.ts";
import { packFrame } from "../shared/protocol.ts";
import { RASTER_BOOTSTRAP_QR_VERSION } from "../shared/raster-bootstrap-display.ts";

const packets = [0, 1, 2, 3].map((lane) => Uint8Array.from({ length: 500 }, (_, i) => (lane * 53 + i * 97) & 0xff));
const quad = {
  topLeft: { x: 10, y: 10 }, topRight: { x: 610, y: 10 },
  bottomLeft: { x: 10, y: 610 }, bottomRight: { x: 610, y: 610 },
};

test("phase disagreement and reference corruption reject the whole camera frame", () => {
  const phase = composeRasterFrame(packets, RASTER_PROFILES.H1, 0x12);
  const other = composeRasterFrame(packets, RASTER_PROFILES.H1, 0x34);
  const bottom = RASTER_PHASE_TAGS.bottom;
  for (let y = 0; y < bottom.height; y++) {
    const offset = (bottom.y + y) * phase.size + bottom.x;
    phase.modules.set(other.modules.subarray(offset, offset + bottom.width), offset);
  }
  const phaseResult = decodeSampledRaster(phase, RASTER_PROFILES.H1);
  assert.equal(phaseResult.phaseRejected, 1);
  assert.equal(phaseResult.packets.length, 0);

  const reference = composeRasterFrame(packets, RASTER_PROFILES.H1, 1);
  const black = RASTER_REFERENCE_CELLS[0]!;
  reference.modules[black.y * reference.size + black.x] ^= 1;
  const referenceResult = decodeSampledRaster(reference, RASTER_PROFILES.H1);
  assert.equal(referenceResult.referenceRejected, 1);
  assert.equal(referenceResult.packets.length, 0);
});

test("RS and envelope CRC failures erase only the damaged lane", () => {
  const rs = composeRasterFrame(packets, RASTER_PROFILES.H1, 7);
  for (let symbol = 0; symbol < 17; symbol++) flipLaneDataBit(rs, 0, symbol * 9 * 8);
  const rsResult = decodeSampledRaster(rs, RASTER_PROFILES.H1);
  assert.equal(rsResult.laneSuccess, 3);
  assert.equal(rsResult.rsRejected, 1);
  assert.deepEqual(rsResult.packets, packets.slice(1));

  const crc = composeRasterFrame(packets, RASTER_PROFILES.H1, 8);
  const invalidEnvelope = padRasterEnvelope(packRasterEnvelope(packets[0]!, RASTER_PROFILES.H1));
  invalidEnvelope[8 + packets[0]!.length] ^= 1;
  replaceLaneEncoded(crc, 0, encodeRasterEcc(invalidEnvelope, RASTER_PROFILES.H1, 0));
  const crcResult = decodeSampledRaster(crc, RASTER_PROFILES.H1);
  assert.equal(crcResult.laneSuccess, 3);
  assert.equal(crcResult.envelopeRejected, 1);
  assert.deepEqual(crcResult.packets, packets.slice(1));
});

test("only packets accepted by parseFrame cross into the LT decoder path", () => {
  const valid = packFrame(
    { sessionId: 7, seq: 3, k: 2, blockLen: 4, totalLen: 8, payloadFnv: 123 },
    Uint8Array.of(1, 2, 3, 4),
  );
  const invalid = Uint8Array.of(1, 2, 3, 4);
  const parsed = parseRasterPackets([invalid, valid]);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0]!.header.seq, 3);
  assert.deepEqual(parsed[0]!.block, Uint8Array.of(1, 2, 3, 4));
});

test("receiver decodes every v2 block length and its matching RS group", () => {
  for (const blockLen of RASTER_BLOCK_LENGTH_OPTIONS) {
    const profile = getRasterTransportConfig(24, blockLen)!;
    const sourcePackets = Array.from({ length: 4 }, (_, lane) => packFrame(
      {
        sessionId: 0x4321,
        seq: lane,
        k: 1,
        blockLen,
        totalLen: blockLen,
        payloadFnv: 0x12345678,
      },
      Uint8Array.from({ length: blockLen }, (_, index) => (lane * 29 + index) & 0xff),
    ));
    const result = decodeSampledRaster(composeRasterFrame(sourcePackets, profile, 0x55), profile);
    assert.equal(result.laneSuccess, 4, `blockLen=${blockLen}`);
    assert.equal(result.rsRejected, 0, `blockLen=${blockLen}`);
    assert.deepEqual(result.packets, sourcePackets, `blockLen=${blockLen}`);
  }
});

test("worker rejects mismatched v2 and legacy transport configurations", () => {
  const v2 = getRasterTransportConfig(24, 500)!;
  const valid = {
    profileId: v2.id,
    fps: v2.fps,
    blockLen: v2.blockLen,
    codec: rasterCodecFor(v2),
  } as const;
  assert.equal(resolveRasterWorkerConfig(valid), v2);
  assert.equal(resolveRasterWorkerConfig({ ...valid, fps: 30 }), null);
  assert.equal(resolveRasterWorkerConfig({ ...valid, blockLen: 1000 }), null);
  assert.equal(resolveRasterWorkerConfig({ ...valid, codec: { ...valid.codec, rsCodewords: 9 } }), null);

  const legacy = RASTER_PROFILES.H1;
  const legacyConfig = {
    profileId: legacy.id,
    fps: legacy.fps,
    blockLen: legacy.blockLen,
    codec: rasterCodecFor(legacy),
  } as const;
  assert.equal(resolveRasterWorkerConfig(legacyConfig), legacy);
  assert.equal(resolveRasterWorkerConfig({ ...legacyConfig, codec: { ...legacyConfig.codec, formatId: 2 } }), null);
});

test("packet gate rejects block length, session, and stream identity drift", () => {
  const bootstrap = parseRasterBootstrap(packRasterBootstrap(RASTER_PROFILES.H1, 7, 10));
  const packet = (header: Parameters<typeof packFrame>[0]) =>
    packFrame(header, Uint8Array.from({ length: header.blockLen }, (_, index) => index & 0xff));
  const valid = parseRasterPackets([packet({
    sessionId: 7, seq: 1, k: 2, blockLen: 1975, totalLen: 3_950, payloadFnv: 11,
  })])[0]!;
  const wrongBlock = parseRasterPackets([packet({
    sessionId: 7, seq: 2, k: 2, blockLen: 500, totalLen: 1_000, payloadFnv: 11,
  })])[0]!;
  const wrongSession = parseRasterPackets([packet({
    sessionId: 8, seq: 3, k: 2, blockLen: 1975, totalLen: 3_950, payloadFnv: 11,
  })])[0]!;
  const wrongStream = parseRasterPackets([packet({
    sessionId: 7, seq: 4, k: 3, blockLen: 1975, totalLen: 5_925, payloadFnv: 12,
  })])[0]!;

  const first = gateRasterPackets([valid], bootstrap, undefined);
  assert.deepEqual(first.packets, [valid]);
  assert.equal(first.rejected, 0);
  const mixed = gateRasterPackets([wrongBlock, wrongSession, wrongStream, valid], bootstrap, first.streamKey);
  assert.deepEqual(mixed.packets, [valid]);
  assert.equal(mixed.rejected, 3);
  assert.equal(mixed.streamKey, first.streamKey);
});

test("v1 receiver labels stay Chinese while retaining the internal profile key", () => {
  const lock = new RasterLockController();
  const bootstrap = parseRasterBootstrap(packRasterBootstrap(RASTER_PROFILES.H2, 7, 10));
  lock.observeBootstrap(bootstrap, quad, 0);
  assert.equal(lock.snapshot.profileName, "H2");
  assert.match(lock.snapshot.profileLabel!, /30帧\/秒/);
  assert.doesNotMatch(lock.snapshot.profileLabel!, /H[12]/);
});

test("configRejected worker results count as bounded failures, never successes", () => {
  const originalWorker = (globalThis as unknown as { Worker?: typeof Worker }).Worker;
  const workers: FakeRasterWorker[] = [];
  class TestWorker implements Worker {
    onmessage: ((this: Worker, ev: MessageEvent) => unknown) | null = null;
    onmessageerror: ((this: Worker, ev: MessageEvent) => unknown) | null = null;
    onerror: ((this: AbstractWorker, ev: ErrorEvent) => unknown) | null = null;
    readonly state = workers;
    constructor() { workers.push(this); }
    postMessage(message: unknown): void { this.lastMessage = message; }
    terminate(): void {}
    addEventListener(): void {}
    removeEventListener(): void {}
    dispatchEvent(): boolean { return false; }
    lastMessage: unknown;
  }
  type FakeRasterWorker = TestWorker;
  (globalThis as unknown as { Worker: typeof Worker }).Worker = TestWorker as unknown as typeof Worker;
  try {
    let packetCalls = 0;
    const client = new RasterReceiveClient(() => { packetCalls++; });
    const bootstrap = parseRasterBootstrap(packRasterBootstrap(RASTER_PROFILES.H1, 7, 10));
    client.lock(bootstrap, quad, RASTER_BOOTSTRAP_QR_VERSION, 0);
    const result: RasterWorkerFrameResult = {
      type: "frame", id: 1, displayTick: undefined, observedDisplayTick: undefined, packets: [],
      laneSuccess: 0, locatorRejected: 0, phaseRejected: 0, referenceRejected: 0,
      rsRejected: 0, envelopeRejected: 0, configRejected: 1,
      diagnostics: { locatorScore: 0, referenceContrast: 0, referenceMismatches: 0 },
      quadrilateral: undefined,
      uniqueTick: false, duplicateCandidate: false, replacedCandidate: false,
      trackingPerformed: false, candidateDisposition: "rejected",
      timings: { samplingMs: 0, phaseReferenceMs: 0, rsEnvelopeMs: 0, totalMs: 0 },
    };
    for (let i = 0; i < 3; i++) workers[0]!.onmessage!({ data: result } as MessageEvent);
    assert.equal(client.diagnostics.configRejected, 3);
    assert.equal(client.diagnostics.state, "RASTER_RECOVERING");
    assert.equal(packetCalls, 0);
  } finally {
    if (originalWorker === undefined) delete (globalThis as unknown as { Worker?: typeof Worker }).Worker;
    else (globalThis as unknown as { Worker: typeof Worker }).Worker = originalWorker;
  }
});

test("locked receiver keeps every available frame on the WebGL gray path", () => {
  const originalWorker = (globalThis as unknown as { Worker?: typeof Worker }).Worker;
  const workers: TestWorker[] = [];
  class TestWorker implements Worker {
    onmessage: ((this: Worker, ev: MessageEvent) => unknown) | null = null;
    onmessageerror: ((this: Worker, ev: MessageEvent) => unknown) | null = null;
    onerror: ((this: AbstractWorker, ev: ErrorEvent) => unknown) | null = null;
    lastMessage: unknown;
    constructor() { workers.push(this); }
    postMessage(message: unknown): void { this.lastMessage = message; }
    terminate(): void {}
    addEventListener(): void {}
    removeEventListener(): void {}
    dispatchEvent(): boolean { return false; }
  }
  let disposed = false;
  let sampledBounds: { readonly min: number; readonly max: number } | undefined;
  const sampler: RasterVideoSampler = {
    sample(_source, _quadrilateral, _targetSize, sourceBounds) {
      sampledBounds = sourceBounds;
      return {
        gray: new Uint8Array(304 * 304),
        width: 304,
        height: 304,
        diagnostics: {
          path: "r8", uploadMs: 1, warpMs: 2, readbackMs: 3,
          sourceWidth: 1280, sourceHeight: 720, targetWidth: 304, targetHeight: 304,
        },
      };
    },
    dispose() { disposed = true; },
  };
  (globalThis as unknown as { Worker: typeof Worker }).Worker = TestWorker as unknown as typeof Worker;
  try {
    const client = new RasterReceiveClient(() => undefined, () => sampler);
    const bootstrap = parseRasterBootstrap(packRasterBootstrap(RASTER_PROFILES.H1, 7, 10));
    client.lock(bootstrap, quad, RASTER_BOOTSTRAP_QR_VERSION, 0);
    assert.deepEqual(
      Array.from({ length: 12 }, (_, index) => client.routeFrame(index * 50, false)),
      Array.from({ length: 12 }, () => "raster"),
    );
    assert.equal(client.submitSource({} as TexImageSource, 9), true);
    const message = workers[0]!.lastMessage as {
      readonly type: string;
      readonly id: number;
      readonly w: number;
      readonly h: number;
      readonly samplingMs: number;
      readonly buf: ArrayBuffer;
    };
    assert.deepEqual(
      { type: message.type, id: message.id, w: message.w, h: message.h, samplingMs: message.samplingMs },
      { type: "gray", id: 9, w: 304, h: 304, samplingMs: 6 },
    );
    assert.equal(message.buf.byteLength, 304 * 304);
    assert.ok(sampledBounds && sampledBounds.min > 40 && sampledBounds.max < 264);
    assert.equal(client.diagnostics.samplingPath, "WebGL2 R8");
    client.reset();
    assert.equal(disposed, true);
  } finally {
    if (originalWorker === undefined) delete (globalThis as unknown as { Worker?: typeof Worker }).Worker;
    else (globalThis as unknown as { Worker: typeof Worker }).Worker = originalWorker;
  }
});

test("bounded failures recover and a new bootstrap relocks within three seconds", () => {
  const lock = new RasterLockController({ failureThreshold: 3, staleAfterMs: 5_000, recoveryTimeoutMs: 3_000 });
  const first = parseRasterBootstrap(packRasterBootstrap(RASTER_PROFILES.H1, 7, 10));
  lock.observeBootstrap(first, quad, 0);
  lock.observeRasterFailure("phase", 100);
  lock.observeRasterFailure("locator", 150);
  assert.equal(lock.state, "RASTER_LOCKED");
  lock.observeRasterFailure("locator", 200);
  assert.equal(lock.state, "RASTER_RECOVERING");
  assert.equal(lock.tick(2_900), "RASTER_RECOVERING");
  const next = parseRasterBootstrap(packRasterBootstrap(RASTER_PROFILES.H2, 7, 11));
  lock.observeBootstrap(next, quad, 2_950);
  assert.equal(lock.state, "RASTER_LOCKED");
  assert.equal(lock.snapshot.profileName, "H2");
  assert.equal(lock.snapshot.relockCount, 1);
  lock.reset();
  assert.equal(lock.state, "QR_ACQUIRE");
});

function laneOrigin(lane: number) {
  const pitch = RASTER_LANE_MODULES + RASTER_CENTER_GAP_MODULES;
  return { x: RASTER_EDGE_MARGIN_MODULES + (lane & 1) * pitch, y: RASTER_EDGE_MARGIN_MODULES + (lane >>> 1) * pitch };
}

function markerOrigin(lane: number) {
  return { x: lane & 1 ? RASTER_LANE_MODULES - RASTER_MARKER_MODULES : 0, y: lane & 2 ? RASTER_LANE_MODULES - RASTER_MARKER_MODULES : 0 };
}

function isMarker(x: number, y: number, lane: number) {
  const marker = markerOrigin(lane);
  return x >= marker.x && x < marker.x + RASTER_MARKER_MODULES && y >= marker.y && y < marker.y + RASTER_MARKER_MODULES;
}

function flipLaneDataBit(raster: LogicalRaster, lane: number, targetBit: number) {
  const origin = laneOrigin(lane);
  let bit = 0;
  for (let y = 0; y < RASTER_LANE_MODULES; y++) for (let x = 0; x < RASTER_LANE_MODULES; x++) {
    if (isMarker(x, y, lane)) continue;
    if (bit++ !== targetBit) continue;
    raster.modules[(origin.y + y) * raster.size + origin.x + x] ^= 1;
    return;
  }
  throw new Error("test bit is outside lane");
}

function replaceLaneEncoded(raster: LogicalRaster, lane: number, encoded: Uint8Array) {
  assert.equal(encoded.length, RASTER_ENCODED_BYTES);
  const origin = laneOrigin(lane);
  let bit = 0;
  for (let y = 0; y < RASTER_LANE_MODULES; y++) for (let x = 0; x < RASTER_LANE_MODULES; x++) {
    if (isMarker(x, y, lane) || bit >= encoded.length * 8) continue;
    raster.modules[(origin.y + y) * raster.size + origin.x + x] = (encoded[bit >>> 3]! >>> (7 - (bit & 7))) & 1;
    bit++;
  }
  assert.equal(bit, encoded.length * 8);
}
