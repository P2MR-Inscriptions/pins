// SPDX-License-Identifier: Apache-2.0

/**
 * The plan of a `pins-collection/2` collection as a folder (PINS-5 §5.4, §6.1).
 *
 * A plan file holds every reveal as hex, and a signed reveal carries its items in its witness, so one file
 * for a large collection is several times the size of its items and cannot be read back as one string.
 * A plan folder holds instead:
 *
 *   plan.json             the manifest: every transaction without its witness, and the digest and the
 *                         length of each reveal leaf, never the leaf itself;
 *   tx/fanout-<k>.tx      in a signed plan, the signed fan-out k, as raw bytes;
 *   tx/reveal-<n>.tx      in a signed plan, the signed reveal n, as raw bytes.
 *
 * Every step rebuilds the reveal leaves from the collection folder one reveal at a time, and reads the
 * signed transactions one at a time, so what a step holds is the manifest and one reveal, whatever the size
 * of the collection.
 *
 * Fan-outs. Each reveal spends one output of a fan-out. When one fan-out cannot hold an output for every
 * reveal within the standard weight (about 9,200 reveals), the plan has a chain of fan-outs: each pays some
 * reveals, and its last output pays the next fan-out at the funding address. The last fan-out pays the
 * change. When one fan-out is enough, the plan has one, with the same bytes as the fan-out `buildPlan` makes
 * for the same reveals.
 */
import { createHash } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { addressToScriptPubKey, buildControlBlock, p2mrAddressFromRoot, p2mrLeafHash, p2mrScriptPubKey, p2mrSighash, P2MR_LEAF_VERSION_V1, SIGHASH_DEFAULT, type P2mrTransaction } from "@qbit-oss/protocol";
import { verify } from "@qbit-oss/pqc";
import { parseTransaction, toChainBlock } from "../indexer/chain.ts";
import { collectionView } from "../indexer/collection.ts";
import { decodeCbor } from "../indexer/cbor.ts";
import { Indexer } from "../indexer/pins.ts";
import type { Rpc } from "../indexer/follow.ts";
import { leafHashV2 } from "../protocol/merkle.mjs";
import { commitTree, rawWitnessTransaction, recoveryFor, revealWitness, POSTAGE } from "./reveal.ts";
import { assertChangeAboveDust, assertFeeRate, groupLeaf, type PlanOutput, type Utxo } from "./plan.ts";
import { asTransaction, type SignExpectations } from "./sign.ts";
import { assertMarkerForNetwork, markerHex, PINS_MARKER } from "./marker.ts";
import { assertHolder, assertPostage, assertRevealWeight, assertSeparateChange } from "./verify.ts";
import { itemAddress } from "./destination.ts";
import { revealWeight, STANDARD_WEIGHT } from "./weight.ts";
import { parseEnvelopes } from "./script.ts";
import { COLLECTION_SCHEMA_V2, groupV2, typeSummary, type CollectionV2 } from "./collection-v2.ts";
import { confirmationsOf, confirmPollMs, confirmTimeoutMs, GENESIS_DEPTH, lookup, REVEAL_PRIORITY_STEP } from "./broadcast.ts";
import { assertBroadcastNetwork, rpcChainName, type MintNetwork } from "./network.ts";
import { nonWitnessSerialization, type Check } from "./preflight.ts";

export const PLAN_DIR_FORMAT = "pins-plan-dir/1";
export const MANIFEST = "plan.json";
/** Written by `sign` while it signs, so a second run knows the folder is the signing of this plan. */
const SIGNING = "signing.json";
/** What signing adds to a fan-out: one signature, the funding leaf and a depth-0 control block. `buildPlan` uses the same bound for the fee. */
const FANOUT_WITNESS_BOUND = 3_800;

export type DirFanout = {
  txid: string;
  fee: string;
  /** The outpoint this fan-out spends: the funding output, or the last output of the fan-out before it. */
  spentTxid: string;
  spentVout: number;
  spentValue: string;
  spentScript: string;
  leaf: string;
  control: string;
  /** Without its witness. */
  raw: string;
  /** The reveals it pays, from `firstReveal`, one output each, in order. */
  firstReveal: number;
  revealCount: number;
  /** In a signed plan, the SHA-256 of `tx/fanout-<k>.tx`. */
  signedSha256?: string;
};

