// SPDX-License-Identifier: Apache-2.0
import { init, keygen, sign } from "@qbit-oss/pqc";
import { bytesToHex, p2mrAddressFromPubkey, signP2mrPsbt, type Psbt } from "@qbit-oss/protocol";
import { coinOfKey } from "../keys.ts";
import { resolveCaps } from "../shape.ts";
import type { Policy, TransferFacts, TransferRequest } from "../types.ts";

await init();
export const holderPair = keygen(new Uint8Array(128).fill(1));
export const fundingPair = keygen(new Uint8Array(128).fill(2));
export const otherPair = keygen(new Uint8Array(128).fill(3));
export const holderKey = bytesToHex(holderPair.publicKey);
export const fundingKey = bytesToHex(fundingPair.publicKey);
export const holder = coinOfKey(holderKey, "regtest");
export const funding = coinOfKey(fundingKey, "regtest");
export const recipientA = p2mrAddressFromPubkey(otherPair.publicKey, "regtest");
export const recipientB = p2mrAddressFromPubkey(keygen(new Uint8Array(128).fill(4)).publicKey, "regtest");
export const TIP = { height: 500, hash: "ab".repeat(32) };
const txid = (n: number) => n.toString(16).padStart(2, "0").repeat(32);
export const ITEM = [0, 1, 2].map((i) => ({ inscription: `${txid(10 + i)}i0`, outpoint: `${txid(10 + i)}:0`, value: 10_000n }));
export const FUNDING_OUT = `${txid(99)}:1`;

export function request(over: Partial<TransferRequest> = {}): TransferRequest {
  return {
    requestId: "req-1",
    network: "regtest",
    kind: "gift",
    holderKey,
    fundingKey,
    items: [
      { inscription: ITEM[0].inscription, outpoint: ITEM[0].outpoint, recipient: recipientA, label: "Flatbit #1" },
      { inscription: ITEM[1].inscription, outpoint: ITEM[1].outpoint, recipient: recipientB, label: "Flatbit #2" },
    ],
    funding: FUNDING_OUT,
    feeRateMilli: 1000n,
    ...over,
  };
}

export function policy(over: Partial<Policy> = {}): Policy {
  return {
    allow: ITEM.map((i) => ({ inscription: i.inscription, outpoint: i.outpoint, contentType: "image/png", value: i.value })),
    expectedHeld: ITEM.map((i) => ({ inscription: i.inscription, outpoint: i.outpoint })),
    canaries: [],
    forbidRecipients: [],
    minFeeRateMilli: 1000n,
    caps: resolveCaps(),
    itemConfirmations: 6,
    fundingConfirmations: 1,
    changeFloor: 2_855n,
    mainnet: false,
    collection: null,
    ...over,
  };
}

export function facts(over: Partial<TransferFacts> = {}): TransferFacts {
  const items: TransferFacts["items"] = {};
  const itemsIndexed: TransferFacts["itemsIndexed"] = {};
  const inscriptions: TransferFacts["inscriptions"] = {};
  for (const i of ITEM) {
    items[i.outpoint] = { outpoint: i.outpoint, exists: true, spent: false, mempoolSpent: false, value: i.value, scriptHex: holder.scriptHex, confirmations: 10, coinbaseImmature: false };
    itemsIndexed[i.outpoint] = { outpoint: i.outpoint, known: true, rows: [{ id: i.inscription, offset: "0", state: "located" }] };
    inscriptions[i.inscription] = { id: i.inscription, contentType: "image/png", fields: [{ tag: 1, value: "696d6167652f706e67" }], flags: [] };
  }
  return {
    nodeChain: "regtest",
    nodeSyncing: false,
    indexerNetwork: "regtest",
    standards: ["PINS-1", "PINS-3"],
    schemas: { collection: "pins-collection/1", leafList: "pins-leaflist/1", price: "pins-price/1" },
    tipProblem: null,
    oneTip: true,
    items,
    itemsIndexed,
    inscriptions,
    funding: { outpoint: FUNDING_OUT, exists: true, spent: false, mempoolSpent: false, value: 250_000n, scriptHex: funding.scriptHex, confirmations: 3, coinbaseImmature: false },
    fundingIndexed: { outpoint: FUNDING_OUT, known: true, rows: [] },
    holderHeld: ITEM.map((i) => ({ inscription: i.inscription, outpoint: i.outpoint })),
    canaryAt: {},
    fundingAddressTotal: 0,
    collection: null,
    ...over,
  };
}

/** Sign the inputs `indexes` with `pair` through the leaf of `coin`. */
export function signInputs(psbt: Psbt, indexes: number[], pair: { secretKey: Uint8Array; publicKey: Uint8Array }, coin = holder, secretKey = pair.secretKey): Psbt {
  return signP2mrPsbt({
    psbt,
    keys: indexes.map((inputIndex) => ({ inputIndex, pubkey: pair.publicKey, leafHash: coin.leafHash })),
    sign: (sighash) => sign(secretKey, sighash),
  }).psbt;
}
