// SPDX-License-Identifier: Apache-2.0

/**
 * The indexer process: three threads on one SQLite file.
 *
 * - The sync thread (`sync-worker.ts`) is the only writer. It follows the node and commits blocks.
 * - The collection thread (`collection-worker.ts`) answers the routes that need the collection view.
 * - This thread owns the HTTP listener and answers every other route from its own read-only connection.
 *
 * So neither a block nor the collection view, however long it takes, holds up another read. No thread tells another
 * what the tip is. Each answer is made in one read transaction and takes its tip from the rows of that transaction, so
 * it can only be of a committed tip, and of one tip.
 *
 * The threads live and die together. When one of them stops without having been asked to, the listener is closed and
 * every connection is dropped at once, and `failed` tells the caller, which ends the process. An index that is no longer
 * followed is never served as if it were current.
 */
import { Worker } from "node:worker_threads";
import { jsonAnswer, startApi, type Api, type ApiAnswer, type ApiRequest } from "./api.ts";
import type { CollectionCommand, CollectionConfig, CollectionMessage } from "./collection-worker.ts";
import { Store } from "./store.ts";
import type { SyncCommand, SyncConfig, SyncMessage } from "./sync-worker.ts";

const SYNC_WORKER = new URL("./sync-worker.ts", import.meta.url);
const COLLECTION_WORKER = new URL("./collection-worker.ts", import.meta.url);
/** Requests that may wait for the collection thread by default. One more is answered with a 503. */
const MAX_COLLECTION_REQUESTS = 1_000;
/**
 * How long `stop` waits by default for requests and for the open batch before it ends the threads. Ending the sync thread in the
 * middle of a batch loses only that batch, as a killed process would: the next start goes on from the last commit.
 */
const STOP_TIMEOUT_MS = 10_000;

export type IndexerServiceOptions = SyncConfig & {
  /** Port of the API on 127.0.0.1. 0 takes a free one. */
  port: number;
  allowedHosts?: readonly string[];
  /** Requests that may wait for the collection thread. Default 1,000. */
  maxCollectionRequests?: number;
  /** How long `stop` waits before it ends the threads, in milliseconds. Default 10,000. */
  stopTimeoutMs?: number;
  /** Lines for the operator. Default: the output streams of the process. */
  log?: (to: "stdout" | "stderr", line: string) => void;
  /** The files the two threads run. Only tests replace them. */
  workers?: { sync?: URL; collection?: URL };
};

type Pending = { resolve: (answer: ApiAnswer) => void; reject: (error: Error) => void };

export class IndexerService {
  /** Resolves with the reason when the service has stopped by itself. It never rejects. */
  readonly failed: Promise<Error>;
  private readonly options: IndexerServiceOptions;
  private readonly pending = new Map<number, Pending>();
  private nextRequest = 0;
  private sync: Worker | null = null;
  private collection: Worker | null = null;
  private store: Store | null = null;
  private api: Api | null = null;
  private failure: Error | null = null;
  private starting: Promise<{ url: string; height: number } | null> | null = null;
  private stopped: Promise<void> | null = null;
  private reportFailure: (error: Error) => void = () => undefined;
  private requestStop: () => void = () => undefined;
  private readonly stopRequested: Promise<null>;

  constructor(options: IndexerServiceOptions) {
    this.options = options;
    this.failed = new Promise((resolve) => { this.reportFailure = resolve; });
    this.stopRequested = new Promise((resolve) => { this.requestStop = () => resolve(null); });
  }

  /**
   * Catch up with the node, then listen. The API does not listen before the first catch-up is done. Rejects when a
   * thread fails before that. Resolves with null when `stop` was called first.
   */
  start(): Promise<{ url: string; height: number } | null> {
    this.starting ??= this.startThreads();
    return this.starting;
  }

  /** Keep following the node after the catch-up. */
  follow(): void {
    this.tellSync("follow");
  }

