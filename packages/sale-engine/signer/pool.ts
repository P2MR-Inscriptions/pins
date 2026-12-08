// SPDX-License-Identifier: Apache-2.0

/**
 * Signing with the hot key, on a small pool of worker threads (SLH-DSA signatures take about a second each on a
 * server core and several on a low-power one). This is not a signing interface: the pool is private to the
 * engine, which hands it only the messages of the transactions it has built and checked itself. The key is read
 * from the systemd credential by the main process and handed to the pool, which keeps one copy to start workers.
 *
 * Key handling: each worker gets the key through a SharedArrayBuffer of its own, copies it,
 * and the pool zeroes that buffer once the worker says it is ready. `close` zeroes the pool's copy. The unit adds
 * LimitCORE=0 and MemorySwapMax=0, so no copy reaches a core file or swap.
 *
 * Key copies that remain, and why: the pool keeps one copy for its life so it can start a
 * replacement worker, and each worker keeps its own; the main process zeroes the credential it read (config.ts reads
 * it as bytes, never as a string) and the SharedArrayBuffer of each handoff. Loading the key in the workers only would
 * make the main process reopen the credential to respawn one; the unit's LimitCORE=0, MemorySwapMax=0,
 * NoNewPrivileges and ProtectSystem=strict keep these copies out of core files and swap.
 *
 * Failures : a worker that errors, exits or takes longer than `timeoutMs` on one message is terminated
 * and replaced; its job is rejected, so the engine's pass ends and the next one signs again. Nothing is journaled
 * as signed until every signature of a delivery is back.
 */
import { randomBytes } from "node:crypto";
import { Worker } from "node:worker_threads";
import { keygen, sign } from "@qbit-oss/pqc";

export type Signer = { sign(messages: Uint8Array[]): Promise<Uint8Array[]>; close(): Promise<void> };

const WORKER = `
const { parentPort, workerData } = require("node:worker_threads");
(async () => {
  const pqc = await import(workerData.pqc);
  await pqc.init();
  const shared = new Uint8Array(workerData.key);
  const key = Uint8Array.from(shared);
  shared.fill(0);
  parentPort.on("message", ({ id, message }) => {
    try {
      parentPort.postMessage({ id, signature: pqc.sign(key, Uint8Array.from(message)) });
    } catch (error) {
      parentPort.postMessage({ id, error: error && error.message ? error.message : "sign failed" });
    }
  });
  parentPort.postMessage({ ready: true });
})();
`;

type Job = { id: number; message: Uint8Array; resolve: (s: Uint8Array) => void; reject: (e: Error) => void };

