// SPDX-License-Identifier: Apache-2.0

/**
 * A signing thread of `sign` for a plan folder. It holds the issuer secret it was started with, signs each
 * 32-byte digest it is sent, and sends the signature back. It reads no file and writes none.
 */
import { parentPort, workerData } from "node:worker_threads";
import { init, sign } from "@qbit-oss/pqc";

await init();
const secret = new Uint8Array((workerData as { secret: Uint8Array }).secret);
process.on("exit", () => secret.fill(0));
parentPort?.on("message", (message: { digest: Uint8Array }) => {
  try {
    parentPort?.postMessage({ signature: sign(secret, new Uint8Array(message.digest)) });
  } catch (error) {
    parentPort?.postMessage({ error: error instanceof Error ? error.message : "signing failed" });
  }
});
