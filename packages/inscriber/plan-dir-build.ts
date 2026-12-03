// SPDX-License-Identifier: Apache-2.0

/**
 * `plan` for a folder collection: the fan-outs and the reveals of a `pins-collection/2` plan.
 */

import { addressToScriptPubKey, buildControlBlock, p2mrAddressFromRoot, p2mrLeafHash, p2mrScriptPubKey, P2MR_LEAF_VERSION_V1, type P2mrTransaction } from "@qbit-oss/protocol";
import { commitTree, rawWitnessTransaction, recoveryFor, POSTAGE } from "./reveal.ts";
import { assertChangeAboveDust, assertFeeRate, groupLeaf, type PlanOutput } from "./plan.ts";
import { assertMarkerForNetwork, markerHex, PINS_MARKER } from "./marker.ts";
import { assertHolder, assertPostage, assertRevealWeight, assertSeparateChange } from "./verify.ts";
import { itemAddress } from "./destination.ts";
import { revealWeight, STANDARD_WEIGHT } from "./weight.ts";
import { COLLECTION_SCHEMA_V2, groupV2 } from "./collection-v2.ts";
import { FANOUT_WITNESS_BOUND, PLAN_DIR_FORMAT, feeFor, hex, internalTxid, sha256, txidOf, varintLength, type DirFanout, type DirReveal, type PlanDir, type PlanDirInput } from "./plan-dir-format.ts";

/** One reveal as the first pass of `buildPlanDir` keeps it: everything but the leaf, which is dropped. */
type Pass = Omit<DirReveal, "txid" | "raw" | "fanout" | "vout"> & { commitScript: Uint8Array; scripts: Uint8Array[] };

/**
 * The plan folder manifest of a collection. Each reveal leaf is built from the folder, measured, hashed and
 * dropped. Then the fan-outs and the reveals are built. Nothing but the manifest is held.
 */
