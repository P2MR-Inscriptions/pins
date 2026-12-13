// SPDX-License-Identifier: Apache-2.0

// The signing pool: a real signature through the shared-buffer key path, and recovery from a worker that crashes,
// errors or hangs : the job is rejected, the worker replaced, and the pool keeps signing.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { BroadcastChannel } from "node:worker_threads";
import { init, keygen, verify } from "@qbit-oss/pqc";
import { calibrateSigningRate, signerPool } from "./pool.ts";

const FAKE = `
const { parentPort, workerData } = require("node:worker_threads");
const shared = new Uint8Array(workerData.key);
const first = shared[0];
shared.fill(0);
parentPort.on("message", ({ id, message }) => {
  const m = Uint8Array.from(message);
  if (m[0] === 0xee) process.exit(3);
  if (m[0] === 0xdd) throw new Error("boom");
  if (m[0] === 0xcc) return;
  parentPort.postMessage({ id, signature: Uint8Array.of(first, ...m) });
});
parentPort.postMessage({ ready: true });
`;

test("a real signature verifies under K_hot; the key reaches the worker through a buffer it zeroes", async () => {
  await init();
  const { secretKey, publicKey } = keygen(new Uint8Array(128).fill(9));
  const pool = await signerPool(secretKey, 1);
  const message = new Uint8Array(32).fill(5);
  const [signature] = await pool.sign([message]);
  assert.ok(verify(publicKey, message, signature));
  await pool.close();
  await assert.rejects(pool.sign([message]), /closed/);
});

/** "pending", "resolved" or "rejected", after the event loop has run a few turns. */
async function state(promise: Promise<unknown>): Promise<string> {
  let seen = "pending";
  promise.then(() => { seen = "resolved"; }, () => { seen = "rejected"; });
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
  return seen;
}

test("a worker that exits, throws or hangs fails its job, is replaced, and the pool signs again", async (t) => {
  // The pool's timers run on a mocked clock: a job only times out when the test moves the clock, never because the
  // host is slow, and the hang is reported exactly at timeoutMs.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const key = new Uint8Array(64).fill(0x42);
  const pool = await signerPool(key, 1, { workerSource: FAKE, timeoutMs: 300 });
  // Closed whatever the outcome: a failed assertion must not leave a live worker thread that keeps the run open.
  try {
    key.fill(0);
    assert.deepEqual([...(await pool.sign([Uint8Array.of(1, 2)]))[0]], [0x42, 1, 2], "the pool keeps its own copy of the key");
    await assert.rejects(pool.sign([Uint8Array.of(0xee)]), /signing worker failed/);
    assert.deepEqual([...(await pool.sign([Uint8Array.of(7)]))[0]], [0x42, 7], "a new worker after an exit");
    await assert.rejects(pool.sign([Uint8Array.of(0xdd)]), /signing worker failed/);
    assert.deepEqual([...(await pool.sign([Uint8Array.of(8)]))[0]], [0x42, 8], "a new worker after an error");
    const hung = pool.sign([Uint8Array.of(0xcc)]);
    hung.catch(() => undefined);
    t.mock.timers.tick(299);
    assert.equal(await state(hung), "pending", "no timeout before timeoutMs");
    t.mock.timers.tick(1);
    assert.equal(await state(hung), "rejected", "the hang is reported at timeoutMs");
    await assert.rejects(hung, /no signature within 300 ms/);
    assert.deepEqual([...(await pool.sign([Uint8Array.of(9)]))[0]], [0x42, 9], "a new worker after a hang");
  } finally {
    await pool.close();
  }
});

/** A worker that announces each job on a broadcast channel and holds its answer until the test says "release". */
const latched = (name: string) => `
const { parentPort, BroadcastChannel, threadId } = require("node:worker_threads");
const channel = new BroadcastChannel(${JSON.stringify(name)});
let open = false;
const held = [];
channel.onmessage = ({ data }) => { if (data === "release") { open = true; for (const answer of held.splice(0)) answer(); } };
parentPort.on("message", ({ id, message }) => {
  channel.postMessage({ start: id, thread: threadId });
  const answer = () => { channel.postMessage({ done: id, thread: threadId }); parentPort.postMessage({ id, signature: Uint8Array.from(message) }); };
  if (open) answer(); else held.push(answer);
});
parentPort.postMessage({ ready: true });
`;

