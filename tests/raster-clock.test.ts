import assert from "node:assert/strict";
import test from "node:test";
import { getRasterTransportConfig } from "../shared/raster-profile.ts";
import {
  CommittedRasterSchedule,
  RafRefreshEstimator,
  RasterVsyncClock,
} from "../shared/raster-clock.ts";

const REFRESH_60_MS = 1000 / 60;

function committedRefreshes(targetFps: number, refreshCount: number): number[] {
  const clock = new RasterVsyncClock(targetFps);
  const commits: number[] = [];
  for (let refresh = 0; refresh < refreshCount; refresh++) {
    if (clock.sample(refresh * REFRESH_60_MS).due) {
      commits.push(refresh);
      clock.commit();
    }
  }
  return commits;
}

test("60 Hz integer scheduling holds every data frame for exact refresh counts", () => {
  for (const [fps, hold] of [[30, 2], [20, 3], [15, 4]] as const) {
    const commits = committedRefreshes(fps, 25);
    assert.deepEqual(
      commits.slice(1).map((refresh, index) => refresh - commits[index]!),
      Array(commits.length - 1).fill(hold),
    );
  }
});

test("refresh estimation stays at 60 Hz across occasional dropped callbacks", () => {
  const estimator = new RafRefreshEstimator();
  const refreshes = [0, 1, 2, 4, 5, 6, 7, 9, 10, 11, 12];
  const observations = refreshes.map((refresh) =>
    estimator.observe(refresh * REFRESH_60_MS)
  );
  const dropped = observations[3]!;
  const final = observations.at(-1)!;
  assert.equal(dropped.elapsedRefreshes, 2);
  assert.equal(final.stable, true);
  assert.ok(Math.abs(final.refreshHz - 60) < 0.001);
});

test("a missed callback counts toward the current integer hold", () => {
  const clock = new RasterVsyncClock(30);
  assert.equal(clock.sample(0).due, true);
  clock.commit();
  assert.equal(clock.sample(REFRESH_60_MS).due, false);
  const afterDrop = clock.sample(3 * REFRESH_60_MS);
  assert.equal(afterDrop.elapsedRefreshes, 2);
  assert.equal(afterDrop.due, true);
  clock.commit();
});

test("startup timestamp jitter cannot break the provisional 60 Hz hold", () => {
  const clock = new RasterVsyncClock(30);
  assert.equal(clock.sample(0).due, true);
  clock.commit();
  const jittered = clock.sample(17.5);
  assert.equal(jittered.stable, false);
  assert.equal(jittered.mode, "integer");
  assert.equal(jittered.holdRefreshes, 2);
  assert.equal(jittered.due, false);
  assert.equal(clock.sample(34).due, true);
});

test("an empty prepared queue leaves both clocks due and unadvanced", () => {
  const config = getRasterTransportConfig(30, 500)!;
  const schedule = new CommittedRasterSchedule(config);
  const clock = new RasterVsyncClock(30);
  for (let bootstrap = 0; bootstrap < 15; bootstrap++) {
    schedule.commit(schedule.prepare((seq) => seq));
  }
  const first = schedule.prepare((seq) => seq);
  assert.equal(first.tick.kind, "data");
  assert.deepEqual(first.tick.items.map(({ seq }) => seq), [0, 1, 2, 3]);

  assert.equal(clock.sample(0).due, true);
  schedule.commit(first);
  clock.commit();
  assert.equal(schedule.displayTick, 16);
  assert.equal(schedule.fountainSeq, 4);

  assert.equal(clock.sample(REFRESH_60_MS).due, false);
  assert.equal(clock.sample(2 * REFRESH_60_MS).due, true);
  // No queued image: neither commit method is called.
  assert.equal(clock.sample(3 * REFRESH_60_MS).due, true);
  assert.equal(schedule.displayTick, 16);
  assert.equal(schedule.fountainSeq, 4);

  const second = schedule.prepare((seq) => seq);
  assert.equal(second.tick.kind, "data");
  assert.deepEqual(second.tick.items.map(({ seq }) => seq), [4, 5, 6, 7]);
  schedule.commit(second);
  clock.commit();
  assert.equal(schedule.displayTick, 17);
  assert.equal(schedule.fountainSeq, 8);
});

test("lookahead preparation cannot advance or puncture committed sequence state", () => {
  const schedule = new CommittedRasterSchedule(getRasterTransportConfig(60, 500)!);
  const prepared = Array.from({ length: 33 }, () => schedule.prepare((seq) => seq));
  assert.equal(schedule.displayTick, 0);
  assert.equal(schedule.fountainSeq, 0);

  for (const item of prepared) schedule.commit(item);
  assert.equal(schedule.displayTick, 33);
  assert.equal(schedule.fountainSeq, 12);

  const firstData = prepared.find(({ tick }) => tick.kind === "data")!.tick;
  assert.equal(firstData.kind, "data");
  assert.deepEqual(firstData.items.map(({ seq }) => seq), [0, 1, 2, 3]);
});

test("50 Hz uses deterministic absolute-time fallback for a 20 FPS target", () => {
  const clock = new RasterVsyncClock(20);
  let decision;
  for (let refresh = 0; refresh <= 8; refresh++) {
    decision = clock.sample(refresh * 20);
  }
  assert.equal(decision!.refreshHz, 50);
  assert.equal(decision!.stable, true);
  assert.equal(decision!.mode, "timed");
  assert.equal(decision!.due, true);
  clock.commit();

  assert.equal(clock.sample(180).due, false);
  assert.equal(clock.sample(200).due, false);
  assert.equal(clock.sample(220).due, true);
  clock.commit();
  assert.equal(clock.sample(240).due, false);
  assert.equal(clock.sample(260).due, true);
});