export type DirReveal = {
  name: string;
  txid: string;
  weight: number;
  fee: string;
  commitValue: string;
  commitAddress: string;
  /** The reveal leaf is not stored: its SHA-256 and its length are, and every step rebuilds it from the folder. */
  leafSha256: string;
  leafLength: number;
  control: string;
  spentScript: string;
  /** Without its witness. */
  raw: string;
  outputs: PlanOutput[];
  fanout: number;
  vout: number;
  /** In a signed plan, the SHA-256 of `tx/reveal-<n>.tx`. */
  signedSha256?: string;
};

export type PlanDir = {
  format: typeof PLAN_DIR_FORMAT;
  version: 1;
  network: MintNetwork;
  feeRate: number;
  issuerPublic: string;
  recoveryPublic: string;
  creator: string;
  sale: string;
  noSale: true;
  holder?: string;
  change: string;
  marker: string;
  root: string;
  schema: typeof COLLECTION_SCHEMA_V2;
  first: number;
  supply: number;
  funding: { txid: string; vout: number; value: string; script: string };
  fanouts: DirFanout[];
  reveals: DirReveal[];
  signed: boolean;
};

export type PlanDirInput = {
  network: MintNetwork;
  feeRate: number;
  issuerPublic: Uint8Array;
  recoveryPublic: Uint8Array;
  creator: string;
  holder?: string;
  change: string;
  utxo: Utxo;
  collection: CollectionV2;
};

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const bytes = (value: string): Uint8Array => Uint8Array.from(Buffer.from(value, "hex"));
const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
const internalTxid = (display: string): Uint8Array => Uint8Array.from(Buffer.from(display, "hex").reverse());
const feeFor = (size: number, rate: number): bigint => BigInt(Math.ceil(size * rate));
const varintLength = (n: number): number => (n < 0xfd ? 1 : n <= 0xffff ? 3 : n <= 0xffffffff ? 5 : 9);

function txidOf(raw: Uint8Array): string {
  return Buffer.from(createHash("sha256").update(createHash("sha256").update(raw).digest()).digest()).reverse().toString("hex");
}

/** The txid of a raw transaction, with or without its witness: the hash of its serialization without witness, read from the bytes. */
export function txidOfRaw(raw: Uint8Array): string {
  return txidOf(nonWitnessSerialization(raw));
}

// ---------------------------------------------------------------- plan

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

/** What the plan spends from the funding output: every fan-out fee and every commit output. */
export function requiredBitsDir(plan: Pick<PlanDir, "fanouts" | "reveals">): bigint {
  return plan.reveals.reduce((sum, reveal) => sum + BigInt(reveal.commitValue), 0n) + plan.fanouts.reduce((sum, fanout) => sum + BigInt(fanout.fee), 0n);
}

/** The fields of a manifest that do not depend on signing. */
function unsignedView(plan: PlanDir): PlanDir {
  return {
    ...plan,
    signed: false,
    fanouts: plan.fanouts.map(({ signedSha256: _s, ...fanout }) => fanout),
    reveals: plan.reveals.map(({ signedSha256: _s, ...reveal }) => reveal),
  };
}

