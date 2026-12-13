/**
 * A CPFP spends the change of a send that is still in the mempool. No indexer has seen that output yet, so P14 and
 * P18 have no index data for it. This module decides, from the ledger and the node only, whether that one output may
 * be treated as holding no P2MR Inscription. Every condition must hold; anything else leaves the output unknown, and
 * P14 and P18 refuse it.
 *
 * - The ledger recorded the parent: it is `broadcast` or `seen`, its change is this outpoint, its raw transaction and
 *   its sha256 are recorded and agree, and a send with items has its holder pass recorded.
 * - The node has the parent in its mempool, and serves exactly the recorded raw transaction under the same txid.
 * - The outpoint is the parent's last output, after one output per item, and pays the funding script.
 *
 * Why that is enough: the parent's own plan and broadcast passed P14 and P18 on indexed data, so its funding input
 * held no P2MR Inscription and every item bit landed at offset 0 of its own item output. The change output is built
 * from the funding input alone, and the bytes in the mempool are the bytes this ledger verified.
 */
import { bytesToHex } from "@qbit-oss/protocol";
import type { Send } from "./ledger.ts";
import { rawTxFor } from "./rawtx.ts";
import { parseOutpoint, sha256Hex } from "./tx.ts";
import type { IndexedOutput, TransferRequest } from "./types.ts";

export type PendingChange = { indexed: IndexedOutput; parent: string } | { refused: string };

/** The node reads this needs. Both reads are plain mempool reads; no `-txindex` is needed. */
export type MempoolReads = {
  /** True when the transaction is in the node's mempool (not in a block). */
  inMempool: (txid: string) => Promise<boolean>;
  /** The raw hex the node serves for a transaction in its mempool, or null. */
  rawHex: (txid: string) => Promise<string | null>;
};

const hexBytes = (hex: string) => Uint8Array.from((hex.match(/../g) ?? []).map((x) => parseInt(x, 16)));

export function pendingParent(sends: Send[], outpoint: string): Send | null {
  const found = sends.filter((s) => (s.state === "broadcast" || s.state === "seen") && s.change === outpoint);
  return found.length === 1 ? found[0] : null;
}

/** Checks the ledger record and the node's mempool copy of the parent. Pure apart from the two reads. */
export async function checkPendingChange(request: TransferRequest, parent: Send | null, fundingScriptHex: string, node: MempoolReads): Promise<PendingChange> {
  if (request.kind !== "cpfp") return { refused: "only a cpfp may spend a pending change" };
  if (!parent) return { refused: `no send in this ledger waits in the mempool with change ${request.funding}` };
  if (parent.change !== request.funding) return { refused: `send ${parent.sendId} has change ${parent.change}, not ${request.funding}` };
  const { txid, vout } = parseOutpoint(request.funding);
  if (!parent.txid || parent.txid !== txid) return { refused: `send ${parent.sendId} has no recorded txid ${txid}` };
  if (!parent.rawtx || !parent.rawtxSha256 || sha256Hex(hexBytes(parent.rawtx)) !== parent.rawtxSha256) return { refused: `send ${parent.sendId} has no verified raw transaction in the ledger` };
  const self = parent.sendKind === "release" || parent.sendKind === "cpfp";
  if (!self && !parent.holderPsbtSha256) return { refused: `send ${parent.sendId} has no recorded holder pass` };
  let tx;
  try {
    tx = rawTxFor(txid, parent.rawtx);
  } catch (error) {
    return { refused: `the recorded raw transaction of send ${parent.sendId} does not parse: ${(error as Error).message}` };
  }
  const changeIndex = self ? 0 : parent.items.length;
  if (vout !== changeIndex || tx.outputs.length !== changeIndex + 1) return { refused: `${request.funding} is not the change output of send ${parent.sendId}` };
  if (bytesToHex(tx.outputs[vout].script) !== fundingScriptHex) return { refused: `${request.funding} does not pay the funding address` };
  if (!(await node.inMempool(txid))) return { refused: `send ${parent.sendId} (${txid}) is not in the node's mempool` };
  const served = await node.rawHex(txid);
  if (served === null || served.toLowerCase() !== parent.rawtx.toLowerCase()) return { refused: `the node's copy of ${txid} differs from the transaction this ledger verified` };
  return { indexed: { outpoint: request.funding, known: true, rows: [] }, parent: parent.sendId };
}
