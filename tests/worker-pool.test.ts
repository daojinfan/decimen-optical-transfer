import assert from "node:assert/strict";
import test from "node:test";
import {
  DecodeWorkerPool,
  type DecodeJob,
  type DecodeResult,
  type PoolWorker,
} from "../shared/worker-pool.ts";
import type { ScanMode } from "../shared/scan-mode.ts";

class FakeWorker implements PoolWorker {
  onmessage: ((event: MessageEvent) => void) | null = null;
  readonly sent: unknown[] = [];
  terminated = false;

  constructor(readonly id: number) {}

  postMessage(message: unknown): void {
    this.sent.push(message);
  }

  terminate(): void {
    this.terminated = true;
  }

  /** Pretend the WASM decoder came back with zero or more QR results. */
  reply(results: DecodeResult[], id = (this.sent.at(-1) as DecodeJob | undefined)?.id ?? 0): void {
    this.onmessage?.({ data: { id, results } } as MessageEvent);
  }
}

function harness() {
  const created: FakeWorker[] = [];
  const decoded: DecodeResult[][] = [];
  const completedJobs: DecodeJob[] = [];
  const pool = new DecodeWorkerPool(
    () => {
      const worker = new FakeWorker(created.length);
      created.push(worker);
      return worker;
    },
    (results, job) => {
      decoded.push(results);
      completedJobs.push(job);
    },
  );
  return { pool, created, decoded, completedJobs };
}

function result(byte: number): DecodeResult {
  return {
    bytes: new Uint8Array([byte]),
    position: {
      topLeft: { x: 0, y: 0 },
      topRight: { x: 1, y: 0 },
      bottomLeft: { x: 0, y: 1 },
      bottomRight: { x: 1, y: 1 },
    },
  };
}

function job(n: number, maxSymbols: 1 | 4 = 1, scanMode: ScanMode = "single"): DecodeJob {
  return {
    id: n,
    buf: new Uint8Array([n]).buffer,
    w: 1,
    h: 1,
    maxSymbols,
    scanMode,
  };
}

test("the pool grows and shrinks to the requested size", () => {
  const { pool, created } = harness();
  pool.resize(3);
  assert.equal(pool.size, 3);
  assert.equal(created.length, 3);

  pool.resize(1);
  assert.equal(pool.size, 1);
  assert.equal(created.length, 3, "shrinking must not spawn anything");
  assert.deepEqual(
    created.map((worker) => worker.terminated),
    [false, true, true],
    "shrinking terminates from the end, so surviving workers keep their slots",
  );

  pool.resize(0);
  assert.equal(pool.size, 0);
  assert.ok(created.every((worker) => worker.terminated));
});

test("resize is idempotent and ignores negative counts", () => {
  const { pool, created } = harness();
  pool.resize(2);
  pool.resize(2);
  assert.equal(created.length, 2);
  pool.resize(-5);
  assert.equal(pool.size, 0);
});

test("jobs go to free workers and preserve scan metadata on completion", () => {
  const { pool, created, decoded, completedJobs } = harness();
  pool.resize(2);
  const first = job(1);
  const probe = job(2, 4, "probe");

  assert.equal(pool.submit(first, []), true);
  assert.equal(pool.submit(probe, []), true);
  assert.equal(pool.busyCount, 2);
  assert.equal(pool.submit(job(3), []), false, "no free worker drops the frame");
  assert.deepEqual(created[0]!.sent, [first]);
  assert.deepEqual(created[1]!.sent, [probe]);

  const results = [result(0xaa), result(0xbb)];
  created[1]!.reply(results);
  assert.equal(pool.busyCount, 1);
  assert.deepEqual(decoded, [results]);
  assert.deepEqual(completedJobs, [probe]);
  assert.equal(pool.submit(job(4), []), true, "the freed worker takes the next frame");
});

test("a worker that found no code still frees its slot and reports the scan", () => {
  const { pool, created, decoded } = harness();
  pool.resize(1);
  pool.submit(job(1), []);
  created[0]!.reply([]);
  assert.equal(pool.busyCount, 0);
  assert.deepEqual(decoded, [[]]);
});

test("the warm-up ping is not mistaken for a finished frame", () => {
  const { pool, created, decoded } = harness();
  pool.resize(1);
  pool.submit(job(1), []);
  assert.equal(pool.busyCount, 1);

  created[0]!.reply([], -1);
  assert.equal(pool.busyCount, 1, "the in-flight frame is still in flight");
  assert.deepEqual(decoded, []);

  created[0]!.reply([result(1)]);
  assert.equal(pool.busyCount, 0);
});

test("a mismatched response cannot free another job's slot", () => {
  const { pool, created, decoded } = harness();
  pool.resize(1);
  pool.submit(job(7), []);
  created[0]!.reply([], 6);
  assert.equal(pool.busyCount, 1);
  assert.deepEqual(decoded, []);
  created[0]!.reply([]);
  assert.equal(pool.busyCount, 0);
});

test("slots stay bound to their own worker across a shrink and regrow", () => {
  const { pool, created } = harness();
  pool.resize(3);
  pool.submit(job(1), []);
  pool.resize(1);
  assert.equal(pool.busyCount, 1);

  pool.resize(3);
  assert.equal(created.length, 5);
  assert.equal(pool.submit(job(2), []), true);
  assert.equal(pool.submit(job(3), []), true);
  assert.equal(pool.submit(job(4), []), false, "all three are busy");

  created[0]!.reply([result(1)]);
  assert.equal(pool.busyCount, 2);
  created[3]!.reply([result(2)]);
  created[4]!.reply([result(3)]);
  assert.equal(pool.busyCount, 0);
});

test("an empty pool accepts nothing", () => {
  const { pool } = harness();
  assert.equal(pool.submit(job(1), []), false);
  assert.equal(pool.busyCount, 0);
});
