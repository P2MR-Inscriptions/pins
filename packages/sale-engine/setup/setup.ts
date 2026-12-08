// SPDX-License-Identifier: Apache-2.0

/**
 * The sale setup of procedure 2 (PINS-6 §6.2.2, §6.2.4). Every step but `facts` is OFFLINE ONLY. Secrets are read
 * from files that only their owner can read (mode 0600), as hex, never from the command line or the environment.
 * Each step has `--dry-run`: it checks every input and prints what it would do, and signs and writes nothing.
 *
 *   terms    the feed (feed.json), whose entry 0 is the sale terms (the collection parameters). Reads the cold key file
 *            only to take its public half.
 *              --network --cold-key-file --hot-public <K_hot hex> --revenue-address --price-bits --v-u
 *       --collection-root <hex> --out feed.json [--collection <collection.json>]
 *      The parameters come from the collection config: --collection, else the file named by
 *      <NAMESPACE>_SALE_COLLECTION; --params <parameters.json> overrides them, checked like the config (collection.ts).
 *   facts    ONLINE, no key: the preflight facts of the item and funding outputs (§6.2.4 item 3) from the node
 *            (cookie file, never a password) and the indexer, for the offline computer.
 *              --network --cookie-file --rpc-url --indexer-url --items <items-in.json> --funding <funding.json> --out facts.json
 *   migrate  the migration transactions: items in ascending number, at most 100 a transaction, each funded by its own
 *            confirmed coin, change last, `K_sale` signing with SIGHASH_DEFAULT (never 0x83). Refuses any problem of
 *            the preflight (checkTransfer). Writes the signed transactions and the migrated items.
 *              --feed --sale-key-file --funding-key-file --items <items-in.json> --funding <funding.json>
 *              --facts <facts.json> --change-address --fee-per-kb --out migration.json [--workers n]
 *   cold     one 0x83 signature by K_cold for every migrated item (§6.2.4 item 7), each verified, written as the
 *            signer's cold-signatures.json.
 *              --feed --cold-key-file --items <migrated-items.json> --out cold-signatures.json [--workers n]
 *   sweep    after the sale (PINS-5 §8.5): every unsold item from S_item to the unsold address, through L_sweep, signed by
 *            K_cold with SIGHASH_DEFAULT. Its only input about the sale is the bundle of `cli.ts sweep-check` (online,
 *      no key), checked again here (signer/sweep.ts). Items in ascending number, at most 100 a
 *            transaction; item i to output i at offset 0; one funding coin per transaction pays the fee and takes the
 *            change back to the funding wallet. Refuses any doubt. Writes the signed transactions and a ledger
 *            (item, from, txid, vout). With nothing unsold it writes nothing.
 *              --feed --bundle <sweep-bundle.json> --bundle-sha256 <as sweep-check printed it> --ledger <sweep-ledger.json>
 *              --cold-key-file --funding-key-file --unsold-address --fee-per-kb --out sweep.json [--workers n]
 *              [--ledger-init]
 *            The ledger stays on the offline computer. A missing ledger is refused unless --ledger-init starts it, and
 *            --ledger-init is refused if it exists. It is written (file and directory fsynced) before the signed output.
 *            A stale bundle, or an item already swept, is refused. A bundle already recorded is
 *            regenerated only as the exact recorded plan (same items, inputs, outputs and txids), with a notice.
 *
 * File formats:
 *   items-in.json        [{ "number": n, "outpoint": "txid:vout" }, ...]   every sale item where K_sale holds it now
 *   funding.json         [{ "outpoint": "txid:vout", "value": "bits" }, ...] confirmed coins of the funding wallet,
 *                        one per migration transaction, holding no inscribed bit
 *   migrated-items.json  [{ "number": n, "outpoint": "txid:vout" }, ...]   the same items at S_item; the input of
 *            `cold` and of setup/order.ts
 * A key file holds the 64-byte SLH-DSA secret key as 128 hex characters (its public key is the last 32 bytes).
 */
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, statSync, writeFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { availableParallelism } from "node:os";
import { parseArgs } from "node:util";
import { addressToScriptPubKey } from "@qbit-oss/protocol";
import { init, verify } from "@qbit-oss/pqc";
import {
  checkTerms,
  checkTransfer,
  fifoLanding,
  SWEEP_WITNESS,
  sweepMessages,
  sweepWitness,
  coldMessage,
  fromHex,
  itemScript,
  migrationMessages,
  p2mr,
  leafHash,
  signatureMessage,
  SINGLE_KEY_WITNESS,
  singleKeyWitness,
  toHex,
  transferTx,
  txHex,
  txidOf,
  txSize,
  type Coin,
  type OutputFacts,
  type SaleTerms,
  type Tx,
} from "../../sale/committed.ts";
import { feedTermsOf, termsOf, validateFeed, type Feed, type FeedTerms, type Network } from "../../sale/feed.ts";
import { singleKeyLeafScript } from "@qbit-oss/protocol";
import { bitsOf } from "../signer/chain.ts";
import { FeedStore } from "../signer/feed-store.ts";
import { bundleFeedProblems, bundleProblems, emptySweepLedger, fileSha256, indexerTipProblem, ledgerProblems, sha256Hex, type SweepBundle, type SweepLedger } from "../signer/sweep.ts";
import { calibrateSigningRate, signerPool, type Signer } from "../signer/pool.ts";
// The functions take every parameter as input; the command line reads the collection config (collection.ts).
import { activeCollection, loadCollectionConfig, loadParameters, parameterProblems, type SaleParameters } from "../collection.ts";