/** The first place two manifests differ, for a message, or null when they are the same. */
export function manifestDifference(left: PlanDir, right: PlanDir): string | null {
  const a = unsignedView(left);
  const b = unsignedView(right);
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof PlanDir>) {
    if (key === "fanouts" || key === "reveals") continue;
    if (JSON.stringify(a[key]) !== JSON.stringify(b[key])) return key;
  }
  for (const key of ["fanouts", "reveals"] as const) {
    if (a[key].length !== b[key].length) return `${key}: ${a[key].length}, not ${b[key].length}`;
    for (let index = 0; index < a[key].length; index++) {
      const x = a[key][index] as Record<string, unknown>;
      const y = b[key][index] as Record<string, unknown>;
      for (const field of new Set([...Object.keys(x), ...Object.keys(y)])) {
        if (JSON.stringify(x[field]) !== JSON.stringify(y[field])) return `${key === "fanouts" ? "fan-out" : "reveal"} ${index} ${field}`;
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------- files

/** Write a file whole or not at all: a temporary file, flushed, then renamed over the name. */
export function writeAtomic(path: string, data: Uint8Array | string): void {
  const temp = `${path}.tmp`;
  const fd = openSync(temp, "w");
  try {
    const buffer = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
    let offset = 0;
    while (offset < buffer.length) offset += writeSync(fd, buffer, offset);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
}

export const fanoutFile = (dir: string, index: number): string => join(dir, "tx", `fanout-${String(index).padStart(4, "0")}.tx`);
export const revealFile = (dir: string, index: number): string => join(dir, "tx", `reveal-${String(index).padStart(5, "0")}.tx`);

/** Write the manifest of an unsigned plan into a new or empty folder. */
export function writePlanDir(dir: string, plan: PlanDir): void {
  if (existsSync(dir)) {
    if (readdirSync(dir).length > 0) throw new Error(`${dir} is not empty: a plan is written into a new or empty folder`);
  } else {
    mkdirSync(dir, { recursive: true });
  }
  writeAtomic(join(dir, MANIFEST), `${JSON.stringify(plan)}\n`);
}

/** The manifest of a plan folder. Refuses a path that is a plan file, or a folder that is not a plan. */
export function readPlanDir(dir: string): PlanDir {
  const path = join(dir, MANIFEST);
  if (!existsSync(path)) throw new Error(`${dir} is not a plan folder: it has no ${MANIFEST}`);
  const plan = JSON.parse(readFileSync(path, "utf8")) as PlanDir;
  if (plan.format !== PLAN_DIR_FORMAT) throw new Error(`${path} is not a ${PLAN_DIR_FORMAT} manifest`);
  if (!Array.isArray(plan.fanouts) || !Array.isArray(plan.reveals) || plan.fanouts.length === 0 || plan.reveals.length === 0) throw new Error(`${path} has no fan-out or no reveal`);
  return plan;
}

/** A signed transaction of a signed plan folder, read now and checked against the digest in the manifest. */
export function readSigned(dir: string, kind: "fanout" | "reveal", index: number, expectedSha256: string | undefined): Uint8Array {
  const path = kind === "fanout" ? fanoutFile(dir, index) : revealFile(dir, index);
  if (!existsSync(path)) throw new Error(`${path} is missing`);
  const raw = new Uint8Array(readFileSync(path));
  if (expectedSha256 === undefined || sha256(raw) !== expectedSha256) throw new Error(`${path} is not the file the signed manifest names`);
  return raw;
}

// ---------------------------------------------------------------- sign

/** The sighash of input 0 of an unsigned transaction. */
function digestOf(raw: Uint8Array, leaf: Uint8Array, spentValue: bigint, spentScript: Uint8Array): Uint8Array {
  return p2mrSighash({
    tx: asTransaction(raw),
    inputIndex: 0,
    spentOutputs: [{ value: spentValue, scriptPubKey: spentScript }],
    leafHash: p2mrLeafHash(P2MR_LEAF_VERSION_V1, leaf),
    hashType: SIGHASH_DEFAULT,
  });
}

/**
 * Whether a signed transaction is the one the manifest plans: the same transaction without witness, a witness
 * of the planned leaf and control block, and a signature of the issuer key over its sighash. Returns the
 * problem, or null.
 */
function signedProblem(signed: Uint8Array, unsignedHex: string, leaf: { sha256: string; length: number } | Uint8Array, controlHex: string, spentValue: bigint, spentScriptHex: string, issuerPublic: Uint8Array): string | null {
  let parsed: ReturnType<typeof parseTransaction>;
  try {
    parsed = parseTransaction(signed);
  } catch (error) {
    return error instanceof Error ? error.message : "it does not parse";
  }
  const unsigned = bytes(unsignedHex);
  if (Buffer.compare(nonWitnessSerialization(signed), nonWitnessSerialization(unsigned)) !== 0) return "it is not the planned transaction";
  const witness = parsed.inputs[0]?.witness ?? [];
  if (parsed.inputs.length !== 1 || witness.length !== 3) return "its witness is not a signature, a leaf and a control block";
  const [signature, script, control] = witness;
  const leafOk = leaf instanceof Uint8Array ? Buffer.compare(script, leaf) === 0 : script.length === leaf.length && sha256(script) === leaf.sha256;
  if (!leafOk) return "its leaf is not the planned leaf";
  if (hex(control) !== controlHex) return "its control block is not the planned one";
  try {
    if (!verify(issuerPublic, digestOf(unsigned, script, spentValue, bytes(spentScriptHex)), signature)) return "its signature does not verify with the issuer key";
  } catch (error) {
    return `its signature cannot be checked: ${error instanceof Error ? error.message : "verify failed"}`;
  }
  return null;
}

/** A small pool of worker threads that sign digests with one secret key. A signature takes about a second. */
export class SignerPool {
  private readonly workers: Worker[] = [];
  private readonly idle: Worker[] = [];
  private readonly waiting: { digest: Uint8Array; resolve: (signature: Uint8Array) => void; reject: (error: Error) => void }[] = [];
  private readonly pending = new Map<Worker, { resolve: (signature: Uint8Array) => void; reject: (error: Error) => void }>();
  private closing = false;
  private failed: Error | null = null;

  constructor(secret: Uint8Array, size: number, script: URL = new URL("./sign-worker.ts", import.meta.url)) {
    for (let index = 0; index < size; index++) {
      const worker = new Worker(script, { workerData: { secret } });
      worker.on("message", (message: { signature?: Uint8Array; error?: string }) => {
        const job = this.pending.get(worker);
        this.pending.delete(worker);
        if (job) {
          if (message.signature) job.resolve(new Uint8Array(message.signature));
          else job.reject(new Error(message.error ?? "a signing worker failed"));
        }
        this.next(worker);
      });
      worker.on("error", (error) => {
        this.pending.get(worker)?.reject(error);
        this.pending.delete(worker);
      });
      // A thread that stops (a crash, an exit, out of memory) never answers. Fail its digest, every digest still
      // waiting, and every later one, so the run ends with an error instead of waiting forever.
      worker.on("exit", (code) => {
        if (this.closing) return;
        this.failed ??= new Error(`a signing thread stopped (exit code ${code}) before it returned a signature; nothing more is signed. Run sign again: it keeps the files already signed`);
        this.pending.get(worker)?.reject(this.failed);
        this.pending.delete(worker);
        for (const job of this.waiting.splice(0)) job.reject(this.failed);
      });
      this.workers.push(worker);
      this.idle.push(worker);
    }
  }

  private next(worker: Worker): void {
    const job = this.waiting.shift();
    if (!job) {
      this.idle.push(worker);
      return;
    }
    this.pending.set(worker, job);
    worker.postMessage({ digest: job.digest });
  }

  sign(digest: Uint8Array): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
      if (this.failed) {
        reject(this.failed);
        return;
      }
      this.waiting.push({ digest, resolve, reject });
      const worker = this.idle.shift();
      if (worker) this.next(worker);
    });
  }

  async close(): Promise<void> {
    this.closing = true;
    await Promise.all(this.workers.map((worker) => worker.terminate()));
  }
}

export type SignDirOptions = {
  /** The keyfile's issuer key. */
  issuerSecret: Uint8Array;
  issuerPublic: string;
  recoveryPublic: string;
  expected: SignExpectations;
  /** How many reveals are signed at once, each in its own thread. Defaults to the processors less one. */
  jobs?: number;
  log?: (line: string) => void;
};

/**
 * Sign a plan folder into `outDir`, one transaction at a time. The manifest is first rebuilt from the
 * folder, the keyfile and the funding, and must be the same, field by field. Each signed transaction is
 * written whole, then the signed manifest last: a folder without it is not a signed plan, and broadcast
 * refuses it. A second run into the same folder keeps every transaction already signed and checked,
 * and signs the rest. A file that is not what the plan signs stops the run.
 */
export async function signPlanDir(planDir: string, outDir: string | undefined, collection: CollectionV2, options: SignDirOptions): Promise<{ plan: PlanDir; signed: number; kept: number }> {
  const log = options.log ?? (() => {});
  const plan = readPlanDir(planDir);
  if (plan.signed !== false) throw new Error(`${planDir} is a signed plan; sign takes the unsigned plan`);
  if (plan.issuerPublic !== options.issuerPublic) throw new Error("keyfile does not match the plan");
  const { expected } = options;
  if (plan.funding.txid !== expected.fundingTxid || plan.funding.vout !== expected.fundingVout) throw new Error("the plan does not spend the funding output of --utxo");
  if (plan.creator !== expected.creator) throw new Error("the plan's creator is not --creator");
  if (plan.change !== expected.change) throw new Error("the plan's change is not --change");
  if ((plan.holder ?? null) !== (expected.holder ?? null)) throw new Error("the plan's holder is not --holder");
  if (plan.root !== collection.profile.root) throw new Error("the plan's root is not the profile's root");
  // Every byte of the manifest, rebuilt: the leaves from the folder, the keys from the keyfile.
  const rebuilt = buildPlanDir({
    network: plan.network,
    feeRate: plan.feeRate,
    issuerPublic: bytes(options.issuerPublic),
    recoveryPublic: bytes(options.recoveryPublic),
    creator: expected.creator,
    holder: expected.holder ?? undefined,
    change: expected.change,
    utxo: { txid: plan.funding.txid, vout: plan.funding.vout, value: BigInt(plan.funding.value), script: bytes(plan.funding.script) },
    collection,
  });
  const difference = manifestDifference(plan, rebuilt);
  if (difference !== null) throw new Error(`the plan is not what the folder, the keyfile and the funding make: ${difference} differs. Nothing was signed`);
  // A dry run stops here: the plan is checked, nothing is signed or written.
  if (outDir === undefined) return { plan, signed: 0, kept: 0 };
  const planSha = sha256(readFileSync(join(planDir, MANIFEST)));
  prepareOutDir(outDir, planSha);
  const issuer = bytes(options.issuerPublic);
  const signedFanouts: string[] = [];
  const signedReveals: string[] = new Array(plan.reveals.length);
  let kept = 0;
  let signedNow = 0;
  const jobs = Math.max(1, Math.min(options.jobs ?? Math.max(1, availableParallelism() - 1), 64));
  const pool = new SignerPool(options.issuerSecret, jobs);
  try {
    const sign = async (path: string, unsignedHex: string, leaf: Uint8Array, controlHex: string, spentValue: bigint, spentScriptHex: string): Promise<string> => {
      if (existsSync(path)) {
        const existing = new Uint8Array(readFileSync(path));
        const problem = signedProblem(existing, unsignedHex, leaf, controlHex, spentValue, spentScriptHex, issuer);
        if (problem !== null) throw new Error(`${path} is in the way: ${problem}. Remove it, or sign into a new folder`);
        kept += 1;
        return sha256(existing);
      }
      const unsigned = bytes(unsignedHex);
      const signature = await pool.sign(digestOf(unsigned, leaf, spentValue, bytes(spentScriptHex)));
      const raw = rawWitnessTransaction(asTransaction(unsigned), [revealWitness(signature, leaf, bytes(controlHex))]);
      const problem = signedProblem(raw, unsignedHex, leaf, controlHex, spentValue, spentScriptHex, issuer);
      if (problem !== null) throw new Error(`signing ${path} failed: ${problem}`);
      writeAtomic(path, raw);
      signedNow += 1;
      return sha256(raw);
    };
    for (let k = 0; k < plan.fanouts.length; k++) {
      const fanout = plan.fanouts[k];
      signedFanouts.push(await sign(fanoutFile(outDir, k), fanout.raw, bytes(fanout.leaf), fanout.control, BigInt(fanout.spentValue), fanout.spentScript));
    }
    // Reveals: the leaf of each is rebuilt from the folder, and at most a few reveals per thread are in flight.
    const inFlight = new Set<Promise<void>>();
    for (let index = 0; index < plan.reveals.length; index++) {
      const reveal = plan.reveals[index];
      const leaf = groupLeaf(issuer, groupV2(collection, plan.issuerPublic, index), PINS_MARKER);
      if (sha256(leaf) !== reveal.leafSha256) throw new Error(`${reveal.name}: the folder changed since the plan was checked`);
      const job: Promise<void> = sign(revealFile(outDir, index), reveal.raw, leaf, reveal.control, BigInt(reveal.commitValue), reveal.spentScript).then((digest) => {
        signedReveals[index] = digest;
        if ((index + 1) % 500 === 0) log(`signed ${index + 1} of ${plan.reveals.length} reveals`);
      });
      inFlight.add(job);
      job.then(() => inFlight.delete(job), () => {});
      if (inFlight.size >= jobs * 2) await Promise.race(inFlight);
    }
    await Promise.all(inFlight);
  } finally {
    await pool.close();
  }
  const signedPlan: PlanDir = {
    ...plan,
    signed: true,
    fanouts: plan.fanouts.map((fanout, k) => ({ ...fanout, signedSha256: signedFanouts[k] })),
    reveals: plan.reveals.map((reveal, index) => ({ ...reveal, signedSha256: signedReveals[index] })),
  };
  writeAtomic(join(outDir, MANIFEST), `${JSON.stringify(signedPlan)}\n`);
  rmSync(join(outDir, SIGNING), { force: true });
  return { plan: signedPlan, signed: signedNow, kept };
}

/** A new or empty folder, or the unfinished signing of this same plan. */
function prepareOutDir(outDir: string, planSha: string): void {
  const marker = join(outDir, SIGNING);
  if (existsSync(join(outDir, MANIFEST))) throw new Error(`${outDir} already holds a plan; sign into a new folder`);
  if (existsSync(outDir) && readdirSync(outDir).length > 0) {
    if (!existsSync(marker)) throw new Error(`${outDir} is not empty and is not the signing of this plan`);
    const record = JSON.parse(readFileSync(marker, "utf8")) as { plan?: string };
    if (record.plan !== planSha) throw new Error(`${outDir} is the signing of another plan`);
  } else {
    mkdirSync(outDir, { recursive: true });
    writeAtomic(marker, `${JSON.stringify({ plan: planSha })}\n`);
  }
  mkdirSync(join(outDir, "tx"), { recursive: true });
  // A temporary file is what a stopped run leaves; the file it was for is signed again.
  for (const name of readdirSync(join(outDir, "tx"))) if (name.endsWith(".tmp")) rmSync(join(outDir, "tx", name));
}

// ---------------------------------------------------------------- checks

/** Every transaction of a plan in the order broadcast sends it: each fan-out, then the reveals it pays. */
export function* broadcastOrder(plan: Pick<PlanDir, "fanouts">): Generator<{ kind: "fanout" | "reveal"; index: number }> {
  for (let k = 0; k < plan.fanouts.length; k++) {
    yield { kind: "fanout", index: k };
    for (let index = plan.fanouts[k].firstReveal; index < plan.fanouts[k].firstReveal + plan.fanouts[k].revealCount; index++) yield { kind: "reveal", index };
  }
}

/**
 * The fan-outs and the reveals within the standard weight, and the fan-outs chained in order, each reveal on
 * its own output. The descendant limit does not apply: broadcast sends a reveal only once its fan-out is
 * confirmed, and a fan-out only once the fan-out it spends is.
 */
export function weightChecksDir(plan: PlanDir, signedSize: (k: number) => number): Check[] {
  const heavy = plan.reveals.filter((reveal) => reveal.weight > STANDARD_WEIGHT);
  const problems: string[] = [];
  let next = 0;
  plan.fanouts.forEach((fanout, k) => {
    const size = signedSize(k);
    if (size > STANDARD_WEIGHT) problems.push(`fan-out ${k} ${size}`);
    if (fanout.firstReveal !== next) problems.push(`fan-out ${k} pays from reveal ${fanout.firstReveal}, not ${next}`);
    if (k > 0 && (fanout.spentTxid !== plan.fanouts[k - 1].txid || fanout.spentVout !== plan.fanouts[k - 1].revealCount)) problems.push(`fan-out ${k} does not spend the last output of fan-out ${k - 1}`);
    next = fanout.firstReveal + fanout.revealCount;
    for (let index = fanout.firstReveal; index < next; index++) {
      const reveal = plan.reveals[index];
      if (!reveal || reveal.fanout !== k || reveal.vout !== index - fanout.firstReveal) problems.push(`reveal ${index} is not output ${index - fanout.firstReveal} of fan-out ${k}`);
    }
  });
  if (next !== plan.reveals.length) problems.push(`the fan-outs pay ${next} reveals, not ${plan.reveals.length}`);
  return [
    { name: "reveal weight", pass: heavy.length === 0, detail: heavy.length === 0 ? `${plan.reveals.length} reveals at or under ${STANDARD_WEIGHT} bytes` : heavy.slice(0, 5).map((reveal) => `${reveal.name} ${reveal.weight}`).join(", ") },
    { name: "fan-outs", pass: problems.length === 0, detail: problems.length === 0 ? `${plan.fanouts.length} fan-out${plan.fanouts.length === 1 ? "" : "s"}, each at or under ${STANDARD_WEIGHT} bytes, chained in order, one output per reveal` : problems.slice(0, 5).join(", ") },
  ];
}

/** Reads every item envelope as an indexer reads it (PINS-5 §9.1), one reveal leaf at a time. */
export function readBackV2(collection: CollectionV2): { reveal: (name: string, leaf: Uint8Array) => void; check: () => Check } {
  const problems: string[] = [];
  let items = 0;
  const { first, supply, namePrefix } = collection.profile;
  return {
    reveal(name, leaf) {
      for (const envelope of parseEnvelopes(leaf)) {
        const types = envelope.fields.filter((field) => field.tag === 1);
        const meta = envelope.fields.filter((field) => field.tag === 5);
        let itemName: unknown;
        try {
          itemName = meta.length === 1 ? (decodeCbor(meta[0].value) as { meta?: { name?: unknown } } | null)?.meta?.name : undefined;
        } catch (error) {
          problems.push(`${name}: an item has metadata that is not valid CBOR (${error instanceof Error ? error.message : "unreadable"})`);
          continue;
        }
        const number = typeof itemName === "string" && itemName.startsWith(namePrefix) ? Number(itemName.slice(namePrefix.length)) : NaN;
        if (types.length !== 1 || types[0].value.length === 0) problems.push(`${name}: an item has field 1 ${types.length} times`);
        else if (envelope.fields.some((field) => field.tag === 9 || field.tag === 11)) problems.push(`${name}: an item carries content_encoding or delegate`);
        else if (!Number.isSafeInteger(number) || number < first || number >= first + supply) problems.push(`${name}: an item is named ${String(itemName)}`);
        else if (Buffer.compare(leafHashV2(number, types[0].value, envelope.body, meta[0].value), Buffer.from(collection.leaves[number - first])) !== 0) problems.push(`item ${number}: what is written is not its leaf`);
        else items += 1;
      }
    },
    check() {
      if (items !== supply && problems.length === 0) problems.push(`${items} items read back, not ${supply}`);
      return {
        name: "collection content",
        pass: problems.length === 0,
        detail: problems.length === 0 ? `${items} items rebuilt from the folder and read back (${typeSummary(collection.items)})` : problems.slice(0, 5).join("; "),
      };
    },
  };
}

export type ReplayTx = { kind: "fanout" | "reveal"; index: number; txid: string; raw: Uint8Array; leaf: Uint8Array; control: Uint8Array };

/**
 * The plan run, offline, through the reference indexer: one block of a private chain per transaction, in
 * broadcast order, then the collection view of the genesis with the `pins-collection/2` schema. Every piece
 * must be authentic, with the content type of its file. The bodies of the items are dropped after each block
 * (the view checks an item by the digest of its body); the genesis bodies stay, since the view reads the
 * leaf list. An unsigned transaction gets a placeholder signature: the indexer reads the leaf, not the signature.
 */
export async function indexerReplayV2(plan: PlanDir, collection: CollectionV2, txs: Iterable<ReplayTx>): Promise<Check> {
  try {
    const genesisTxid = plan.reveals[0].txid;
    const genesisId = `${genesisTxid}i0`;
    const indexer = new Indexer(plan.network, { schema: COLLECTION_SCHEMA_V2, genesisId });
    // The values of the outputs this plan spends: the funding output, then the fan-out outputs as they are made.
    const values = new Map<string, bigint>([[`${plan.funding.txid}:${plan.funding.vout}`, BigInt(plan.funding.value)]]);
    let height = 1200;
    for (const tx of txs) {
      const parsed = parseTransaction(tx.raw);
      const signedWitness = parsed.inputs[0]?.witness.length === 3;
      const rpcTx = {
        txid: tx.txid,
        hex: hex(tx.raw),
        vin: parsed.inputs.map((input) => ({ txid: input.prevTxid, vout: input.prevVout, txinwitness: signedWitness ? undefined : ["00".repeat(64), hex(tx.leaf), hex(tx.control)] })),
        vout: parsed.outputs.map((output) => ({ scriptPubKey: { hex: hex(output.script) } })),
      };
      const block = toChainBlock({ hash: height.toString(16).padStart(64, "0"), height, tx: [rpcTx] } as never, (txid, vout) => values.get(`${txid}:${vout}`), plan.network, () => true);
      block.txs.unshift({ txid: (height + 1).toString(16).padStart(64, "e"), inputs: [{ coinbase: true, value: 0n }], outputs: [{ value: block.subsidy, script: Uint8Array.from([0x52, 0x20, ...new Uint8Array(32).fill(7)]) }] });
      // The indexer keeps the output scripts (an owner's location) and the metadata of what it reads. Both are
      // views into the transaction bytes, so copies are given and kept, and the bytes of each reveal can be freed.
      for (const chainTx of block.txs) for (const output of chainTx.outputs) output.script = Uint8Array.from(output.script);
      indexer.applyBlock(block);
      if (tx.kind === "fanout") parsed.outputs.forEach((output, vout) => values.set(`${tx.txid}:${vout}`, output.value));
      else if (tx.txid !== genesisTxid) {
        for (let n = 0; n < parsed.outputs.length; n++) {
          const id = `${tx.txid}i${n}`;
          indexer.releaseBody(id);
          const item = indexer.get(id);
          if (item?.metadata) item.metadata = Uint8Array.from(item.metadata);
        }
      }
      height += 1;
    }
    const view = await collectionView(indexer, { tipHeight: height, blockHash: () => null });
    const pieces = view.pieces ?? [];
    const authentic = pieces.filter((piece) => piece.authentic);
    const typesMatch = authentic.every((piece) => piece.contentType === collection.items[piece.number - collection.profile.first]?.contentType);
    const pass = view.status === "present" && view.genesisId === genesisId && view.schema === COLLECTION_SCHEMA_V2 && view.root === collection.root
      && view.leafListId === `${genesisTxid}i1` && authentic.length === collection.profile.supply && typesMatch;
    return {
      name: "reference indexer",
      pass,
      detail: pass ? `${authentic.length} of ${collection.profile.supply} items authentic under genesis ${genesisId}` : `status ${view.status}, ${authentic.length} of ${collection.profile.supply} authentic${typesMatch ? "" : ", content types differ"}`,
    };
  } catch (error) {
    return { name: "reference indexer", pass: false, detail: error instanceof Error ? error.message : "the offline indexer run failed" };
  }
}

/** The transactions of an unsigned plan for the replay, each reveal leaf rebuilt from the folder now. */
export function* unsignedReplay(plan: PlanDir, collection: CollectionV2): Generator<ReplayTx> {
  const issuer = bytes(plan.issuerPublic);
  for (const { kind, index } of broadcastOrder(plan)) {
    if (kind === "fanout") {
      const fanout = plan.fanouts[index];
      yield { kind, index, txid: fanout.txid, raw: bytes(fanout.raw), leaf: bytes(fanout.leaf), control: bytes(fanout.control) };
    } else {
      const reveal = plan.reveals[index];
      const leaf = groupLeaf(issuer, groupV2(collection, plan.issuerPublic, index), PINS_MARKER);
      if (sha256(leaf) !== reveal.leafSha256) throw new Error(`${reveal.name}: the folder changed while the plan was checked`);
      yield { kind, index, txid: reveal.txid, raw: bytes(reveal.raw), leaf, control: bytes(reveal.control) };
    }
  }
}

/**
 * The signed transactions of a signed plan folder, in broadcast order, each read now and checked: its file
 * digest is the manifest's, it is the planned transaction, its leaf and control block are the planned ones,
 * and its signature verifies. `problems` collects what is wrong; a transaction with a problem is not yielded.
 */
export function* signedReplay(dir: string, plan: PlanDir, problems: string[]): Generator<ReplayTx> {
  const issuer = bytes(plan.issuerPublic);
  for (const { kind, index } of broadcastOrder(plan)) {
    const entry = kind === "fanout" ? plan.fanouts[index] : plan.reveals[index];
    let raw: Uint8Array;
    try {
      raw = readSigned(dir, kind, index, entry.signedSha256);
    } catch (error) {
      problems.push(error instanceof Error ? error.message : `${kind} ${index} unreadable`);
      continue;
    }
    const fanout = kind === "fanout" ? plan.fanouts[index] : undefined;
    const reveal = kind === "reveal" ? plan.reveals[index] : undefined;
    const leafWant = fanout ? bytes(fanout.leaf) : { sha256: (reveal as DirReveal).leafSha256, length: (reveal as DirReveal).leafLength };
    const spentValue = BigInt(fanout ? fanout.spentValue : (reveal as DirReveal).commitValue);
    const problem = signedProblem(raw, entry.raw, leafWant, entry.control, spentValue, fanout ? fanout.spentScript : (reveal as DirReveal).spentScript, issuer);
    if (problem !== null) {
      problems.push(`${kind} ${index}: ${problem}`);
      continue;
    }
    const witness = parseTransaction(raw).inputs[0].witness;
    yield { kind, index, txid: entry.txid, raw, leaf: witness[1], control: witness[2] };
  }
}

// ---------------------------------------------------------------- broadcast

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
 *      soon as its fan-out is confirmed; a fan-out is sent as soon as the one before it is confirmed.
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
    if (confirmed.size === ours.size) break;
    const deepening = confirmed.has(genesis) && !genesisDeep;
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