  private async startThreads(): Promise<{ url: string; height: number } | null> {
    const { database, port, allowedHosts } = this.options;
    try {
      const height = await this.startSync();
      if (height === null) return null;
      // The database now exists, with the schema and the options of this run, so it can be opened for reading.
      if (await this.startCollection() === null) return null;
      const { path, ...options } = database;
      this.store = new Store(path, { ...options, readOnly: true });
      const api = await startApi(this.store, port, database.network, { allowedHosts, collection: (request) => this.askCollection(request) });
      this.api = api;
      if (this.failure) {
        api.abort();
        throw this.failure;
      }
      return { url: api.url, height };
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error("the indexer could not start"));
      throw error;
    }
  }

  private startSync(): Promise<number | null> {
    const { database, rpcUrl, auth, activation, pollMs, prefetch } = this.options;
    const worker = this.spawn("sync", this.options.workers?.sync ?? SYNC_WORKER, { database, rpcUrl, auth, activation, pollMs, prefetch } satisfies SyncConfig);
    this.sync = worker;
    return this.untilStopped(new Promise<number>((resolve) => {
      worker.on("message", (message: SyncMessage) => {
        if (message.type === "log") this.log(message.to, message.line);
        else if (message.type === "ready") resolve(message.height);
        else this.fail(new Error(message.message));
      });
    }));
  }

  private startCollection(): Promise<true | null> {
    const worker = this.spawn("collection", this.options.workers?.collection ?? COLLECTION_WORKER, { database: this.options.database } satisfies CollectionConfig);
    this.collection = worker;
    return this.untilStopped(new Promise<true>((resolve) => {
      worker.on("message", (message: CollectionMessage) => {
        if (message.type === "ready") return resolve(true);
        const asked = this.pending.get(message.id);
        this.pending.delete(message.id);
        // The collection thread answers only JSON routes (/collection, /pieces and /pieces/{n}).
        asked?.resolve({ kind: "json", status: message.status, headers: message.headers, body: message.body });
      });
    }));
  }

  /** What `step` gives, or null when `stop` comes first. Rejects when a thread fails first. */
  private untilStopped<T>(step: Promise<T>): Promise<T | null> {
    return Promise.race([step, this.stopRequested, this.failed.then((error) => { throw error; })]);
  }

  /** Start a thread whose end, for whatever reason, is a failure unless `stop` was called. */
  private spawn(name: string, file: URL, data: SyncConfig | CollectionConfig): Worker {
    const worker = new Worker(file, { name: `pins-${name}`, workerData: data });
    worker.on("error", (error) => this.fail(new Error(`the ${name} thread failed: ${error instanceof Error ? error.message : String(error)}`)));
    worker.on("messageerror", (error) => this.fail(error));
    worker.on("exit", (code) => {
      if (!this.stopped) this.fail(new Error(`the ${name} thread stopped by itself (exit ${code})`));
    });
    return worker;
  }

  private askCollection(request: ApiRequest): Promise<ApiAnswer> {
    const worker = this.collection;
    if (!worker || this.failure) return Promise.reject(new Error("the collection view is not available"));
    if (this.pending.size >= (this.options.maxCollectionRequests ?? MAX_COLLECTION_REQUESTS)) {
      return Promise.resolve(jsonAnswer(503, { error: "too many requests are waiting for the collection view" }));
    }
    const id = this.nextRequest;
    this.nextRequest += 1;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      worker.postMessage({ type: "ask", id, request } satisfies CollectionCommand);
    });
  }

  private log(to: "stdout" | "stderr", line: string): void {
    if (this.options.log) this.options.log(to, line);
    else process[to].write(`${line}\n`);
  }

  private tellSync(command: SyncCommand): void {
    this.sync?.postMessage(command);
  }

  /** Stop at once: no answer leaves after this. The first reason is the one that is reported. */
  private fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    this.api?.abort();
    for (const asked of this.pending.values()) asked.reject(error);
    this.pending.clear();
    void this.sync?.terminate();
    void this.collection?.terminate();
    this.reportFailure(error);
  }

  /**
   * Stop in order: the listener once its requests are answered, the two readers, and last the writer, which commits what
   * it has applied and folds the log into the database file. Rejects when a thread failed, before or during the stop.
   */
  stop(): Promise<void> {
    this.stopped ??= this.stopThreads();
    return this.stopped;
  }

  private async stopThreads(): Promise<void> {
    this.requestStop();
    const limit = this.options.stopTimeoutMs ?? STOP_TIMEOUT_MS;
    const late = setTimeout(() => {
      this.log("stderr", `the indexer did not stop within ${limit / 1000}s; ending it. The next start goes on from the last committed block.`);
      this.api?.abort();
      void this.collection?.terminate();
      void this.sync?.terminate();
    }, limit);
    try {
      await this.starting?.catch(() => undefined);
      await this.api?.close().catch(() => undefined);
      await this.end(this.collection, { type: "stop" } satisfies CollectionCommand);
      this.store?.close();
      await this.end(this.sync, "stop" satisfies SyncCommand);
    } finally {
      clearTimeout(late);
    }
    if (this.failure) throw this.failure;
  }

  private async end(worker: Worker | null, command: CollectionCommand | SyncCommand): Promise<void> {
    if (!worker || worker.threadId === -1) return;
    const ended = new Promise<void>((resolve) => { worker.once("exit", () => resolve()); });
    worker.postMessage(command);
    await ended;
  }
}