/** Items in one migration transaction (§6.2.4 item 4 recommends at most 100). */
export const MIGRATION_ITEMS_PER_TX = 100;

const OUTPOINT = /^([0-9a-f]{64}):(\d{1,6})$/;
export type ItemRef = { number: number; outpoint: string };
export type FundingRef = { outpoint: string; value: string };
export type FactsFile = Record<string, { unspent: boolean | null; value: string | null; script: string | null; offsets: string[] | null; confirmations: number | null }>;

/** A 64-byte secret key from a file only its owner can read. Refuses a file group or world can read. */
export function readSecretKeyFile(path: string): Uint8Array {
  const mode = statSync(path).mode;
  if ((mode & 0o077) !== 0) throw new Error(`${path} can be read by other users (mode ${(mode & 0o777).toString(8)}); chmod 600 it`);
  const raw = readFileSync(path);
  try {
    const text = raw.toString("latin1").trim();
    if (!/^[0-9a-f]{128}$/.test(text)) throw new Error(`${path} must hold the 64-byte secret key as 128 lowercase hex characters`);
    const key = new Uint8Array(64);
    for (let i = 0; i < 64; i += 1) key[i] = Number.parseInt(text.slice(i * 2, i * 2 + 2), 16);
    return key;
  } finally {
    raw.fill(0);
  }
}

export const publicOf = (secretKey: Uint8Array): Uint8Array => secretKey.slice(32);
/** The script of the plain single-key P2MR output of `key` (a Qbit Core wallet's `mr(pk(key))`). */
export const keyScript = (key: Uint8Array): Uint8Array => p2mr(leafHash(singleKeyLeafScript(key)));

function parseItems(list: unknown, what: string): ItemRef[] {
  if (!Array.isArray(list) || list.length === 0) throw new Error(`${what}: no items`);
  const numbers = new Set<number>();
  const outpoints = new Set<string>();
  return list.map((entry) => {
    const { number, outpoint } = (entry ?? {}) as Partial<ItemRef>;
    if (!Number.isSafeInteger(number) || (number as number) < 0) throw new Error(`${what}: bad item number ${String(number)}`);
    if (typeof outpoint !== "string" || !OUTPOINT.test(outpoint)) throw new Error(`${what}: bad outpoint ${String(outpoint)}`);
    if (numbers.has(number as number) || outpoints.has(outpoint)) throw new Error(`${what}: ${number} ${outpoint} listed twice`);
    numbers.add(number as number);
    outpoints.add(outpoint);
    return { number: number as number, outpoint };
  });
}

const outpointOf = (text: string): { txid: string; vout: number } => {
  const match = OUTPOINT.exec(text) as RegExpExecArray;
  return { txid: match[1], vout: Number(match[2]) };
};

// ---------------------------------------------------------------------------------------------------------------
// facts

/**
 * The indexer's `/output/{outpoint}` answer (pins/packages/indexer/api.ts). Each row's `location` is
 * `publicLocation` of pins/packages/indexer/collection.ts: `{ state, txid, vout, offset, script }`, the offset a
 * decimal string, present only when `state` is "located".
 */
/** The `x-indexed-tip` header (`height:hash`) of an indexer answer, or null. */
export function indexedTipOf(header: string | null): { height: number; hash: string } | null {
  const tip = /^(\d+):([0-9a-f]{64})$/.exec(header ?? "");
  return tip ? { height: Number(tip[1]), hash: tip[2] } : null;
}

export type IndexerOutput = {
  known?: boolean;
  total?: number;
  inscriptions?: { location?: { state?: string; offset?: string } | null }[];
};

/**
 * One output's preflight facts from the node's `gettxout` answer (null: spent or unknown) and the indexer's answer.
 * The offsets are null (unknown, which the preflight refuses) unless the indexer knows the output and listed every
 * row it holds on this page with a located offset.
 */
