// SPDX-License-Identifier: Apache-2.0

/**
 * `broadcast` for a plan folder.
 */

import { parseTransaction } from "../indexer/chain.ts";
import type { Rpc } from "../indexer/follow.ts";
import { assertMarkerForNetwork } from "./marker.ts";
import { confirmationsOf, confirmPollMs, confirmTimeoutMs, GENESIS_DEPTH, lookup, REVEAL_PRIORITY_STEP } from "./broadcast.ts";
import { assertBroadcastNetwork, rpcChainName, type MintNetwork } from "./network.ts";
import { readPlanDir, readSigned } from "./plan-dir-files.ts";
import { FANOUT_WITNESS_BOUND, bytes, hex, txidOfRaw } from "./plan-dir-format.ts";

/**
 * How many bytes of this plan's reveals broadcast keeps in the mempool at once: 25 blocks of 2,000,000 bytes,
 * a sixth of the default 300 MB mempool. A reveal spends a confirmed output and has no unconfirmed ancestor,
 * so the ancestor and descendant limits of the node (25 transactions, 404 kB) do not bound this.
 */
export const BROADCAST_WINDOW_BYTES = 50_000_000;

export type BroadcastDirOptions = {
  network: MintNetwork;
  /** The network name the operator typed, for mainnet and testnet4. */
  typed?: string;
  mine?: boolean;
  /** Seconds without a new confirmation of this plan before broadcast stops. Same defaults as a plan file. */
  confirmTimeoutSeconds?: number;
  confirmPollMs?: number;
  windowBytes?: number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
};

/**
 * Submit a signed plan folder with as many transactions per block as the chain allows:
 *
 *   1. fan-out 0, confirmed;
 *   2. the genesis reveal, confirmed, since every item must come after the genesis in chain order (PINS-5 §4);
 *   3. the item reveals, in increasing number order, as many at once as fit in BROADCAST_WINDOW_BYTES, each as
 *      soon as its fan-out is confirmed; a fan-out is sent as soon as the one before it is confirmed;
 *   4. it returns once every item has GENESIS_DEPTH confirmations, so a closing sent after it (PINS-5 §7) cannot
 *      be put before an item by a reorganization.
 *
 * A block holds at most 2,000,000 bytes, so it carries about five reveals of 390 kB. Items in one block are in
 * the order the miner puts them; PINS-5 §9 does not depend on it. With `mine` (regtest only) a block is mined
 * at each step, and the reveals are given decreasing priority so the blocks hold them in number order.
 *
 * It is safe to run again after it stopped: a transaction already confirmed is skipped, one in the mempool
 * is waited for, and nothing is sent twice. Before a transaction is sent its file must be the one the manifest
 * names, with the planned txid, the output it spends must be unspent, and the node must accept it under that
 * txid. If that output is spent and the transaction is not on the node, another transaction spent it: the run
 * stops there. Confirmations are read from the new blocks, not per transaction.
 */
