// SPDX-License-Identifier: Apache-2.0
// A signing thread that stops without answering must fail the run, not leave it waiting forever.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test, { after } from "node:test";
import type { Worker } from "node:worker_threads";
import { SignerPool } from "./plan-dir.ts";

/** Every scratch folder of this file, removed when its tests are done. */
const scratchDirs: string[] = [];
const scratch = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
};
after(() => {
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function workerScript(body: string): URL {
  const path = join(scratch("pins-signer-"), "worker.mjs");
  writeFileSync(path, `import { parentPort } from "node:worker_threads";\n${body}\n`);
  return pathToFileURL(path);
}

/** Settles with the outcome, or with "hang" when nothing happens within `ms`. */
function within<T>(promise: Promise<T>, ms: number): Promise<{ value?: T; error?: Error } | "hang"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise.then((value) => ({ value }), (error: Error) => ({ error })),
    new Promise<"hang">((done) => { timer = setTimeout(() => done("hang"), ms); }),
  ]).finally(() => clearTimeout(timer));
}

const DIGEST = new Uint8Array(32);

test("a signing thread that exits while it holds a digest fails the signature, and the ones still waiting", async () => {
  const pool = new SignerPool(new Uint8Array(32), 1, workerScript('parentPort.on("message", () => process.exit(3));'));
  try {
    const first = within(pool.sign(DIGEST), 5000);
    const second = within(pool.sign(DIGEST), 5000);
    for (const outcome of [await first, await second]) {
      assert.notEqual(outcome, "hang", "the pool waited forever");
      assert.match((outcome as { error: Error }).error.message, /a signing thread stopped \(exit code 3\) before it returned a signature/);
    }
    const later = await within(pool.sign(DIGEST), 5000);
    assert.notEqual(later, "hang");
    assert.match((later as { error: Error }).error.message, /a signing thread stopped/);
  } finally {
    await pool.close();
  }
});

test("a signing thread that exits before its first digest fails the signature instead of waiting", async () => {
  const pool = new SignerPool(new Uint8Array(32), 2, workerScript("process.exit(0);"));
  try {
    // Wait until both threads have stopped (the pool's own exit handler runs first), not for a fixed time.
    await Promise.all((pool as unknown as { workers: Worker[] }).workers.map((worker) => once(worker, "exit")));
    const outcome = await within(pool.sign(DIGEST), 5000);
    assert.notEqual(outcome, "hang", "the pool waited forever");
    assert.match((outcome as { error: Error }).error.message, /a signing thread stopped \(exit code 0\)/);
  } finally {
    await pool.close();
  }
});

test("a signing thread that throws fails the signature with that error", async () => {
  const pool = new SignerPool(new Uint8Array(32), 1, workerScript('parentPort.on("message", () => { throw new Error("boom in the thread"); });'));
  try {
    const outcome = await within(pool.sign(DIGEST), 5000);
    assert.notEqual(outcome, "hang");
    assert.match((outcome as { error: Error }).error.message, /boom in the thread/);
  } finally {
    await pool.close();
  }
});

test("a pool whose threads answer still signs", async () => {
  const pool = new SignerPool(new Uint8Array(32), 2, workerScript('parentPort.on("message", (m) => parentPort.postMessage({ signature: new Uint8Array([m.digest.length]) }));'));
  try {
    const signatures = await Promise.all([pool.sign(DIGEST), pool.sign(DIGEST), pool.sign(DIGEST)]);
    assert.deepEqual(signatures.map((s) => [...s]), [[32], [32], [32]]);
  } finally {
    await pool.close();
  }
});
