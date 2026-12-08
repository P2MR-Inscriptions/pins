// SPDX-License-Identifier: Apache-2.0

/**
 * The signer's configuration, from its environment and its systemd credentials. Nothing secret is ever taken
 * from the environment or a command line: the hot key and the server secret are read from
 * `$CREDENTIALS_DIRECTORY` (systemd `LoadCredential=`), as hex.
 *
 *   PINS_SALE_NETWORK             regtest | testnet4 | mainnet (networkEnvName in env.ts)
 *   PINS_SALE_STORE               the signer's folder on the encrypted volume (feed, journal, items, cold signatures)
 *   PINS_SALE_SOCKET              the Unix socket the site connects to
 *   PINS_SALE_UNSOLD_ADDRESS      REQUIRED, no default: the cold-vault P2MR address of the unsold items
 *   PINS_SALE_SCAN_FROM           the height the sale opened; blocks before it are not read
 *   PINS_SALE_WORKERS             signing threads (default 3: a 4-core signer host keeps one core for the node and
 *                                     the site)
 *   PINS_SALE_PARALLEL            commitments signed at once across the pool (default: the worker count)
 *   PINS_SALE_ADMISSION_MARGIN    safety margin of admission control, at least 1 (default 2)
 *   PINS_SALE_STOPPED             "1" after the kill switch: K_hot is not loaded and nothing is signed; server_secret is
 *                                     still loaded, because refund now needs only s_r, and every open commitment is refunded
 *   PINS_SALE_ORDER_SHA256        REQUIRED: the digest of the item order that the offline order tool printed
 *   PINS_SALE_NODE_PORT, PINS_SALE_NODE_DATADIR   the signer's own node (node.ts); the site's PINS_RPC_*
 *                                     settings are refused
 *   PINS_SALE_NODE_COOKIE         optional, absolute: the node's rpccookiefile (deploy/qbit/sale-node.conf); the node's
 *                                     data directory is 0700, so the cookie lives in a setgid runtime directory instead
 * Credentials (LoadCredential=): sale-hot-key (64 bytes, hex; not read when stopped), sale-server-secret (32 bytes, hex).
 */
import { readFileSync } from "node:fs";
import { envName, networkEnvName } from "./env.ts";
import { join } from "node:path";
import { decodeP2mrAddress } from "@qbit-oss/protocol";
import type { Network } from "../../sale/feed.ts";

/** Signing threads by default: 3 fits a 4-core host with the node and the site beside it. */
export const DEFAULT_WORKERS = 3;

export type SignerConfig = {
  network: Network;
  store: string;
  socket: string;
  unsoldAddress: string;
  scanFrom: number;
  workers: number;
  parallel: number;
  admissionMargin: number;
  stopped: boolean;
  orderSha256: string;
};

/** Checks that `address` is a lowercase P2MR address of `network`. Returns a reason, or null. */
export function unsoldAddressProblem(address: string | undefined, network: Network): string | null {
  if (!address || !address.trim())
    return `${envName("SALE_UNSOLD_ADDRESS")} is required and has no default: set the cold-vault address of the unsold items`;
  const value = address.trim();
  if (value !== value.toLowerCase()) return "the unsold address must be lowercase";
  try {
    decodeP2mrAddress(value, network);
  } catch {
    return `the unsold address is not a ${network} P2MR address`;
  }
  return null;
}

export function signerConfig(env: Record<string, string | undefined>): SignerConfig {
  const network = env[networkEnvName()]?.trim() as Network;
  if (network !== "regtest" && network !== "testnet4" && network !== "mainnet")
    throw new Error(`${networkEnvName()} must be regtest, testnet4 or mainnet`);
  const store = env[envName("SALE_STORE")]?.trim();
  if (!store) throw new Error(`${envName("SALE_STORE")} is required`);
  const socket = env[envName("SALE_SOCKET")]?.trim();
  if (!socket) throw new Error(`${envName("SALE_SOCKET")} is required`);
  const problem = unsoldAddressProblem(env[envName("SALE_UNSOLD_ADDRESS")], network);
  if (problem) throw new Error(problem);
  const scanFrom = Number(env[envName("SALE_SCAN_FROM")]);
  if (!Number.isInteger(scanFrom) || scanFrom < 0)
    throw new Error(`${envName("SALE_SCAN_FROM")} must be the block height the sale opened`);
  const workers = env[envName("SALE_WORKERS")] ? Number(env[envName("SALE_WORKERS")]) : DEFAULT_WORKERS;
  if (!Number.isInteger(workers) || workers < 1 || workers > 16)
    throw new Error(`${envName("SALE_WORKERS")} must be 1 to 16`);
  const parallel = env[envName("SALE_PARALLEL")] ? Number(env[envName("SALE_PARALLEL")]) : workers;
  if (!Number.isInteger(parallel) || parallel < 1 || parallel > 64)
    throw new Error(`${envName("SALE_PARALLEL")} must be 1 to 64`);
  const admissionMargin = env[envName("SALE_ADMISSION_MARGIN")] ? Number(env[envName("SALE_ADMISSION_MARGIN")]) : 2;
  if (!Number.isFinite(admissionMargin) || admissionMargin < 1 || admissionMargin > 10)
    throw new Error(`${envName("SALE_ADMISSION_MARGIN")} must be 1 to 10 (it can only make admission stricter than measured)`);
  const orderSha256 = env[envName("SALE_ORDER_SHA256")]?.trim() ?? "";
  if (!/^[0-9a-f]{64}$/.test(orderSha256))
    throw new Error(
      `${envName("SALE_ORDER_SHA256")} is required: the order digest printed by the order tool (setup/order.ts)`,
    );
  return {
    network,
    store,
    socket,
    unsoldAddress: (env[envName("SALE_UNSOLD_ADDRESS")] as string).trim(),
    scanFrom,
    workers,
    parallel,
    admissionMargin,
    stopped: env[envName("SALE_STOPPED")] === "1",
    orderSha256,
  };
}

/**
 * A systemd credential as bytes. The name is fixed; the value is hex of the expected length, with an optional final
 * newline. Read as bytes and decoded by hand: no JavaScript string ever holds the key, and the
 * raw file buffer is zeroed before returning, so the only copy left is the returned array, which the caller zeroes.
 */
export function credential(
  env: Record<string, string | undefined>,
  name: "sale-hot-key" | "sale-server-secret",
  length: number,
): Uint8Array {
  const dir = env.CREDENTIALS_DIRECTORY;
  if (!dir) throw new Error("no CREDENTIALS_DIRECTORY: load the keys with systemd LoadCredential=");
  const raw = readFileSync(join(dir, name));
  const out = new Uint8Array(length);
  try {
    let end = raw.length;
    while (end > 0 && (raw[end - 1] === 0x0a || raw[end - 1] === 0x0d)) end -= 1;
    const nibble = (c: number): number => (c >= 0x30 && c <= 0x39 ? c - 0x30 : c >= 0x61 && c <= 0x66 ? c - 0x57 : -1);
    let ok = end === length * 2;
    for (let i = 0; ok && i < length; i += 1) {
      const hi = nibble(raw[2 * i]);
      const lo = nibble(raw[2 * i + 1]);
      if (hi < 0 || lo < 0) ok = false;
      else out[i] = (hi << 4) | lo;
    }
    if (!ok) {
      out.fill(0);
      throw new Error(`credential ${name} is not ${length} bytes of lowercase hex`);
    }
    return out;
  } finally {
    raw.fill(0);
  }
}
