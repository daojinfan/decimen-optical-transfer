import assert from "node:assert/strict";
import test from "node:test";
import { FixedRoiController, type LocatedCode } from "../shared/fixed-roi.ts";
import type { DecodePosition } from "../shared/worker-pool.ts";

function position(x: number, y: number, size = 50): DecodePosition {
  return {
    topLeft: { x, y },
    topRight: { x: x + size, y },
    bottomLeft: { x, y: y + size },
    bottomRight: { x: x + size, y: y + size },
  };
}

function grid(identity = "stream-a", offsetX = 0, offsetY = 0): LocatedCode[] {
  return [
    { identity, position: position(250 + offsetX, 250 + offsetY) },
    { identity, position: position(50 + offsetX, 50 + offsetY) },
    { identity, position: position(250 + offsetX, 50 + offsetY) },
    { identity, position: position(50 + offsetX, 250 + offsetY) },
  ];
}

test("two matching full-frame observations lock four spatially ordered regions", () => {
  const controller = new FixedRoiController();
  assert.equal(controller.observeFull(grid(), 400, 400, 0), false);
  assert.equal(controller.active, false);
  assert.equal(controller.observeFull(grid("stream-a", 2, 1), 400, 400, 10), true);
  assert.equal(controller.active, true);
  assert.equal(controller.identity, "stream-a");

  const regions = controller.nextRegions(4, 400, 400);
  assert.deepEqual(regions.map(({ index }) => index), [0, 1, 2, 3]);
  assert.ok(regions[0]!.x < regions[1]!.x, "top row is ordered left to right");
  assert.ok(regions[0]!.y < regions[2]!.y, "top row precedes bottom row");
  assert.ok(regions.every(({ w, h }) => w === 62 && h === 62));
});

test("a missing, mixed, or jumping observation restarts confirmation", () => {
  const controller = new FixedRoiController();
  controller.observeFull(grid(), 400, 400, 0);
  assert.equal(controller.observeFull(grid("stream-b"), 400, 400, 1), false);
  assert.equal(controller.observeFull(grid("stream-a"), 400, 400, 2), false);
  assert.equal(controller.active, false);

  controller.observeFull(grid("stream-a", 150), 600, 400, 3);
  assert.equal(controller.active, false, "a large position jump cannot confirm the old layout");
});

test("duplicate detections cannot masquerade as four independent regions", () => {
  const controller = new FixedRoiController(1);
  const duplicate = grid();
  duplicate[3] = { identity: "stream-a", position: position(50, 50) };
  assert.equal(controller.observeFull(duplicate, 400, 400, 0), false);
  assert.equal(controller.active, false);
});

test("round-robin scheduling does not starve regions with a two-worker pool", () => {
  const controller = new FixedRoiController(1);
  controller.observeFull(grid(), 400, 400, 0);
  const first = controller.nextRegions(2, 400, 400);
  const second = controller.nextRegions(2, 400, 400);
  const third = controller.nextRegions(2, 400, 400);
  assert.deepEqual(first.map(({ index }) => index), [0, 1]);
  assert.deepEqual(second.map(({ index }) => index), [2, 3]);
  assert.deepEqual(third.map(({ index }) => index), [0, 1]);
});

test("successful regional decodes follow motion and every lane must remain alive", () => {
  const controller = new FixedRoiController(1, 3_000);
  controller.observeFull(grid(), 400, 400, 100);
  const original = controller.nextRegions(4, 400, 400)[0]!;
  const localMoved = position(16, 16); // global code moved from x=50 to x=60
  assert.equal(
    controller.observeRegion(
      {
        generation: original.generation,
        index: 0,
        originX: original.x,
        originY: original.y,
      },
      { identity: "stream-a", position: localMoved },
      1_000,
    ),
    true,
  );
  const updated = controller.nextRegions(4, 400, 400).find(({ index }) => index === 0)!;
  assert.ok(updated.x > original.x, "the crop follows the measured position");
  assert.equal(controller.expire(3_000), false);
  assert.equal(controller.expire(3_101), true, "another stale lane releases the whole lock");
  assert.equal(controller.active, false);
});

test("stale jobs and live camera resizes cannot mutate a lock", () => {
  const controller = new FixedRoiController(1);
  controller.observeFull(grid(), 400, 400, 0);
  const region = controller.nextRegions(1, 400, 400)[0]!;
  assert.equal(
    controller.observeRegion(
      {
        generation: region.generation + 1,
        index: region.index,
        originX: region.x,
        originY: region.y,
      },
      { identity: "stream-a", position: position(6, 6) },
      1,
    ),
    false,
  );
  assert.deepEqual(controller.nextRegions(1, 401, 400), []);
  assert.equal(controller.active, false);
});
