// SPDX-License-Identifier: Apache-2.0

/**
 * The thread that writes the index. It holds the only read-write connection to the database, follows the node, and
 * applies and commits the blocks. It does one catch-up, says `ready`, and keeps polling the node once it is told to
 * `follow`. No tip is sent to the other threads: they read it from the database, where only a committed one can be.
 *
 * Any error ends it with `failed`, and the service then stops as a whole. A `stop` is obeyed at the next node call: the
 * blocks already applied are committed and the database is closed.
 */
import { parentPort, workerData, type MessagePort } from "node:worker_threads";
import type { CollectionProfile } from "./collection.ts";
import type { FollowNetwork } from "./chains.ts";
import { follow, pollChain } from "./follow.ts";
import { httpRpc, type Rpc, type RpcAuth } from "./rpc.ts";
import { Store } from "./store.ts";

/** What every thread needs to open the same database under the same rules. */
export type DatabaseConfig = {
  path: string;
  network: FollowNetwork;
  marker?: Uint8Array;
  schema?: string;
  profile?: CollectionProfile | null;
  genesisId?: string | null;
};
export type SyncConfig = {
  database: DatabaseConfig;
  rpcUrl: string;
  auth: RpcAuth;
  activation: number;
  pollMs: number;
  prefetch?: number;
};
export type SyncCommand = "follow" | "stop";
export type SyncMessage =
  | { type: "log"; to: "stdout" | "stderr"; line: string }
  | { type: "ready"; height: number }
  | { type: "failed"; message: string };

class Stopped extends Error {}

/** `rpc`, except that a call fails with `Stopped` as soon as `signal` is aborted. */
function stoppable(rpc: Rpc, signal: AbortSignal): Rpc {
  return {
    call: <T>(method: string, params?: unknown[]) => new Promise<T>((resolve, reject) => {
      const stop = () => reject(new Stopped());
      if (signal.aborted) return stop();
      signal.addEventListener("abort", stop, { once: true });
      rpc.call<T>(method, params).then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
    }),
  };
}

/** Wait `ms`, or until `signal` is aborted. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const end = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", end);
      resolve();
    };
    const timer = setTimeout(end, ms);
    signal.addEventListener("abort", end, { once: true });
    if (signal.aborted) end();
  });
}

async function run(port: MessagePort, config: SyncConfig): Promise<void> {
  const send = (message: SyncMessage) => port.postMessage(message);
  const log = (to: "stdout" | "stderr") => (line: string) => send({ type: "log", to, line });
  const stopping = new AbortController();
  const signal = stopping.signal;
  const told = new Promise<void>((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
    port.on("message", (command: SyncCommand) => {
      if (command === "stop") stopping.abort();
      else resolve();
    });
  });
  const { path, ...options } = config.database;
  const store = new Store(path, options);
  const rpc = stoppable(httpRpc(config.rpcUrl, config.auth), signal);
  try {
    const synced = await follow(store, rpc, config.activation, options.network, { prefetch: config.prefetch, log: log("stderr") });
    send({ type: "ready", height: synced.height });
    await told;
    await pollChain(store, rpc, config.activation, options.network, {
      intervalMs: config.pollMs,
      prefetch: config.prefetch,
      signal,
      sleep: (ms) => pause(ms, signal),
      log: log("stdout"),
    });
  } catch (error) {
    if (!(error instanceof Stopped)) throw error;
  }
  store.close();
}

if (parentPort) {
  const port = parentPort;
  await run(port, workerData as SyncConfig).catch((error: unknown) => {
    port.postMessage({ type: "failed", message: error instanceof Error ? error.message : "indexer follow failed" } satisfies SyncMessage);
  });
  // Ends this thread only. A node call that was dropped by a stop would keep it alive until its own time limit.
  process.exit(0);
}