/** A pool of `size` workers signing with `secretKey` (64 bytes). The caller may zero its own key afterwards. */
export async function signerPool(secretKey: Uint8Array, size: number, options: { timeoutMs?: number; workerSource?: string } = {}): Promise<Signer> {
  if (secretKey.length !== 64) throw new Error("the hot key is 64 bytes");
  const key = Uint8Array.from(secretKey);
  const timeoutMs = options.timeoutMs ?? 120_000;
  const source = options.workerSource ?? WORKER;
  const pqc = import.meta.resolve("@qbit-oss/pqc");
  const idle: Worker[] = [];
  const all = new Set<Worker>();
  const queue: Job[] = [];
  const busy = new Map<Worker, { job: Job; timer: NodeJS.Timeout }>();
  let next = 0;
  let closed = false;

  const start = async (): Promise<Worker> => {
    const shared = new SharedArrayBuffer(64);
    new Uint8Array(shared).set(key);
    const worker = new Worker(source, { eval: true, workerData: { pqc, key: shared } });
    let onReady = (): void => undefined;
    let onError = (_error: Error): void => undefined;
    let onExit = (_code: number): void => undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        onReady = () => resolve();
        onError = reject;
        onExit = (code) => reject(new Error(`signing worker exited (${code}) at start`));
        worker.once("message", onReady);
        worker.once("error", onError);
        worker.once("exit", onExit);
      });
    } catch (error) {
      void worker.terminate();
      throw error;
    } finally {
      new Uint8Array(shared).fill(0);
      // Only the start listeners: removeAllListeners would also drop the Worker's own message routing.
      worker.off("message", onReady);
      worker.off("error", onError);
      worker.off("exit", onExit);
    }
    worker.on("message", (reply: { id: number; signature?: Uint8Array; error?: string }) => {
      const running = busy.get(worker);
      if (!running || running.job.id !== reply.id) return;
      clearTimeout(running.timer);
      busy.delete(worker);
      idle.push(worker);
      if (reply.signature) running.job.resolve(Uint8Array.from(reply.signature));
      else running.job.reject(new Error(reply.error ?? "sign failed"));
      pump();
    });
    const lost = (reason: string): void => {
      if (!all.has(worker)) return;
      all.delete(worker);
      const index = idle.indexOf(worker);
      if (index >= 0) idle.splice(index, 1);
      const running = busy.get(worker);
      busy.delete(worker);
      if (running) {
        clearTimeout(running.timer);
        running.job.reject(new Error(`signing worker failed: ${reason}`));
      }
      void worker.terminate();
      if (!closed) replace();
    };
    worker.on("error", (error) => lost(error instanceof Error ? error.message : "error"));
    worker.on("exit", (code) => lost(`exit ${code}`));
    (worker as Worker & { lost?: (reason: string) => void }).lost = lost;
    all.add(worker);
    return worker;
  };

  const replace = (): void => {
    start().then(
      (worker) => {
        if (closed) {
          all.delete(worker);
          void worker.terminate();
          return;
        }
        idle.push(worker);
        pump();
      },
      () => {
        // A worker that cannot start fails every queued job; the next pass tries again.
        for (const job of queue.splice(0)) job.reject(new Error("no signing worker could start"));
        if (!closed) setTimeout(replace, 5_000).unref();
      },
    );
  };

  const pump = (): void => {
    while (idle.length > 0 && queue.length > 0) {
      const worker = idle.pop() as Worker;
      const job = queue.shift() as Job;
      const timer = setTimeout(() => (worker as Worker & { lost?: (reason: string) => void }).lost?.(`no signature within ${timeoutMs} ms`), timeoutMs);
      busy.set(worker, { job, timer });
      worker.postMessage({ id: job.id, message: job.message });
    }
  };

  for (let i = 0; i < Math.max(1, size); i += 1) idle.push(await start());

  const one = (message: Uint8Array): Promise<Uint8Array> =>
    new Promise((resolve, reject) => {
      if (closed) return reject(new Error("the signing pool is closed"));
      queue.push({ id: (next += 1), message, resolve, reject });
      pump();
    });

  return {
    sign: (messages) => Promise.all(messages.map(one)),
    async close() {
      closed = true;
      key.fill(0);
      for (const job of queue.splice(0)) job.reject(new Error("the signing pool is closed"));
      const workers = [...all];
      all.clear();
      await Promise.all(workers.map((worker) => worker.terminate()));
    },
  };
}

/**
 * Signatures per second this host can make with `workers` threads, measured with a throwaway key (never K_hot):
 * the median of `samples` single signatures on this thread, times the worker count. A starting estimate for
 * admission control; the engine measures the real rate once it signs. `pqcModule` is for tests.
 */
export function calibrateSigningRate(
  workers: number,
  samples = 3,
  pqcModule: { keygen: (entropy: Uint8Array) => { secretKey: Uint8Array }; sign: (key: Uint8Array, message: Uint8Array) => Uint8Array } = { keygen, sign },
): number {
  // pqc must be initialized (main.ts calls init() first).
  const entropy = new Uint8Array(randomBytes(128));
  const { secretKey } = pqcModule.keygen(entropy);
  entropy.fill(0);
  const message = new Uint8Array(32);
  const times: number[] = [];
  for (let i = 0; i < samples; i += 1) {
    message[0] = i;
    const start = performance.now();
    pqcModule.sign(secretKey, message);
    times.push(performance.now() - start);
  }
  secretKey.fill(0);
  times.sort((a, b) => a - b);
  const ms = Math.max(1, times[Math.floor(times.length / 2)]);
  return (workers * 1000) / ms;
}