test("the pool runs as many jobs at once as it has workers, and never more", { timeout: 60_000 }, async (t) => {
  // No job can finish before the release, so three jobs seen in flight ran at once. The pool's own job timers run on
  // the mocked clock, so a pool that is closed with jobs in flight leaves no live timer behind. The guard below only
  // turns a pool that never reaches three jobs into a failure (the finally block then closes everything); it is a
  // hang guard, not a speed assertion.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const guard = AbortSignal.timeout(20_000);
  const gaveUp = new Promise<never>((_, reject) => {
    guard.addEventListener("abort", () => reject(new Error("the pool never had three jobs in flight")), { once: true });
  });
  gaveUp.catch(() => undefined);
  const name = `pool-latch-${randomUUID()}`;
  const channel = new BroadcastChannel(name);
  let inFlight = 0;
  let most = 0;
  let started = 0;
  let finishedJobs = 0;
  const threads = new Set<number>();
  const onThread = new Map<number, number>();
  let mostOnOneThread = 0;
  let full = (): void => undefined;
  let finished = (): void => undefined;
  const reached = new Promise<void>((resolve) => { full = resolve; });
  const answered = new Promise<void>((resolve) => { finished = resolve; });
  channel.onmessage = (event: unknown) => {
    const data = (event as { data: { start?: number; done?: number; thread: number } }).data;
    if (data.start !== undefined) {
      started += 1;
      inFlight += 1;
      threads.add(data.thread);
      onThread.set(data.thread, (onThread.get(data.thread) ?? 0) + 1);
      mostOnOneThread = Math.max(mostOnOneThread, onThread.get(data.thread) ?? 0);
      most = Math.max(most, inFlight);
      if (inFlight === 3) full();
    }
    if (data.done !== undefined) {
      inFlight -= 1;
      onThread.set(data.thread, (onThread.get(data.thread) ?? 1) - 1);
      finishedJobs += 1;
      if (finishedJobs === 5) finished();
    }
  };
  const pool = await signerPool(new Uint8Array(64).fill(1), 3, { workerSource: latched(name) });
  let all: Promise<Uint8Array[]> | undefined;
  try {
    all = pool.sign([1, 2, 3, 4, 5].map((n) => Uint8Array.of(n)));
    all.catch(() => undefined);
    await Promise.race([reached, gaveUp]);
    channel.postMessage("release");
    await Promise.race([answered, gaveUp]);
    assert.equal(started, 5);
    assert.equal(most, 3, "three jobs in flight at once, never more");
    assert.equal(threads.size, 3, "on three distinct workers");
    assert.equal(mostOnOneThread, 1, "one job at a time on each worker");
    const signatures = await Promise.race([all, gaveUp]);
    assert.deepEqual(signatures.map((s) => [...s]), [[1], [2], [3], [4], [5]]);
  } finally {
    channel.close();
    await pool.close();
  }
});

test("the starting signing rate is measured with a throwaway key and scales with the workers", () => {
  // A fake clock: each sample reads it twice and the second read is the planned duration later, so the durations are
  // exact and no wall time is read.
  const realNow = performance.now;
  let clock = 0;
  let steps: number[] = [];
  const plan = (durations: number[]) => { steps = durations.flatMap((d) => [0, d]); };
  let keys = 0;
  let signed = 0;
  const fake = {
    keygen: (entropy: Uint8Array) => {
      keys += 1;
      assert.equal(entropy.length, 128);
      return { secretKey: new Uint8Array(64).fill(1) };
    },
    sign: () => { signed += 1; return new Uint8Array(3680); },
  };
  performance.now = () => { clock += steps.shift() ?? 0; return clock; };
  try {
    plan([20, 20, 20]);
    const one = calibrateSigningRate(1, 3, fake);
    plan([20, 20, 20]);
    const four = calibrateSigningRate(4, 3, fake);
    assert.equal(keys, 2, "a fresh throwaway key each time");
    assert.equal(signed, 6);
    assert.equal(one, 50, "50 per second at 20 ms");
    assert.equal(four, 200, "four workers, four times");
    // The median of the samples, not their mean, the first, the last, the fastest or the slowest.
    plan([10, 60, 20]);
    assert.equal(calibrateSigningRate(1, 3, fake), 50, "median 20 ms");
    plan([20, 10, 60]);
    assert.equal(calibrateSigningRate(2, 3, fake), 100, "median 20 ms, two workers");
    // A sample that takes no measurable time counts as 1 ms.
    plan([0, 0, 0]);
    assert.equal(calibrateSigningRate(1, 3, fake), 1000);
  } finally {
    performance.now = realNow;
  }
});
