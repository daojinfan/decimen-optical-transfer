import assert from "node:assert/strict";
import test from "node:test";
import { ScanModeController, type ScanRequest } from "../shared/scan-mode.ts";

function submit(controller: ScanModeController, now = 0): ScanRequest {
  const request = controller.request(now);
  controller.recordSubmission(request);
  return request;
}

test("normal scanning probes for four symbols on every eighth submitted frame", () => {
  const controller = new ScanModeController();
  const requests = Array.from({ length: 17 }, (_, index) => submit(controller, index));

  assert.deepEqual(
    requests.map(({ maxSymbols }) => maxSymbols),
    [1, 1, 1, 1, 1, 1, 1, 4, 1, 1, 1, 1, 1, 1, 1, 4, 1],
  );
  assert.equal(requests[7]!.mode, "probe");
  assert.equal(requests[15]!.mode, "probe");
});

test("asking for work without a successful submission does not advance probe cadence", () => {
  const controller = new ScanModeController();
  for (let i = 0; i < 7; i++) submit(controller);

  assert.equal(controller.request(0).mode, "probe");
  assert.equal(controller.request(1).mode, "probe");
  controller.recordSubmission(controller.request(2));
  assert.equal(controller.request(3).mode, "single");
});

test("two consecutive probes with multiple frames from one stream lock multi mode", () => {
  const controller = new ScanModeController();
  controller.observe("probe", ["stream-a", "stream-a"], 100);
  assert.equal(controller.request(100).mode, "single");

  controller.observe("probe", ["stream-a", "stream-a", "other"], 200);
  assert.deepEqual(controller.request(200), { mode: "multi", maxSymbols: 4 });
});

test("failed, mixed, or different-stream probes break the lock streak", () => {
  const controller = new ScanModeController();
  controller.observe("probe", ["stream-a", "stream-a"], 0);
  controller.observe("probe", ["stream-a", "stream-b"], 1);
  controller.observe("probe", ["stream-a", "stream-a"], 2);
  assert.notEqual(controller.request(2).mode, "multi");

  controller.observe("probe", ["stream-b", "stream-b"], 3);
  assert.notEqual(controller.request(3).mode, "multi");
  controller.observe("probe", ["stream-b", "stream-b"], 4);
  assert.equal(controller.request(4).mode, "multi");
});

test("ordinary single-symbol jobs cannot create a multi lock", () => {
  const controller = new ScanModeController();
  controller.observe("single", ["stream-a", "stream-a"], 0);
  controller.observe("single", ["stream-a", "stream-a"], 1);
  assert.notEqual(controller.request(1).mode, "multi");
});

test("multi mode falls back after three seconds without a multi-code result", () => {
  const controller = new ScanModeController();
  controller.observe("probe", ["stream-a", "stream-a"], 100);
  controller.observe("probe", ["stream-a", "stream-a"], 200);
  assert.equal(controller.request(3_199).mode, "multi");
  assert.equal(controller.request(3_200).mode, "single");

  for (let i = 0; i < 7; i++) submit(controller, 3_200 + i);
  assert.equal(controller.request(3_210).mode, "probe", "fallback restarts periodic probing");
});

test("a multi-code result extends the multi-mode timeout", () => {
  const controller = new ScanModeController();
  controller.observe("probe", ["stream-a", "stream-a"], 0);
  controller.observe("probe", ["stream-a", "stream-a"], 10);
  controller.observe("multi", ["stream-a", "stream-a"], 2_000);

  assert.equal(controller.request(4_999).mode, "multi");
  assert.equal(controller.request(5_000).mode, "single");
});

test("multi-code results from another stream do not extend the lock", () => {
  const controller = new ScanModeController();
  controller.observe("probe", ["stream-a", "stream-a"], 0);
  controller.observe("probe", ["stream-a", "stream-a"], 10);
  controller.observe("multi", ["stream-b", "stream-b"], 2_000);

  assert.equal(controller.request(3_009).mode, "multi");
  assert.equal(controller.request(3_010).mode, "single");
});

test("a multi result that completes after the timeout cannot revive multi mode", () => {
  const controller = new ScanModeController();
  controller.observe("probe", ["stream-a", "stream-a"], 0);
  controller.observe("probe", ["stream-a", "stream-a"], 10);
  controller.observe("multi", ["stream-a", "stream-a"], 3_010);

  assert.equal(controller.request(3_010).mode, "single");
});

test("calibration API always requests four symbols and exits cleanly", () => {
  const controller = new ScanModeController();
  controller.setCalibrationMode(true);
  assert.deepEqual(controller.request(999_999), { mode: "calibration", maxSymbols: 4 });
  controller.setCalibrationMode(false);
  assert.deepEqual(controller.request(1_000_000), { mode: "single", maxSymbols: 1 });
});
