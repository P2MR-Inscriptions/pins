// SPDX-License-Identifier: Apache-2.0

/**
 * The thread that answers `/collection`, `/pieces` and `/pieces/{n}`. The collection view reads and checks every item of
 * the collection after a block that changed one, which takes over half a second for 10,000 of them. Here it holds up no
 * other request.
 * It has its own read-only connection and answers one request at a time, each in one snapshot.
 */
import { parentPort, workerData } from "node:worker_threads";
import { createAnswerer, type ApiRequest } from "./api.ts";
import { Store } from "./store.ts";
import type { DatabaseConfig } from "./sync-worker.ts";

export type CollectionConfig = { database: DatabaseConfig };
export type CollectionCommand = { type: "ask"; id: number; request: ApiRequest } | { type: "stop" };
export type CollectionMessage =
  | { type: "ready" }
  | { type: "answer"; id: number; status: number; headers: Record<string, string>; body: Uint8Array<ArrayBuffer> };

if (parentPort) {
  const port = parentPort;
  const { path, ...options } = (workerData as CollectionConfig).database;
  const store = new Store(path, { ...options, readOnly: true });
  const answerer = createAnswerer(store, options.network);
  let last: Promise<void> = Promise.resolve();
  port.on("message", (command: CollectionCommand) => {
    if (command.type === "stop") {
      void last.then(() => {
        store.close();
        port.close();
      });
      return;
    }
    last = answerer.answer(command.request).then(({ status, headers, body }) => {
      // A copy in a buffer of its own, which is then moved to the other thread and not copied again.
      const bytes = typeof body === "string" ? new TextEncoder().encode(body) : new Uint8Array(body);
      port.postMessage({ type: "answer", id: command.id, status, headers, body: bytes } satisfies CollectionMessage, [bytes.buffer]);
    });
  });
  port.postMessage({ type: "ready" } satisfies CollectionMessage);
}