export async function broadcastPlanDir(dir: string, rpc: Rpc, options: BroadcastDirOptions): Promise<{ fanouts: string[]; reveals: string[]; skipped: number; blocks: number }> {
  assertBroadcastNetwork(options.network, options.typed);
  const plan = readPlanDir(dir);
  if (plan.signed !== true) throw new Error(`${dir} is not a signed plan: sign it first`);
  if (plan.network !== options.network) throw new Error(`the plan is for ${plan.network}, not ${options.network}`);
  assertMarkerForNetwork(bytes(plan.marker), options.network);
  if (options.mine && options.network !== "regtest") throw new Error("mining from this tool is regtest only");
  const log = options.log ?? ((line: string) => process.stdout.write(`${line}\n`));
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const timeoutMs = confirmTimeoutMs(options.network, Boolean(options.mine), options.confirmTimeoutSeconds);
  const pollMs = options.confirmPollMs ?? confirmPollMs(options.network);
  const windowBytes = options.windowBytes ?? BROADCAST_WINDOW_BYTES;
  const info = await rpc.call<{ chain: string }>("getblockchaininfo");
  const expected = rpcChainName(options.network);
  if (info.chain !== expected) throw new Error(`node chain is ${info.chain}, not ${expected}`);

  const ours = new Map<string, { kind: "fanout" | "reveal"; index: number }>();
  plan.fanouts.forEach((fanout, index) => ours.set(fanout.txid, { kind: "fanout", index }));
  plan.reveals.forEach((reveal, index) => ours.set(reveal.txid, { kind: "reveal", index }));
  const confirmed = new Set<string>();
  /** In the mempool, sent by this run or found there: txid to size. */
  const pending = new Map<string, number>();
  let pendingBytes = 0;
  let skipped = 0;
  const nameOf = (kind: "fanout" | "reveal", index: number) => (kind === "fanout" ? `fan-out ${index}` : plan.reveals[index].name);

  /** Make sure one transaction is confirmed or in the mempool: find where it is, or send it. */
  const ensure = async (kind: "fanout" | "reveal", index: number): Promise<void> => {
    const entry = kind === "fanout" ? plan.fanouts[index] : plan.reveals[index];
    if (confirmed.has(entry.txid) || pending.has(entry.txid)) return;
    const name = nameOf(kind, index);
    const spent = kind === "fanout" ? { txid: plan.fanouts[index].spentTxid, vout: plan.fanouts[index].spentVout } : { txid: plan.fanouts[plan.reveals[index].fanout].txid, vout: plan.reveals[index].vout };
    const unspent = await rpc.call<unknown>("gettxout", [spent.txid, spent.vout, true]);
    if (unspent === null) {
      // The output is spent, in a block or in the mempool: by this transaction, or by another one.
      const state = await lookup(rpc, entry.txid);
      if (state === "confirmed") {
        confirmed.add(entry.txid);
        skipped += 1;
        return;
      }
      if (state === "mempool") {
        const size = kind === "fanout" ? entry.raw.length / 2 + FANOUT_WITNESS_BOUND : plan.reveals[index].weight;
        pending.set(entry.txid, size);
        pendingBytes += size;
        return;
      }
      throw new Error(`${name}: the output it spends, ${spent.txid}:${spent.vout}, is spent by another transaction or does not exist. Stopped; nothing else was sent`);
    }
    const raw = readSigned(dir, kind, index, entry.signedSha256);
    if (txidOfRaw(raw) !== entry.txid) throw new Error(`${name}: its file does not have the planned txid ${entry.txid}`);
    const input = parseTransaction(raw).inputs[0];
    if (input.prevTxid !== spent.txid || input.prevVout !== spent.vout) throw new Error(`${name}: its file does not spend ${spent.txid}:${spent.vout}`);
    const rawHex = hex(raw);
    const accepted = await rpc.call<{ allowed: boolean; "reject-reason"?: string }[]>("testmempoolaccept", [[rawHex]]);
    if (!accepted[0]?.allowed) throw new Error(`${name} ${entry.txid} rejected: ${accepted[0]?.["reject-reason"] ?? "unknown"}. Stopped; run broadcast again when the node accepts it`);
    const sent = await rpc.call<string>("sendrawtransaction", [rawHex]);
    if (sent !== entry.txid) throw new Error(`${name}: the node took it as ${sent}, not ${entry.txid}`);
    if (options.mine && kind === "reveal") await rpc.call("prioritisetransaction", [entry.txid, 0, (plan.reveals.length - index) * REVEAL_PRIORITY_STEP]);
    pending.set(entry.txid, raw.length);
    pendingBytes += raw.length;
    log(`sent ${name} ${entry.txid}`);
  };

  let height = await rpc.call<number>("getblockcount");
  let tipHash = await rpc.call<string>("getblockhash", [height]);
  const depth = GENESIS_DEPTH[options.network];
  let genesisDeep = false;
  /** The item with the fewest confirmations, found once everything is confirmed, and whether it lacks the depth. */
  let newestItem: string | undefined;
  let itemsDeepening = false;
  let blocks = 0;
  let nextItem = 1;
  let idle = 0;
  const genesis = plan.reveals[0].txid;
  for (;;) {
    // What can be sent now: each fan-out once the one before it is confirmed, the genesis once fan-out 0 is,
    // and the items in order once the genesis and their own fan-out are, up to the window.
    for (let k = 0; k < plan.fanouts.length; k++) {
      if (k === 0 || confirmed.has(plan.fanouts[k - 1].txid)) await ensure("fanout", k);
    }
    if (confirmed.has(plan.fanouts[0].txid)) await ensure("reveal", 0);
    if (confirmed.has(genesis) && !genesisDeep) {
      const have = await confirmationsOf(rpc, genesis);
      genesisDeep = have >= depth;
      if (!genesisDeep) log(`waiting for ${depth} confirmations of the genesis reveal before the items (${have})`);
    }
    if (genesisDeep) {
      while (nextItem < plan.reveals.length && confirmed.has(plan.fanouts[plan.reveals[nextItem].fanout].txid)) {
        const reveal = plan.reveals[nextItem];
        if (pendingBytes > 0 && pendingBytes + reveal.weight > windowBytes && !confirmed.has(reveal.txid)) break;
        await ensure("reveal", nextItem);
        nextItem += 1;
      }
    }
    if (confirmed.size === ours.size) {
      // Every item must have the depth before the closing is sent (PINS-5 §7): wait on the newest one.
      if (plan.reveals.length < 2 || depth <= 1) break;
      if (newestItem === undefined) {
        let fewest = Number.POSITIVE_INFINITY;
        for (const reveal of plan.reveals.slice(1)) {
          const have = await confirmationsOf(rpc, reveal.txid);
          if (have < fewest) {
            fewest = have;
            newestItem = reveal.txid;
          }
        }
      }
      const have = await confirmationsOf(rpc, newestItem as string);
      if (have >= depth) {
        log(`every item has ${depth} confirmations: the closing can be sent`);
        break;
      }
      if (!itemsDeepening) log(`waiting for ${depth} confirmations of every item before the closing can be sent (${have})`);
      itemsDeepening = true;
    }
    const deepening = (confirmed.has(genesis) && !genesisDeep) || itemsDeepening;
    if (pending.size === 0 && !deepening) throw new Error("nothing of this plan is waiting in the mempool, but it is not all confirmed");
    // Wait for the next block: mine it on regtest with --mine, or poll the node.
    if (options.mine) {
      const address = String(await rpc.call("getnewaddress", ["inscribe"]));
      await rpc.call("generatetoaddress", [1, address]);
    } else {
      await sleep(pollMs);
    }
    const tip = await rpc.call<number>("getblockcount");
    // A block already read that is no longer on the active chain: what this run knows may be wrong. Stop; a new
    // run reads the chain afresh.
    if (tip < height || (await rpc.call<string>("getblockhash", [height])) !== tipHash) {
      throw new Error(`the chain reorganized: block ${height} is no longer ${tipHash}. Stopped; nothing more was sent. Run broadcast again once the node has settled: it reads what is confirmed afresh`);
    }
    let progress = false;
    for (let at = height + 1; at <= tip; at++) {
      const hash = await rpc.call<string>("getblockhash", [at]);
      tipHash = hash;
      const block = await rpc.call<{ tx: string[] }>("getblock", [hash, 1]);
      for (const txid of block.tx) {
        if (!ours.has(txid) || confirmed.has(txid)) continue;
        confirmed.add(txid);
        pendingBytes -= pending.get(txid) ?? 0;
        pending.delete(txid);
        progress = true;
      }
      blocks += 1;
    }
    const advanced = tip > height;
    height = tip;
    if (progress || (deepening && advanced)) {
      idle = 0;
      log(`block ${tip}: ${confirmed.size} of ${ours.size} confirmed, ${pending.size} in the mempool`);
    } else {
      idle += options.mine ? Math.max(pollMs, 1_000) : pollMs;
      if (idle >= timeoutMs) throw new Error(`no transaction of this plan was confirmed for ${Math.round(timeoutMs / 1000)}s; ${pending.size} are in the mempool. Run broadcast again to resume`);
    }
  }
  return { fanouts: plan.fanouts.map((fanout) => fanout.txid), reveals: plan.reveals.map((reveal) => reveal.txid), skipped, blocks };
}
