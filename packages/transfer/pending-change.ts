/**
 * A CPFP spends the change of a send that is still in the mempool. No indexer has seen that output yet, so P14 and
 * P18 have no index data for it. This module decides, from the ledger and the node only, whether that one output may
 * be treated as holding no P2MR Inscription. Every condition must hold; anything else leaves the output unknown, and
 * P14 and P18 refuse it with the reason.
 *
 * - The ledger recorded the parent: it is `broadcast` or `seen` and the only such send with this change, its raw
 *   transaction and its sha256 are recorded and agree, a send with items has its holder pass recorded, and on mainnet
 *   the operator's verified-b verdict names this raw transaction (as `broadcast` already requires).
 * - The recorded raw transaction is the planned one: its inputs are the recorded item outpoints in order and then the
 *   recorded funding coin, output `i` pays the recipient of item `i`, and the outpoint is the last output, right after
 *   one output per item, paying the funding script. The coin's value is read from these bytes.
 * - The node has the parent in its mempool (not in a block) and serves a transaction with the same txid. The txid
 *   commits to every input and output, so the outputs are the recorded ones; only the witness may differ.
 *
 * Why that is enough, by induction on the chain of unconfirmed parents: a gift, move or release parent spent a
 * confirmed funding coin that P14 checked on indexed data, and a CPFP parent spent a pending change that passed this
 * same check. Either way its funding input held no P2MR Inscription, P18 put every item bit at offset 0 of its own
 * item output, and the change output is built from the funding input alone. A descendant cannot stay in the mempool
 * without its ancestors, so the chain is checked again at every plan and every broadcast.
 */
import { addressToScriptPubKey, bytesToHex, hexToBytes } from "@qbit-oss/protocol";
import type { Send } from "./ledger.ts";
import { rawTxFor } from "./rawtx.ts";
import { parseOutpoint, sha256Hex } from "./tx.ts";
import type { IndexedOutput, TransferRequest } from "./types.ts";

export type PendingChange = { indexed: IndexedOutput; parent: string; value: bigint } | { refused: string };

/** What the node says about a txid. `error` is a transport or login failure, kept apart from an answer that it is not in the mempool. */
export type MempoolAnswer = { state: "mempool"; hex: string } | { state: "absent"; why: string } | { state: "error"; message: string };

/** The node read this needs: one call, so the answer cannot mix two moments. No `-txindex` is needed. */
export type MempoolReads = { mempoolTx: (txid: string) => Promise<MempoolAnswer> };

/** The one `broadcast` or `seen` send whose change is this outpoint, or null (none, or more than one). The ledger view uses it too. */
export function pendingParent(sends: Send[], outpoint: string): Send | null {
  const found = sends.filter((s) => (s.state === "broadcast" || s.state === "seen") && s.change === outpoint);
  return found.length === 1 ? found[0] : null;
}

/** Checks the ledger record and the node's mempool copy of the parent. Pure apart from the one read. */
export async function checkPendingChange(request: TransferRequest, parent: Send | null, fundingScriptHex: string, node: MempoolReads): Promise<PendingChange> {
  if (request.kind !== "cpfp") return { refused: "only a cpfp may spend a pending change" };
  if (!parent) return { refused: `no send in this ledger waits in the mempool with change ${request.funding}` };
  if (parent.state !== "broadcast" && parent.state !== "seen") return { refused: `send ${parent.sendId} is ${parent.state}, not waiting in the mempool` };
  if (parent.change !== request.funding) return { refused: `send ${parent.sendId} has change ${parent.change}, not ${request.funding}` };
  const { txid, vout } = parseOutpoint(request.funding);
  if (!parent.txid || parent.txid !== txid) return { refused: `send ${parent.sendId} has no recorded txid ${txid}` };
  if (!parent.rawtx || !parent.rawtxSha256 || !/^(?:[0-9a-f]{2})+$/i.test(parent.rawtx) || sha256Hex(hexToBytes(parent.rawtx)) !== parent.rawtxSha256) return { refused: `send ${parent.sendId} has no verified raw transaction in the ledger` };
  const self = parent.sendKind === "release" || parent.sendKind === "cpfp";
  if (!self && !parent.holderPsbtSha256) return { refused: `send ${parent.sendId} has no recorded holder pass` };
  if (self && parent.items.length > 0) return { refused: `send ${parent.sendId} is a ${parent.sendKind} with items` };
  if (!self && parent.items.length === 0) return { refused: `send ${parent.sendId} is a ${parent.sendKind} with no items` };
  if (request.network === "mainnet" && !parent.verifiedB.some((v) => v.txid === parent.txid && v.rawtxSha256 === parent.rawtxSha256)) return { refused: `send ${parent.sendId} has no verified-b verdict for its raw transaction` };
  let tx;
  try {
    tx = rawTxFor(txid, parent.rawtx);
  } catch (error) {
    return { refused: `the recorded raw transaction of send ${parent.sendId} does not parse: ${(error as Error).message}` };
  }
  const changeIndex = self ? 0 : parent.items.length;
  if (vout !== changeIndex || tx.outputs.length !== changeIndex + 1) return { refused: `${request.funding} is not the change output of send ${parent.sendId}` };
  const inputs = tx.inputs.map((i) => `${i.txid}:${i.vout}`);
  const planned = [...parent.items.map((i) => i.outpoint), parent.funding];
  if (inputs.length !== planned.length || inputs.some((o, i) => o !== planned[i])) return { refused: `the raw transaction of send ${parent.sendId} does not spend its recorded items and funding coin` };
  for (const [i, item] of parent.items.entries()) {
    let script: string;
    try {
      script = bytesToHex(addressToScriptPubKey(item.recipient, request.network));
    } catch {
      return { refused: `send ${parent.sendId} records an unreadable recipient for item ${i}` };
    }
    if (bytesToHex(tx.outputs[i].script) !== script) return { refused: `output ${i} of send ${parent.sendId} does not pay the recorded recipient` };
  }
  if (bytesToHex(tx.outputs[vout].script) !== fundingScriptHex) return { refused: `${request.funding} does not pay the funding address` };
  const answer = await node.mempoolTx(txid);
  if (answer.state === "error") return { refused: `the node could not be read for send ${parent.sendId} (${txid}): ${answer.message}` };
  if (answer.state === "absent") return { refused: `send ${parent.sendId} (${txid}) is not in the node's mempool: ${answer.why}` };
  try {
    rawTxFor(txid, answer.hex.toLowerCase());
  } catch {
    return { refused: `the node's copy of ${txid} differs from the transaction this ledger verified` };
  }
  return { indexed: { outpoint: request.funding, known: true, rows: [] }, parent: parent.sendId, value: tx.outputs[vout].value };
}
