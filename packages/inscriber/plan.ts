// SPDX-License-Identifier: Apache-2.0

/**
 * Build the unsigned plan. One fan-out pays 17 commit outputs. After that
 * fan-out is confirmed, the 17 reveals are independent. This step does not
 * hold a secret key and does not broadcast.
 */
import { createHash } from "node:crypto";
import { addressToScriptPubKey, buildControlBlock, p2mrAddressFromRoot, p2mrLeafHash, p2mrScriptPubKey, P2MR_LEAF_VERSION_V1, type P2mrTransaction } from "@qbit-oss/protocol";
import { commitTree, itemsLeaf, rawWitnessTransaction, recoveryFor, POSTAGE, type RevealItem } from "./reveal.ts";
import { revealWeight } from "./weight.ts";
import { assertMarkerForNetwork, markerHex, PINS_MARKER } from "./marker.ts";
import { assertHolder, assertPostage, assertRevealWeight, assertSeparateChange } from "./verify.ts";
import { itemAddress } from "./destination.ts";
import type { MintNetwork } from "./network.ts";


/** The fee rates a plan accepts, in bits per vbyte: the same range as the `fee rate` row of `preflight`. */
export const MIN_FEE_RATE = 1;
/** Above the 10 bit/vB planning example. A larger number is treated as a typo. */
export const MAX_FEE_RATE = 200;

/**
 * Dust threshold of a P2MR output in bits (PINS-1 F14): Qbit Core v1.0.1 `GetDustThreshold`, (43 + 3,763) bytes at the
 * dust relay fee of 750 bits/kvB, rounded up. Every output these plans write is P2MR (restricted-output mode, F15).
 */
export const DUST_BITS = 2_855n;

/** Refuse a change output the node would refuse as dust at broadcast, with what is missing. */
export function assertChangeAboveDust(change: bigint, what: string): void {
  if (change < DUST_BITS) {
    throw new Error(`${what} would be ${change} bits, below the P2MR dust threshold of 2,855 bits (PINS-1 F14), so the node would refuse it: fund the plan with at least ${DUST_BITS - change} more bits`);
  }
}

/** Refuse, before any plan is written, a fee rate that `preflight` would refuse later. */
export function assertFeeRate(rate: number): void {
  if (!Number.isInteger(rate) || rate < MIN_FEE_RATE || rate > MAX_FEE_RATE) {
    throw new Error(`--fee-rate must be a whole number of bits per vbyte from ${MIN_FEE_RATE} to ${MAX_FEE_RATE}, not ${rate}`);
  }
}

export type Utxo = { txid: string; vout: number; value: bigint; script: Uint8Array };

export type PlanOutput = { item: number | null; address: string; value: string };

export type RevealPlan = {
  name: string;
  txid: string;
  weight: number;
  fee: string;
  commitValue: string;
  commitAddress: string;
  leaf: string;
  control: string;
  spentScript: string;
  raw: string;
  outputs: PlanOutput[];
};

export type MintPlan = {
  version: 1;
  network: MintNetwork;
  feeRate: number;
  issuerPublic: string;
  recoveryPublic: string;
  creator: string;
  /** Holding address of the sale items. For a plan with no sale it is `creator`, and `noSale` is true. */
  sale: string;
  /** Present, and true, only in a plan for a collection with no sale. Every item goes to `holder`, or to `creator` when there is none. */
  noSale?: true;
  /** Present only in a plan with no sale, when its items go to an address other than `creator`. */
  holder?: string;
  /** Present, and true, only in a plan for one stand-alone P2MR Inscription: no genesis, no collection, no item number. It has `noSale` too. */
  single?: true;
  /** Plain change. It is its own address: not the creator, not the sale address, and not the holder. */
  change: string;
  /** Envelope marker, 8 hex characters. Launch value is 70696e73 (`pins`). */
  marker: string;
  root: string;
  fanout: { raw: string; txid: string; fee: string; spentValue: string; spentScript: string; leaf: string; control: string };
  reveals: RevealPlan[];
  signed: boolean;
};

export type PlanItem = { number: number | null; body: Uint8Array; contentType: string; metadata?: Uint8Array };

export type PlanGroup = { name: string; items: PlanItem[] };

/** What goes into the reveals: the genesis group first, then one group per batch. */
export type PlanContent = {
  genesis: { body: Uint8Array; leafList: Uint8Array; field5?: Uint8Array; bodyType?: string };
  batches: { name: string; items: (RevealItem & { number: number })[] }[];
};

/** What a single P2MR Inscription is: one body with its content type, and optional metadata (field 5). Nothing else. */
export type SingleInscription = { body: Uint8Array; contentType: string; metadata?: Uint8Array };

/** The content of a plan for one stand-alone P2MR Inscription. It has one reveal, named `inscription`. */
export type SingleContent = { single: SingleInscription };

export function isSingleContent(content: PlanContent | SingleContent): content is SingleContent {
  return "single" in content;
}

