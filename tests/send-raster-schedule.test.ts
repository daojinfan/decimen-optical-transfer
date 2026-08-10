import assert from "node:assert/strict";
import test from "node:test";
import {
  RASTER_FPS_OPTIONS,
  RASTER_PROFILES,
  RASTER_TRANSPORT_CONFIGS,
  getRasterTransportConfig,
} from "../shared/raster-profile.ts";
import {
  RASTER_BOOTSTRAP_INTERVAL_TICKS,
  RASTER_FOUNTAIN_OVERHEAD,
  RasterSchedule,
  rasterDisplayMetrics,
  rasterTickPlan,
  rasterTransportMetrics,
} from "../shared/raster-schedule.ts";

test("legacy cadence remains available without a v2 transport config", () => {
  const schedule = new RasterSchedule();
  const kinds: string[] = [];
  const seqs: number[] = [];
  const bootstrapEpochs: number[] = [];
  for (let tick = 0; tick <= 120; tick++) {
    const item = schedule.next((seq) => seq);
    kinds.push(item.kind);
    if (item.kind === "bootstrap") bootstrapEpochs.push(item.epoch);
    else seqs.push(...item.items.map(({ seq }) => seq));
  }
  assert.equal(RASTER_BOOTSTRAP_INTERVAL_TICKS, 60);
  assert.equal(kinds[0], "bootstrap");
  assert.equal(kinds[60], "bootstrap");
  assert.equal(kinds[120], "bootstrap");
  assert.deepEqual(bootstrapEpochs, [0, 1, 2]);
  assert.equal(seqs.length, 118 * 4);
  assert.deepEqual(seqs.slice(0, 8), [0, 1, 2, 3, 4, 5, 6, 7]);
});

test("tick plans round bootstrap durations up to whole display ticks", () => {
  const expected = [
    [10, 5, 50, 2, 48],
    [15, 8, 75, 3, 72],
    [20, 10, 100, 4, 96],
    [24, 12, 120, 5, 115],
    [30, 15, 150, 6, 144],
    [60, 30, 300, 12, 288],
  ];
  assert.deepEqual(
    RASTER_FPS_OPTIONS.map((fps) => {
      const plan = rasterTickPlan(fps);
      return [fps, plan.startupBootstrapTicks, plan.cycleTicks, plan.refreshBootstrapTicks, plan.dataTicks];
    }),
    expected,
  );
});

test("v2 starts with 500 ms bootstrap and refreshes at each five-second boundary", () => {
  const config = getRasterTransportConfig(15, 1000)!;
  const plan = rasterTickPlan(config.fps);
  const schedule = new RasterSchedule(config);
  const bootstrapTicks: Array<[number, number]> = [];
  const seqs: number[] = [];

  for (let tick = 0; tick < plan.cycleTicks * 2 + plan.refreshBootstrapTicks; tick++) {
    const item = schedule.next((seq) => seq);
    if (item.kind === "bootstrap") bootstrapTicks.push([tick, item.epoch]);
    else seqs.push(...item.items.map(({ seq }) => seq));
  }

  assert.deepEqual(
    bootstrapTicks,
    [
      ...Array.from({ length: plan.startupBootstrapTicks }, (_, tick) => [tick, 0] as [number, number]),
      ...Array.from({ length: plan.refreshBootstrapTicks }, (_, offset) => [plan.cycleTicks + offset, 1] as [number, number]),
      ...Array.from({ length: plan.refreshBootstrapTicks }, (_, offset) => [plan.cycleTicks * 2 + offset, 2] as [number, number]),
    ],
  );
  assert.deepEqual(seqs, Array.from({ length: seqs.length }, (_, index) => index));
  assert.equal(schedule.fountainSeq, seqs.length);
});

test("display tick wraps independently while v2 fountain sequence stays continuous", () => {
  const schedule = new RasterSchedule(getRasterTransportConfig(60, 1975)!);
  const seqs: number[] = [];
  for (let tick = 0; tick <= 512; tick++) {
    const item = schedule.next((seq) => seq);
    assert.equal(item.displayTick, tick & 0xff);
    if (item.kind === "data") seqs.push(...item.items.map(({ seq }) => seq));
  }
  assert.deepEqual(seqs, Array.from({ length: seqs.length }, (_, index) => index));
});

test("all 24 settings expose the exact steady-state theoretical rate", () => {
  assert.equal(RASTER_TRANSPORT_CONFIGS.length, 24);
  for (const config of RASTER_TRANSPORT_CONFIGS) {
    const metrics = rasterTransportMetrics(config);
    const expected = config.fps * 4 * config.blockLen *
      (metrics.plan.dataTicks / metrics.plan.cycleTicks) / RASTER_FOUNTAIN_OVERHEAD;
    assert.equal(metrics.theoreticalPayloadBytesPerSecond, expected);
    assert.equal(rasterDisplayMetrics(config).theoreticalPayloadBytesPerSecond, expected);
  }
});

test("v1 H1 and H2 metrics remain compatible", () => {
  for (const profile of [RASTER_PROFILES.H1, RASTER_PROFILES.H2]) {
    assert.deepEqual(rasterDisplayMetrics(profile), {
      profileName: profile.name,
      fps: profile.fps,
      lanePayloadBytes: 1975,
      theoreticalPayloadBytesPerSecond: profile.payloadBytesPerSecond / RASTER_FOUNTAIN_OVERHEAD,
    });
  }
});