export function outputFacts(
  txout: { value: number | string; confirmations: number; scriptPubKey: { hex: string } } | null,
  indexer: IndexerOutput | null,
): FactsFile[string] {
  const rows = indexer?.inscriptions ?? [];
  const complete = indexer?.known === true && (indexer.total === undefined || indexer.total === rows.length);
  const located = rows.every((r) => r.location?.state === "located" && typeof r.location.offset === "string" && /^\d+$/.test(r.location.offset));
  return {
    unspent: txout !== null,
    value: txout ? bitsOf(txout.value).toString() : null,
    script: txout?.scriptPubKey.hex ?? null,
    offsets: complete && located ? rows.map((r) => r.location?.offset as string) : null,
    confirmations: txout?.confirmations ?? null,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// terms

export type TermsInput = {
  network: Network;
  K_hot: Uint8Array;
  K_cold: Uint8Array;
  R_v: Uint8Array;
  price_bits: bigint;
  v_U: bigint;
  collectionRoot: Uint8Array;
  /** The collection's procedure-2 parameters (its collection config, collection.ts). */
  parameters: SaleParameters;
  /** The collection config's `uncappedReason`: needed only when `parameters.cap` is null (collection.ts). */
  uncappedReason?: string;
};

export type { SaleParameters };

/**
 * The sale terms with the collection's parameters. Throws on any problem of §6.2.2, and on parameters below the
 * safety floors of SAFETY_FLOORS (collection.ts), so a caller that builds the parameters in code cannot skip them.
 */
export function saleTerms(input: TermsInput): SaleTerms {
  const terms: SaleTerms = {
    price_bits: input.price_bits,
    v_U: input.v_U,
    R_v: input.R_v,
    K_hot: input.K_hot,
    K_cold: input.K_cold,
    PAD: BigInt(input.parameters.PAD),
    q_max: input.parameters.q_max,
    cap: input.parameters.cap,
    d: input.parameters.d,
    N: input.parameters.N,
    M: input.parameters.M,
    B: input.parameters.B,
    E: input.parameters.E,
  };
  const problems = checkTerms(terms).map((p) => p.message);
  // The safety floors, E < N and q_max <= cap (cap null only with uncappedReason), as for the config and --params.
  problems.push(...parameterProblems(input.parameters, input.uncappedReason));
  if (toHex(input.K_hot) === toHex(input.K_cold)) problems.push("K_hot and K_cold must be different keys");
  if (toHex(itemScript(input.K_hot, input.K_cold).script) === toHex(input.R_v)) problems.push("R_v must not be the item script");
  if (problems.length > 0) throw new Error(`the terms are not valid: ${problems.join("; ")}`);
  return terms;
}

// ---------------------------------------------------------------------------------------------------------------
// migrate

export type MigrationPlan = {
  transactions: { tx: Tx; items: ItemRef[]; funding: Coin; fee: bigint; size: number }[];
  /** Total fee, in bits. */
  fee: bigint;
};

/** A size estimate with every witness at its signed length. */
function sizedSize(tx: Tx): number {
  return txSize({
    ...tx,
    inputs: tx.inputs.map((input) => ({ ...input, witness: SINGLE_KEY_WITNESS.map((n) => new Uint8Array(n)) })),
  });
}

/**
 * The migration (§6.2.4 items 1 to 4), unsigned: ascending item number, at most `perTx` items a transaction, each
 * with its own funding coin. Every transaction passes checkTransfer against `facts`, or this throws with every problem.
 */
export function planMigration(options: {
  terms: SaleTerms;
  saleKey: Uint8Array;
  fundingKey: Uint8Array;
  items: ItemRef[];
  funding: FundingRef[];
  facts: FactsFile;
  changeScript: Uint8Array;
  feePerKb: bigint;
  perTx?: number;
}): MigrationPlan {
  const perTx = options.perTx ?? MIGRATION_ITEMS_PER_TX;
  const saleScript = keyScript(options.saleKey);
  const fundingScript = keyScript(options.fundingKey);
  const S_item = itemScript(options.terms.K_hot, options.terms.K_cold).script;
  const sorted = [...options.items].sort((a, b) => a.number - b.number);
  const groups: ItemRef[][] = [];
  for (let i = 0; i < sorted.length; i += perTx) groups.push(sorted.slice(i, i + perTx));
  if (options.funding.length < groups.length)
    throw new Error(`${groups.length} migration transactions need ${groups.length} confirmed funding coins; funding.json has ${options.funding.length}`);
  const factOf = (o: { txid: string; vout: number }): OutputFacts | undefined => {
    const f = options.facts[`${o.txid}:${o.vout}`];
    if (!f) return undefined;
    return {
      unspent: f.unspent ?? undefined,
      value: f.value === null ? undefined : BigInt(f.value),
      script: f.script === null ? undefined : fromHex(f.script),
      offsets: f.offsets === null ? undefined : f.offsets.map((o) => BigInt(o)),
      confirmations: f.confirmations ?? undefined,
    };
  };
  const problems: string[] = [];
  const transactions: MigrationPlan["transactions"] = [];
  for (const [index, group] of groups.entries()) {
    const fundingRef = options.funding[index];
    if (!OUTPOINT.test(fundingRef.outpoint) || !/^\d+$/.test(fundingRef.value)) throw new Error(`funding.json: bad entry ${JSON.stringify(fundingRef)}`);
    const funding: Coin = { ...outpointOf(fundingRef.outpoint), value: BigInt(fundingRef.value), script: fundingScript };
    const items: Coin[] = group.map((item) => ({ ...outpointOf(item.outpoint), value: options.terms.v_U, script: saleScript }));
    // The fee for the size with every signature in place, at the given rate (bits per kB), rounded up.
    const draft = { items, funding, itemOutputScript: S_item, changeScript: options.changeScript, fee: 1n, v_U: options.terms.v_U };
    const size = sizedSize(transferTx(draft));
    const fee = (BigInt(size) * options.feePerKb + 999n) / 1000n;
    const transfer = { ...draft, fee };
    for (const p of checkTransfer(transfer, { itemScript: saleScript, itemWitnessBytes: SINGLE_KEY_WITNESS, fundingWitnessBytes: SINGLE_KEY_WITNESS }, factOf))
      problems.push(`transaction ${index + 1} (items ${group[0].number}..${group.at(-1)?.number}): ${p.message}`);
    transactions.push({ tx: transferTx(transfer), items: group, funding, fee, size });
  }
  if (problems.length > 0) throw new Error(`the migration preflight failed:\n  ${problems.join("\n  ")}`);
  return { transactions, fee: transactions.reduce((sum, t) => sum + t.fee, 0n) };
}

/** Signs a planned migration: K_sale on every item input, the funding key on the funding input, SIGHASH_DEFAULT. */
export async function signMigration(
  plan: MigrationPlan,
  saleSigner: Signer,
  saleKey: Uint8Array,
  fundingSigner: Signer,
  fundingKey: Uint8Array,
  v_U: bigint,
): Promise<{ hex: string[]; migrated: ItemRef[] }> {
  const saleScript = keyScript(saleKey);
  const hex: string[] = [];
  const migrated: ItemRef[] = [];
  for (const t of plan.transactions) {
    const spent = [...t.items.map(() => ({ value: v_U, script: saleScript })), { value: t.funding.value, script: t.funding.script }];
    const itemSigs = await saleSigner.sign(migrationMessages(t.tx, spent, saleKey, t.items.length));
    const [fundSig] = await fundingSigner.sign([signatureMessage(t.tx, t.items.length, spent, singleKeyLeafScript(fundingKey))]);
    const signed: Tx = {
      ...t.tx,
      inputs: t.tx.inputs.map((input, i) => ({ ...input, witness: i < t.items.length ? singleKeyWitness(saleKey, itemSigs[i]) : singleKeyWitness(fundingKey, fundSig) })),
    };
    const txid = txidOf(signed);
    hex.push(txHex(signed));
    t.items.forEach((item, i) => migrated.push({ number: item.number, outpoint: `${txid}:${i}` }));
  }
  return { hex, migrated };
}

// ---------------------------------------------------------------------------------------------------------------
// cold

/** One verified 0x83 cold signature (3,681 bytes) per migrated item, keyed by outpoint (the signer's cold-signatures.json). */
export async function coldSignatures(
  terms: SaleTerms,
  items: ItemRef[],
  signer: Signer,
  check: (message: Uint8Array, signature: Uint8Array) => boolean,
): Promise<Record<string, string>> {
  const messages = items.map((item) => coldMessage(terms, outpointOf(item.outpoint)));
  const raw = await signer.sign(messages);
  const out: Record<string, string> = {};
  items.forEach((item, i) => {
    if (raw[i].length !== 3680 || !check(messages[i], raw[i])) throw new Error(`the cold signature of item ${item.number} does not verify`);
    out[item.outpoint] = `${toHex(raw[i])}83`;
  });
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// sweep

export type SweepPlan = {
  transactions: { tx: Tx; items: ItemRef[]; funding: Coin; fee: bigint; size: number }[];
  fee: bigint;
  /** Item to the transaction and output that takes it to the unsold address. Known before signing: a txid has no witness. */
  ledger: { item: number; from: string; txid: string; vout: number; value: string }[];
};

/**
 * Where every inscribed bit of a sweep lands, checked on its own (beside checkTransfer): item i's bit, at offset 0
 * of input i, must reach output i at offset 0, and no inscribed bit may reach the change (the last output) or the fee
 * (past the last output). The funding coin carries none (its facts say so). Returns every problem.
 */
export function sweepBitPreflight(tx: Tx, items: number, inputValues: readonly bigint[], fundingOffsets: readonly string[] | null): string[] {
  const problems: string[] = [];
  const outputs = tx.outputs.map((o) => o.value);
  if (fundingOffsets === null) problems.push("the funding coin's inscribed bits are unknown");
  else if (fundingOffsets.length > 0) problems.push("the funding coin carries an inscribed bit: it would land in the change or the fee");
  for (let i = 0; i < items; i += 1) {
    const landing = fifoLanding(inputValues, outputs, i, 0n);
    if (!landing) problems.push(`the bit of item input ${i} would land in the fee`);
    else if (landing.output === tx.outputs.length - 1) problems.push(`the bit of item input ${i} would land in the change`);
    else if (landing.output !== i || landing.offset !== 0n) problems.push(`the bit of item input ${i} would land at output ${landing.output} offset ${landing.offset}, not output ${i} offset 0`);
  }
  const inSum = inputValues.reduce((a, b) => a + b, 0n);
  const outSum = outputs.reduce((a, b) => a + b, 0n);
  if (outSum > inSum) problems.push("the outputs exceed the inputs");
  return problems;
}

/** The sweep, unsigned and checked: bundleProblems, checkTransfer and sweepBitPreflight. Throws with every problem. */
export function planSweep(options: {
  bundle: SweepBundle;
  terms: SaleTerms;
  fundingKey: Uint8Array;
  unsoldAddress: string;
  feePerKb: bigint;
  perTx?: number;
}): SweepPlan {
  const { bundle, terms } = options;
  const problems = bundleProblems(bundle);
  if (options.unsoldAddress !== bundle.unsoldAddress.configured) problems.push(`--unsold-address is not the configured and inscribed ${bundle.unsoldAddress.configured}`);
  const item = itemScript(terms.K_hot, terms.K_cold);
  if (toHex(item.script) !== bundle.S_item || toHex(terms.K_cold) !== bundle.K_cold || terms.v_U.toString() !== bundle.v_U) problems.push("the bundle is not of this feed's terms");
  if (problems.length > 0) throw new Error(`the sweep is refused:\n  ${problems.join("\n  ")}`);
  const unsoldScript = addressToScriptPubKey(options.unsoldAddress);
  const fundingScript = keyScript(options.fundingKey);
  const perTx = options.perTx ?? MIGRATION_ITEMS_PER_TX;
  const sorted = [...bundle.unsold].sort((a, b) => a.number - b.number);
  const groups: ItemRef[][] = [];
  for (let i = 0; i < sorted.length; i += perTx) groups.push(sorted.slice(i, i + perTx).map((u) => ({ number: u.number, outpoint: u.outpoint })));
  if (bundle.funding.length < groups.length) throw new Error(`${groups.length} sweep transactions need ${groups.length} funding coins; the bundle has ${bundle.funding.length}`);
  const factOf = (o: { txid: string; vout: number }): OutputFacts | undefined => {
    const f = bundle.facts[`${o.txid}:${o.vout}`];
    if (!f) return undefined;
    return {
      unspent: f.unspent ?? undefined,
      value: f.value === null ? undefined : BigInt(f.value),
      script: f.script === null ? undefined : fromHex(f.script),
      offsets: f.offsets === null ? undefined : f.offsets.map((o) => BigInt(o)),
      confirmations: f.confirmations ?? undefined,
    };
  };
  const transactions: SweepPlan["transactions"] = [];
  const ledger: SweepPlan["ledger"] = [];
  for (const [index, group] of groups.entries()) {
    const ref = bundle.funding[index];
    if (!OUTPOINT.test(ref.outpoint) || !/^\d+$/.test(ref.value)) throw new Error(`funding: bad entry ${JSON.stringify(ref)}`);
    const funding: Coin = { ...outpointOf(ref.outpoint), value: BigInt(ref.value), script: fundingScript };
    const coins: Coin[] = group.map((g) => ({ ...outpointOf(g.outpoint), value: terms.v_U, script: item.script }));
    const draft = { items: coins, funding, itemOutputScript: unsoldScript, changeScript: fundingScript, fee: 1n, v_U: terms.v_U };
    const sized = transferTx(draft);
    const size = txSize({ ...sized, inputs: sized.inputs.map((input, i) => ({ ...input, witness: (i < coins.length ? SWEEP_WITNESS : SINGLE_KEY_WITNESS).map((n) => new Uint8Array(n)) })) });
    const fee = (BigInt(size) * options.feePerKb + 999n) / 1000n;
    const transfer = { ...draft, fee };
    const tx = transferTx(transfer);
    const where = `transaction ${index + 1} (items ${group[0].number}..${group.at(-1)?.number})`;
    for (const p of checkTransfer(transfer, { itemScript: item.script, itemWitnessBytes: SWEEP_WITNESS, fundingWitnessBytes: SINGLE_KEY_WITNESS }, factOf)) problems.push(`${where}: ${p.message}`);
    for (const p of sweepBitPreflight(tx, coins.length, [...coins.map((c) => c.value), funding.value], bundle.facts[ref.outpoint]?.offsets ?? null)) problems.push(`${where}: ${p}`);
    const txid = txidOf(tx);
    group.forEach((g, i) => ledger.push({ item: g.number, from: g.outpoint, txid, vout: i, value: terms.v_U.toString() }));
    transactions.push({ tx, items: group, funding, fee, size });
  }
  if (problems.length > 0) throw new Error(`the sweep preflight failed:\n  ${problems.join("\n  ")}`);
  return { transactions, fee: transactions.reduce((sum, t) => sum + t.fee, 0n), ledger };
}

/** Signs a planned sweep: K_cold through L_sweep on every item input, the funding key on the funding input, SIGHASH_DEFAULT; every signature verified. */
export async function signSweep(
  plan: SweepPlan,
  terms: SaleTerms,
  coldSigner: Signer,
  fundingSigner: Signer,
  fundingKey: Uint8Array,
  check: (key: Uint8Array, message: Uint8Array, signature: Uint8Array) => boolean,
): Promise<string[]> {
  const item = itemScript(terms.K_hot, terms.K_cold);
  const hex: string[] = [];
  for (const t of plan.transactions) {
    const spent = [...t.items.map(() => ({ value: terms.v_U, script: item.script })), { value: t.funding.value, script: t.funding.script }];
    const messages = sweepMessages(t.tx, spent, item, t.items.length);
    const sigs = await coldSigner.sign(messages);
    const fundingMessage = signatureMessage(t.tx, t.items.length, spent, singleKeyLeafScript(fundingKey));
    const [fundSig] = await fundingSigner.sign([fundingMessage]);
    sigs.forEach((sig, i) => {
      if (!check(terms.K_cold, messages[i], sig)) throw new Error(`the cold signature of item ${t.items[i].number} does not verify`);
    });
    if (!check(fundingKey, fundingMessage, fundSig)) throw new Error("the funding signature does not verify");
    const signed: Tx = { ...t.tx, inputs: t.tx.inputs.map((input, i) => ({ ...input, witness: i < t.items.length ? sweepWitness(item, sigs[i]) : singleKeyWitness(fundingKey, fundSig) })) };
    if (txidOf(signed) !== txidOf(t.tx)) throw new Error("signing changed a txid");
    hex.push(txHex(signed));
  }
  return hex;
}

// ---------------------------------------------------------------------------------------------------------------
// command line

const write = (path: string, value: unknown): void =>
  writeFileSync(path, `${JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 1)}\n`, { mode: 0o600, flag: "wx" });

/** The feed's terms entry as written (network and collection root included), validated. */
function feedTermsRaw(path: string): FeedTerms {
  const report = validateFeed(JSON.parse(readFileSync(path, "utf8")) as Feed);
  if (!report.terms) throw new Error(`${path} has no terms entry`);
  return report.terms;
}

/** Writes a file whole or not at all: a temporary file in the same folder, fsynced, then renamed over the old one. */
/** Writes `text` whole or not at all, mode 0600: a 0600 temp file, fsynced, renamed, then the directory fsynced . */
function writeFileAtomic(path: string, text: string): void {
  const temp = `${path}.${process.pid}.tmp`;
  const fd = openSync(temp, "wx", 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
  fsyncDirectory(dirname(path));
}

function fsyncDirectory(dir: string): void {
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function feedTerms(path: string): SaleTerms {
  const feed = JSON.parse(readFileSync(path, "utf8")) as Feed;
  const report = validateFeed(feed);
  const terms = report.terms;
  if (!terms) throw new Error(`${path} has no terms entry`);
  return termsOf(terms);
}

/** The setup's command line (the header above). A site entry point may call it after setCollection. */
/**
 * How a site's own wrapper of this tool names itself and its terms-pinning step in the hints it prints. The defaults
 * name this repository's tools.
 */
export type SetupTool = { name?: string; pinTerms?: (feed: string, network: string) => string };

const DEFAULT_TOOL: Required<SetupTool> = {
  name: "packages/sale-engine/setup/setup.ts",
  pinTerms: (feed, network) => `packages/sale-engine/setup/pin-terms.ts --feed ${feed} --network ${network} --out pinned-terms.json`,
};

export async function runSetup(argv: string[], tool: SetupTool = {}): Promise<void> {
  const { name: toolName, pinTerms } = { ...DEFAULT_TOOL, ...tool };
  const [command, ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    options: Object.fromEntries(
      ["network", "cold-key-file", "hot-public", "revenue-address", "price-bits", "v-u", "collection-root", "out", "feed", "sale-key-file", "funding-key-file", "items", "funding", "facts", "change-address", "fee-per-kb", "workers", "cookie-file", "rpc-url", "indexer-url", "params", "bundle", "unsold-address", "bundle-sha256", "ledger", "collection"]
        .map((name): [string, { type: "string" | "boolean" }] => [name, { type: "string" }])
        .concat([["dry-run", { type: "boolean" }], ["ledger-init", { type: "boolean" }]]),
    ),
  });
  const need = (...names: string[]): void => {
    for (const name of names) if (!values[name]) throw new Error(`--${name} is required`);
  };
  const dry = Boolean(values["dry-run"]);
  const workers = values.workers ? Number(values.workers) : Math.max(1, availableParallelism() - 1);
  await init();
  if (command === "terms") {
    need("network", "cold-key-file", "hot-public", "revenue-address", "price-bits", "v-u", "collection-root", "out");
    const network = values.network as Network;
    const cold = readSecretKeyFile(values["cold-key-file"] as string);
    const K_cold = publicOf(cold);
    cold.fill(0);
    // --params alone needs no collection config: it is read only when the parameters come from it, or for its
    // uncappedReason (only a collection config can say why there is no cap; a --params file cannot).
    let parameters: SaleParameters;
    let uncappedReason: string | undefined;
    if (values.params) parameters = loadParameters(values.params as string);
    else {
      const collection = values.collection ? loadCollectionConfig(values.collection as string) : activeCollection(process.env);
      parameters = collection.parameters;
      uncappedReason = collection.uncappedReason;
    }
    const terms = saleTerms({
      network,
      K_hot: fromHex(values["hot-public"] as string, 32),
      K_cold,
      R_v: addressToScriptPubKey(values["revenue-address"] as string),
      price_bits: BigInt(values["price-bits"] as string),
      v_U: BigInt(values["v-u"] as string),
      collectionRoot: fromHex(values["collection-root"] as string, 32),
      parameters,
      uncappedReason,
    });
    const entry = feedTermsOf(terms, network, fromHex(values["collection-root"] as string, 32));
    process.stdout.write(`${JSON.stringify(entry, null, 1)}\n`);
    if (dry) return void process.stdout.write("dry run: no feed written\n");
    FeedStore.create(values.out as string, entry);
    const written = JSON.parse(readFileSync(values.out as string, "utf8")) as Feed;
    process.stdout.write(`${values.out}: terms hash ${written.entries[0].hash}\nnext: pin these terms in the site (${pinTerms(values.out as string, network)})\n`);
    return;
  }
  if (command === "facts") {
    need("network", "cookie-file", "rpc-url", "indexer-url", "items", "funding", "out");
    const { nodeRpc } = await import("../signer/rpc.ts");
    const rpc = nodeRpc(new URL(values["rpc-url"] as string), { cookieFile: values["cookie-file"] as string });
    const items = parseItems(JSON.parse(readFileSync(values.items as string, "utf8")), "items");
    const funding = JSON.parse(readFileSync(values.funding as string, "utf8")) as FundingRef[];
    const facts: FactsFile = {};
    const blockHash = (height: number) => rpc<string>("getblockhash", [height]);
    for (const outpoint of [...items.map((i) => i.outpoint), ...funding.map((f) => f.outpoint)]) {
      const { txid, vout } = outpointOf(outpoint);
      const out = await rpc<{ value: number | string; confirmations: number; scriptPubKey: { hex: string } } | null>("gettxout", [txid, vout, true]);
      const answer = await fetch(new URL(`/output/${outpoint}`, values["indexer-url"] as string));
      // The offsets of inscribed bits come from the indexer: it must be on the node's chain, at the node's tip. The
      // node's tip is read again before each comparison, so a long run is not compared with an old tip.
      const nodeTip = await rpc<number>("getblockcount");
      const stale = answer.ok ? await indexerTipProblem(indexedTipOf(answer.headers.get("x-indexed-tip")), nodeTip, blockHash) : null;
      if (stale) throw new Error(`${outpoint}: ${stale}; nothing was written`);
      const body = answer.ok ? ((await answer.json()) as IndexerOutput) : null;
      facts[outpoint] = outputFacts(out, body);
    }
    if (dry) return void process.stdout.write(`dry run: ${Object.keys(facts).length} outputs read; nothing written\n`);
    write(values.out as string, facts);
    process.stdout.write(`${values.out}: facts of ${Object.keys(facts).length} outputs; copy it to the offline computer\n`);
    return;
  }
  if (command === "migrate") {
    need("feed", "sale-key-file", "funding-key-file", "items", "funding", "facts", "change-address", "fee-per-kb", "out");
    const terms = feedTerms(values.feed as string);
    const saleSecret = readSecretKeyFile(values["sale-key-file"] as string);
    const fundingSecret = readSecretKeyFile(values["funding-key-file"] as string);
    try {
      const saleKey = publicOf(saleSecret);
      const fundingKey = publicOf(fundingSecret);
      const plan = planMigration({
        terms,
        saleKey,
        fundingKey,
        items: parseItems(JSON.parse(readFileSync(values.items as string, "utf8")), "items"),
        funding: JSON.parse(readFileSync(values.funding as string, "utf8")) as FundingRef[],
        facts: JSON.parse(readFileSync(values.facts as string, "utf8")) as FactsFile,
        changeScript: addressToScriptPubKey(values["change-address"] as string),
        feePerKb: BigInt(values["fee-per-kb"] as string),
      });
      const items = plan.transactions.reduce((n, t) => n + t.items.length, 0);
      process.stdout.write(`migration: ${plan.transactions.length} transactions, ${items} items, fee ${plan.fee} bits, largest ${Math.max(...plan.transactions.map((t) => t.size))} bytes\n`);
      if (dry) return void process.stdout.write("dry run: preflight passed; nothing signed or written\n");
      const salePool = await signerPool(saleSecret, workers);
      const fundingPool = await signerPool(fundingSecret, 1);
      try {
        const { hex, migrated } = await signMigration(plan, salePool, saleKey, fundingPool, fundingKey, terms.v_U);
        write(values.out as string, { transactions: hex, migrated });
        process.stdout.write(`${values.out}: broadcast the transactions, wait until every one is confirmed, then run cold with its "migrated" list\n`);
      } finally {
        await salePool.close();
        await fundingPool.close();
      }
    } finally {
      saleSecret.fill(0);
      fundingSecret.fill(0);
    }
    return;
  }
  if (command === "cold") {
    need("feed", "cold-key-file", "items", "out");
    const terms = feedTerms(values.feed as string);
    const parsed = JSON.parse(readFileSync(values.items as string, "utf8")) as unknown;
    const items = parseItems(Array.isArray(parsed) ? parsed : (parsed as { migrated?: unknown }).migrated, "items");
    const secret = readSecretKeyFile(values["cold-key-file"] as string);
    try {
      if (toHex(publicOf(secret)) !== toHex(terms.K_cold)) throw new Error("the cold key file is not the K_cold of the feed");
      if (dry) {
        const rate = calibrateSigningRate(workers);
        return void process.stdout.write(`dry run: ${items.length} cold signatures, about ${Math.ceil(items.length / rate / 60)} minutes with ${workers} workers; nothing signed or written\n`);
      }
      const pool = await signerPool(secret, workers);
      try {
        const signatures = await coldSignatures(terms, items, pool, (m, s) => verify(terms.K_cold, m, s));
        write(values.out as string, { signatures });
        process.stdout.write(`${values.out}: ${items.length} cold signatures, each verified; copy it to the signer's store\n`);
      } finally {
        await pool.close();
      }
    } finally {
      secret.fill(0);
    }
    return;
  }
  if (command === "sweep") {
    need("feed", "bundle", "bundle-sha256", "ledger", "cold-key-file", "funding-key-file", "unsold-address", "fee-per-kb", "out");
    // the bundle's bytes must be the ones sweep-check printed the digest of.
    const bundleBytes = readFileSync(values.bundle as string);
    const bundleSha = sha256Hex(bundleBytes);
    if (bundleSha !== String(values["bundle-sha256"]).trim().toLowerCase()) throw new Error("the bundle's sha256 is not --bundle-sha256: it was changed or is not the bundle sweep-check printed");
    const bundle = JSON.parse(bundleBytes.toString("utf8")) as SweepBundle;
    if (fileSha256(values.feed as string) !== bundle.feedSha256) throw new Error("--feed is not the feed the bundle was made from");
    const terms = feedTerms(values.feed as string);
    const ledgerPath = values.ledger as string;
    // a missing ledger is never taken as an empty one; only --ledger-init starts a new ledger.
    const init = Boolean(values["ledger-init"]);
    if (!existsSync(ledgerPath) && !init)
      throw new Error(`no sweep ledger at ${ledgerPath}: pass the ledger this computer keeps, or --ledger-init to start a new one (only on a computer that never swept this sale)`);
    if (existsSync(ledgerPath) && init) throw new Error(`${ledgerPath} already exists: --ledger-init would reset its replay protection; leave it out`);
    const ledger: SweepLedger = existsSync(ledgerPath) ? (JSON.parse(readFileSync(ledgerPath, "utf8")) as SweepLedger) : emptySweepLedger(bundle);
    const recorded = ledger.sweeps.find((s) => s.bundleSha256 === bundleSha);
    // A bundle the ledger already records may only be regenerated as the exact recorded plan (same items, inputs,
    // outputs and txids): idempotent, since the same transactions cannot spend twice. Whether --out exists plays no part.
    const resign = recorded !== undefined;
    const bound = [...bundleFeedProblems(bundle, feedTermsRaw(values.feed as string)), ...ledgerProblems(ledger, bundle, bundleSha, { resign })];
    if (resign && bound.length === 0)
      process.stdout.write("notice: this sweep was already recorded in the ledger and is being regenerated; broadcasting it again is a no-op if it already confirmed\n");
    if (bound.length > 0) throw new Error(`the sweep is refused:\n  ${bound.join("\n  ")}`);
    if (bundle.unsold.length === 0) {
      const problems = bundleProblems(bundle);
      if (problems.length > 0) throw new Error(`the sweep is refused:\n  ${problems.join("\n  ")}`);
      return void process.stdout.write("nothing unsold: every item was delivered; nothing to sweep, nothing signed or written\n");
    }
    const cold = readSecretKeyFile(values["cold-key-file"] as string);
    const fundingSecret = readSecretKeyFile(values["funding-key-file"] as string);
    try {
      if (toHex(publicOf(cold)) !== toHex(terms.K_cold)) throw new Error("the cold key file is not the K_cold of the feed");
      const fundingKey = publicOf(fundingSecret);
      const plan = planSweep({ bundle, terms, fundingKey, unsoldAddress: values["unsold-address"] as string, feePerKb: BigInt(values["fee-per-kb"] as string) });
      process.stdout.write(`sweep: ${plan.transactions.length} transactions, ${plan.ledger.length} items to ${values["unsold-address"]}, fee ${plan.fee} bits\n`);
      for (const l of plan.ledger) process.stdout.write(`  item ${l.item}  ${l.from} -> ${l.txid}:${l.vout}\n`);
      if (dry) return void process.stdout.write("dry run: preflight passed; nothing signed or written\n");
      const coldPool = await signerPool(cold, workers);
      const fundingPool = await signerPool(fundingSecret, 1);
      try {
        const transactions = await signSweep(plan, terms, coldPool, fundingPool, fundingKey, (key, m, sig) => verify(key, m, sig));
        if (resign) {
          // The recorded sweep must be the same plan: items, inputs (from), outputs (vout) and txids.
          const planned = plan.ledger.map((l) => ({ item: l.item, from: l.from, txid: l.txid, vout: l.vout, value: l.value }));
          const differs = recorded.items.length !== planned.length || planned.some((p, i) => {
            const r = recorded.items[i];
            return r.item !== p.item || r.txid !== p.txid || (r.from !== undefined && r.from !== p.from) || (r.vout !== undefined && r.vout !== p.vout) || (r.value !== undefined && r.value !== p.value);
          });
          if (differs) throw new Error("the recorded sweep of this bundle differs from the one planned now: stop and investigate");
        } else {
          // recorded durably (file and directory fsynced) before the signed output is written.
          ledger.sweeps.push({ bundleSha256: bundleSha, journal: bundle.journal, items: plan.ledger.map((l) => ({ item: l.item, from: l.from, txid: l.txid, vout: l.vout, value: l.value })) });
          writeFileAtomic(ledgerPath, `${JSON.stringify(ledger, null, 1)}\n`);
        }
        const output = { network: bundle.network, unsoldAddress: bundle.unsoldAddress.configured, fee: plan.fee.toString(), transactions, ledger: plan.ledger };
        if (resign && existsSync(values.out as string)) {
          // An existing output is kept if it is this sweep, and refused if it is anything else.
          const text = `${JSON.stringify(output, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 1)}\n`;
          if (readFileSync(values.out as string, "utf8") !== text) throw new Error(`${values.out} exists and is not this recorded sweep: stop and investigate`);
          process.stdout.write(`${values.out}: already written, identical to the regenerated sweep\n`);
        } else write(values.out as string, output);
        process.stdout.write(`${ledgerPath}: this sweep is recorded; keep the ledger on this computer\n`);
        process.stdout.write(`${values.out}: broadcast the transactions in order and wait until each is confirmed; the ledger lists every item's new outpoint\n`);
      } finally {
        await coldPool.close();
        await fundingPool.close();
      }
    } finally {
      cold.fill(0);
      fundingSecret.fill(0);
    }
    return;
  }
  throw new Error(`usage: ${toolName} terms | facts | migrate | cold | sweep [--dry-run] (see the header of packages/sale-engine/setup/setup.ts)`);
}

if (import.meta.main) {
  runSetup(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