/**
 * The reveal groups of a launch. `buildPlan` and `sign` both call this, so the leaf that is planned and
 * the leaf that is checked before signing come from one definition.
 * A single P2MR Inscription is one group of one P2MR Inscription that carries no item number.
 */
export function revealGroups(content: PlanContent | SingleContent): PlanGroup[] {
  if (isSingleContent(content)) {
    return [{ name: "inscription", items: [{ number: null, body: content.single.body, contentType: content.single.contentType, metadata: content.single.metadata }] }];
  }
  return [
    {
      name: "genesis",
      items: [
        { number: null, body: content.genesis.body, contentType: content.genesis.bodyType ?? "application/json", metadata: content.genesis.field5 },
        ...(content.genesis.leafList.length
          ? [{ number: null, body: content.genesis.leafList, contentType: "application/octet-stream" }]
          : []),
      ],
    },
    ...content.batches.map((batch) => ({ name: batch.name, items: batch.items as PlanItem[] })),
  ];
}

/** The reveal leaf of one group: the envelopes in order, signed by the issuer key. */
export function groupLeaf(issuerPublic: Uint8Array, group: PlanGroup, marker?: Uint8Array): Uint8Array {
  return itemsLeaf(issuerPublic, group.items.map((item) => ({
    body: item.body,
    contentType: item.contentType,
    metadata: "metadata" in item ? item.metadata : undefined,
  })), undefined, undefined, marker);
}

function txidOf(raw: Uint8Array): string {
  const hash = createHash("sha256").update(createHash("sha256").update(raw).digest()).digest();
  return Buffer.from(hash).reverse().toString("hex");
}

function feeFor(bytes: number, rate: number): bigint {
  return BigInt(Math.ceil(bytes * rate));
}

function hex(raw: Uint8Array): string {
  return Buffer.from(raw).toString("hex");
}

function internalTxid(display: string): Uint8Array {
  return Uint8Array.from(Buffer.from(display, "hex").reverse());
}

type AssembleInput = {
  network: MintNetwork;
  feeRate: number;
  issuerPublic: Uint8Array;
  recoveryPublic: Uint8Array;
  creator: string;
  /** `null` for a collection with no sale. Every item then goes to `creator` and `reserve` must be empty. */
  sale: string | null;
  /** Only with `sale: null`. Where the items go, when not to `creator`. */
  holder?: string;
  change: string;
  root: string;
  utxo: Utxo;
  /** Omitted means `pins`. Mainnet refuses any other value. */
  marker?: Uint8Array;
  reserve: Set<number>;
};

export function buildPlan(input: AssembleInput & {
  genesis: { body: Uint8Array; leafList: Uint8Array; field5?: Uint8Array; bodyType?: string };
  batches: { name: string; items: (RevealItem & { number: number })[] }[];
}): MintPlan {
  return assemble(input, revealGroups(input), {});
}

/**
 * The plan for one stand-alone P2MR Inscription: one fan-out output, one reveal with one P2MR Inscription and the change
 * output. There is no genesis, no collection, no root, no reserve, and no sale. The P2MR Inscription goes to
 * `creator`, the same address the destination rule gives a genesis. The change output is its own address.
 */
export function buildSinglePlan(input: {
  network: MintNetwork;
  feeRate: number;
  issuerPublic: Uint8Array;
  recoveryPublic: Uint8Array;
  creator: string;
  change: string;
  utxo: Utxo;
  marker?: Uint8Array;
  inscription: SingleInscription;
}): MintPlan {
  const { inscription, ...rest } = input;
  return assemble({ ...rest, sale: null, root: "", reserve: new Set() }, revealGroups({ single: inscription }), { single: true });
}

