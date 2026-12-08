// SPDX-License-Identifier: Apache-2.0

// The signing pool: a real signature through the shared-buffer key path, and recovery from a worker that crashes,
// errors or hangs : the job is rejected, the worker replaced, and the pool keeps signing.
import assert from "node:assert/strict";
import test from "node:test";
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

test("a worker that exits, throws or hangs fails its job, is replaced, and the pool signs again", async () => {
  const key = new Uint8Array(64).fill(0x42);
  const pool = await signerPool(key, 1, { workerSource: FAKE, timeoutMs: 300 });
  key.fill(0);
  assert.deepEqual([...(await pool.sign([Uint8Array.of(1, 2)]))[0]], [0x42, 1, 2], "the pool keeps its own copy of the key");
  await assert.rejects(pool.sign([Uint8Array.of(0xee)]), /signing worker failed/);
  assert.deepEqual([...(await pool.sign([Uint8Array.of(7)]))[0]], [0x42, 7], "a new worker after an exit");
  await assert.rejects(pool.sign([Uint8Array.of(0xdd)]), /signing worker failed/);
  assert.deepEqual([...(await pool.sign([Uint8Array.of(8)]))[0]], [0x42, 8], "a new worker after an error");
  await assert.rejects(pool.sign([Uint8Array.of(0xcc)]), /no signature within 300 ms/);
  assert.deepEqual([...(await pool.sign([Uint8Array.of(9)]))[0]], [0x42, 9], "a new worker after a hang");
  await pool.close();
});

test("the starting signing rate is measured with a throwaway key and scales with the workers", () => {
  let signed = 0;
  let keys = 0;
  const fake = {
    keygen: (entropy: Uint8Array) => {
      keys += 1;
      assert.equal(entropy.length, 128);
      return { secretKey: new Uint8Array(64).fill(1) };
    },
    sign: () => {
      signed += 1;
      const until = performance.now() + 20;
      while (performance.now() < until);
      return new Uint8Array(3680);
    },
  };
  const one = calibrateSigningRate(1, 3, fake);
  const four = calibrateSigningRate(4, 3, fake);
  assert.equal(keys, 2, "a fresh throwaway key each time");
  assert.equal(signed, 6);
  assert.ok(one > 20 && one <= 50, `about 50 per second at 20 ms: ${one}`);
  assert.ok(Math.abs(four / one - 4) < 1.5, `four workers about four times: ${four / one}`);
});