export function buildPlanDir(input: PlanDirInput): PlanDir {
  assertFeeRate(input.feeRate);
  assertSeparateChange(input.creator, null, input.change);
  assertHolder(input.creator, null, input.holder, input.change);
  const marker = PINS_MARKER;
  assertMarkerForNetwork(marker, input.network);
  const fundingLeaf = recoveryFor(input.issuerPublic);
  const fundingScript = p2mrScriptPubKey(p2mrLeafHash(P2MR_LEAF_VERSION_V1, fundingLeaf));
  if (hex(fundingScript) !== hex(input.utxo.script)) throw new Error("funding utxo is not spent by the issuer key");
  const recovery = recoveryFor(input.recoveryPublic);
  const changeScript = addressToScriptPubKey(input.change, input.network);
  const issuerHex = hex(input.issuerPublic);
  const { collection } = input;
  const destinations = { creator: input.creator, holder: input.holder ?? input.creator, reserve: new Set<number>() };

  const passes: Pass[] = [];
  const count = collection.batches.length + 1;
  for (let index = 0; index < count; index++) {
    const group = groupV2(collection, issuerHex, index);
    const leaf = groupLeaf(input.issuerPublic, group, marker);
    const tree = commitTree(leaf, recovery);
    const outputs: PlanOutput[] = group.items.map((item) => {
      assertPostage(POSTAGE, `${group.name} item ${item.number ?? "genesis"}`);
      return { item: item.number, address: itemAddress(destinations, item.number), value: POSTAGE.toString() };
    });
    outputs.push({ item: null, address: input.change, value: POSTAGE.toString() });
    const weight = revealWeight(leaf.length, group.items.length);
    assertRevealWeight(weight, group.name);
    const fee = feeFor(weight, input.feeRate);
    passes.push({
      name: group.name,
      weight,
      fee: fee.toString(),
      commitValue: (POSTAGE * BigInt(outputs.length) + fee).toString(),
      commitAddress: p2mrAddressFromRoot(tree.root, input.network),
      leafSha256: sha256(leaf),
      leafLength: leaf.length,
      control: hex(tree.revealControl),
      spentScript: hex(p2mrScriptPubKey(tree.root)),
      outputs,
      commitScript: p2mrScriptPubKey(tree.root),
      scripts: outputs.map((output) => (output.address === input.change ? changeScript : addressToScriptPubKey(output.address, input.network))),
    });
  }

  // The fan-outs: as many reveals in each as keep it, signed, within the standard weight. Broadcast sends a
  // reveal only once its fan-out is confirmed, and a fan-out once the one before it is, so no fan-out is ever an
  // unconfirmed ancestor of anything and the mempool ancestor and descendant limits (404 kB) never apply to one.
  const draftInput = { prevout: { txid: internalTxid(input.utxo.txid), vout: input.utxo.vout }, sequence: 0xfffffffe };
  const empty = rawWitnessTransaction({ version: 2, locktime: 0, inputs: [draftInput], outputs: [] }, [[]]).length - 1;
  const outputSize = (script: Uint8Array) => 8 + varintLength(script.length) + script.length;
  const tailSize = Math.max(outputSize(fundingScript), outputSize(changeScript));
  const chunks: { first: number; count: number }[] = [];
  let first = 0;
  let sum = 0;
  for (let index = 0; index < passes.length; index++) {
    const grown = sum + outputSize(passes[index].commitScript);
    const signedSize = empty + varintLength(index - first + 2) + grown + tailSize + FANOUT_WITNESS_BOUND;
    if (index > first && signedSize > STANDARD_WEIGHT) {
      chunks.push({ first, count: index - first });
      first = index;
      sum = outputSize(passes[index].commitScript);
      continue;
    }
    sum = grown;
  }
  chunks.push({ first, count: passes.length - first });

  const fanouts: DirFanout[] = [];
  const reveals: DirReveal[] = [];
  let spent = { txid: input.utxo.txid, vout: input.utxo.vout, value: input.utxo.value };
  chunks.forEach((chunk, k) => {
    const last = k === chunks.length - 1;
    const tailScript = last ? changeScript : fundingScript;
    const paid = passes.slice(chunk.first, chunk.first + chunk.count);
    const outputs = paid.map((pass) => ({ value: BigInt(pass.commitValue), scriptPubKey: pass.commitScript }));
    const total = outputs.reduce((acc, output) => acc + output.value, 0n);
    const txInput = { prevout: { txid: internalTxid(spent.txid), vout: spent.vout }, sequence: 0xfffffffe };
    const draft = rawWitnessTransaction({ version: 2, locktime: 0, inputs: [txInput], outputs: [...outputs, { value: 10_000n, scriptPubKey: tailScript }] }, [[]]);
    const fee = feeFor(draft.length + FANOUT_WITNESS_BOUND, input.feeRate);
    const rest = spent.value - total - fee;
    if (rest < 0n) throw new Error("funding utxo cannot cover the fan-out");
    if (!last && rest === 0n) throw new Error("funding utxo cannot cover the fan-outs");
    assertChangeAboveDust(rest, last ? "the change of the last fan-out" : `the output of fan-out ${k + 1} that pays the next one`);
    const raw = rawWitnessTransaction({ version: 2, locktime: 0, inputs: [txInput], outputs: [...outputs, { value: rest, scriptPubKey: tailScript }] }, [[]]);
    const txid = txidOf(raw);
    fanouts.push({
      txid,
      fee: fee.toString(),
      spentTxid: spent.txid,
      spentVout: spent.vout,
      spentValue: spent.value.toString(),
      spentScript: hex(input.utxo.script),
      leaf: hex(fundingLeaf),
      control: hex(buildControlBlock(P2MR_LEAF_VERSION_V1, [])),
      raw: hex(raw),
      firstReveal: chunk.first,
      revealCount: chunk.count,
    });
    paid.forEach((pass, vout) => {
      const tx: P2mrTransaction = {
        version: 2,
        locktime: 0,
        inputs: [{ prevout: { txid: internalTxid(txid), vout }, sequence: 0xfffffffe }],
        outputs: pass.outputs.map((output, index) => ({ value: BigInt(output.value), scriptPubKey: pass.scripts[index] })),
      };
      const revealRaw = rawWitnessTransaction(tx, [[]]);
      const { commitScript: _c, scripts: _s, ...kept } = pass;
      reveals.push({ ...kept, txid: txidOf(revealRaw), raw: hex(revealRaw), fanout: k, vout });
    });
    spent = { txid, vout: chunk.count, value: rest };
  });

  return {
    format: PLAN_DIR_FORMAT,
    version: 1,
    network: input.network,
    feeRate: input.feeRate,
    issuerPublic: issuerHex,
    recoveryPublic: hex(input.recoveryPublic),
    creator: input.creator,
    sale: input.creator,
    noSale: true,
    ...(input.holder === undefined ? {} : { holder: input.holder }),
    change: input.change,
    marker: markerHex(marker),
    root: collection.root,
    schema: COLLECTION_SCHEMA_V2,
    first: collection.profile.first,
    supply: collection.profile.supply,
    funding: { txid: input.utxo.txid, vout: input.utxo.vout, value: input.utxo.value.toString(), script: hex(input.utxo.script) },
    fanouts,
    reveals,
    signed: false,
  };
}