function assemble(input: AssembleInput, groups: PlanGroup[], extra: { single?: true }): MintPlan {
  assertFeeRate(input.feeRate);
  assertSeparateChange(input.creator, input.sale, input.change);
  assertHolder(input.creator, input.sale, input.holder, input.change);
  if (input.sale === null && input.reserve.size > 0) throw new Error("a collection with no sale has no reserve");
  const marker = input.marker ?? PINS_MARKER;
  assertMarkerForNetwork(marker, input.network);
  const fundingLeaf = recoveryFor(input.issuerPublic);
  const fundingScript = p2mrScriptPubKey(p2mrLeafHash(P2MR_LEAF_VERSION_V1, fundingLeaf));
  if (Buffer.from(fundingScript).toString("hex") !== Buffer.from(input.utxo.script).toString("hex")) {
    throw new Error("funding utxo is not spent by the issuer key");
  }
  const recovery = recoveryFor(input.recoveryPublic);
  const changeScript = addressToScriptPubKey(input.change, input.network);
  const reveals: { name: string; script: Uint8Array; tree: ReturnType<typeof commitTree>; outputs: { value: bigint; scriptPubKey: Uint8Array; plan: PlanOutput }[]; fee: bigint }[] = [];
  for (const group of groups) {
    const script = groupLeaf(input.issuerPublic, group, marker);
    const tree = commitTree(script, recovery);
    const outputs = group.items.map((item) => {
      const address = itemAddress({ creator: input.creator, holder: input.sale ?? input.holder ?? input.creator, reserve: input.reserve }, item.number);
      assertPostage(POSTAGE, `${group.name} item ${item.number ?? "genesis"}`);
      return {
        value: POSTAGE,
        scriptPubKey: addressToScriptPubKey(address, input.network),
        plan: { item: item.number, address, value: POSTAGE.toString() },
      };
    });
    outputs.push({ value: POSTAGE, scriptPubKey: changeScript, plan: { item: null, address: input.change, value: POSTAGE.toString() } });
    const weight = revealWeight(script.length, group.items.length);
    assertRevealWeight(weight, group.name);
    const fee = feeFor(weight, input.feeRate);
    reveals.push({ name: group.name, script, tree, outputs, fee });
  }
  const commitValues = reveals.map((reveal) => POSTAGE * BigInt(reveal.outputs.length) + reveal.fee);
  const fanoutBody = fanoutTransaction(input, commitValues, reveals.map((reveal) => p2mrAddressFromRoot(reveal.tree.root, input.network)));
  const fanoutTxid = txidOf(fanoutBody.raw);
  const planned: RevealPlan[] = reveals.map((reveal, index) => {
    const tx: P2mrTransaction = {
      version: 2,
      locktime: 0,
      inputs: [{ prevout: { txid: internalTxid(fanoutTxid), vout: index }, sequence: 0xfffffffe }],
      outputs: reveal.outputs.map((output) => ({ value: output.value, scriptPubKey: output.scriptPubKey })),
    };
    const raw = rawWitnessTransaction(tx, [[]]);
    return {
      name: reveal.name,
      txid: txidOf(raw),
      weight: revealWeight(reveal.script.length, reveal.outputs.length - 1),
      fee: reveal.fee.toString(),
      commitValue: commitValues[index].toString(),
      commitAddress: p2mrAddressFromRoot(reveal.tree.root, input.network),
      leaf: hex(reveal.script),
      control: hex(reveal.tree.revealControl),
      spentScript: hex(p2mrScriptPubKey(reveal.tree.root)),
      raw: hex(raw),
      outputs: reveal.outputs.map((output) => output.plan),
    };
  });
  const spent = commitValues.reduce((sum, value) => sum + value, 0n) + BigInt(fanoutBody.fee);
  if (spent > input.utxo.value) throw new Error(`funding utxo holds ${input.utxo.value} bits, plan spends ${spent}`);
  return {
    version: 1,
    network: input.network,
    feeRate: input.feeRate,
    issuerPublic: Buffer.from(input.issuerPublic).toString("hex"),
    recoveryPublic: Buffer.from(input.recoveryPublic).toString("hex"),
    creator: input.creator,
    sale: input.sale ?? input.creator,
    ...(input.sale === null ? { noSale: true as const } : {}),
    ...extra,
    ...(input.holder === undefined ? {} : { holder: input.holder }),
    change: input.change,
    marker: markerHex(marker),
    root: input.root,
    fanout: {
      raw: hex(fanoutBody.raw),
      txid: fanoutTxid,
      fee: String(fanoutBody.fee),
      spentValue: input.utxo.value.toString(),
      spentScript: hex(input.utxo.script),
      leaf: hex(recoveryFor(input.issuerPublic)),
      control: hex(buildControlBlock(P2MR_LEAF_VERSION_V1, [])),
    },
    reveals: planned,
    signed: false,
  };
}

function fanoutTransaction(input: { network: MintNetwork; feeRate: number; utxo: Utxo; change: string }, values: bigint[], addresses: string[]): { raw: Uint8Array; fee: number } {
  const outputs = addresses.map((address, index) => ({ value: values[index], scriptPubKey: addressToScriptPubKey(address, input.network) }));
  const total = values.reduce((sum, value) => sum + value, 0n);
  const draft = rawWitnessTransaction({
    version: 2,
    locktime: 0,
    inputs: [{ prevout: { txid: internalTxid(input.utxo.txid), vout: input.utxo.vout }, sequence: 0xfffffffe }],
    outputs: [...outputs, { value: 10_000n, scriptPubKey: addressToScriptPubKey(input.change, input.network) }],
  }, [[]]);
  // One PQC signature, a short leaf, and a depth-0 control block are added at signing.
  const fee = feeFor(draft.length + 3_800, input.feeRate);
  const change = input.utxo.value - total - fee;
  if (change < 0n) throw new Error("funding utxo cannot cover the fan-out");
  assertChangeAboveDust(change, "the change of the fan-out");
  const tx: P2mrTransaction = {
    version: 2,
    locktime: 0,
    inputs: [{ prevout: { txid: internalTxid(input.utxo.txid), vout: input.utxo.vout }, sequence: 0xfffffffe }],
    outputs: [...outputs, { value: change, scriptPubKey: addressToScriptPubKey(input.change, input.network) }],
  };
  return { raw: rawWitnessTransaction(tx, [[]]), fee: Number(fee) };
}
