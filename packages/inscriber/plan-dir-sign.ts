// SPDX-License-Identifier: Apache-2.0

/**
 * `sign` for a plan folder: the signing threads, and the check of each signed transaction.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { p2mrLeafHash, p2mrSighash, P2MR_LEAF_VERSION_V1, SIGHASH_DEFAULT } from "@qbit-oss/protocol";
import { verify } from "@qbit-oss/pqc";
import { parseTransaction } from "../indexer/chain.ts";
import { rawWitnessTransaction, revealWitness } from "./reveal.ts";
import { groupLeaf } from "./plan.ts";
import { asTransaction, type SignExpectations } from "./sign.ts";
import { PINS_MARKER } from "./marker.ts";
import { groupV2, type CollectionV2 } from "./collection-v2.ts";
import { nonWitnessSerialization } from "./preflight.ts";
import { buildPlanDir } from "./plan-dir-build.ts";
import { fanoutFile, manifestDifference, readPlanDir, revealFile, writeAtomic } from "./plan-dir-files.ts";
import { MANIFEST, SIGNING, bytes, hex, sha256, type PlanDir } from "./plan-dir-format.ts";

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
export function signedProblem(signed: Uint8Array, unsignedHex: string, leaf: { sha256: string; length: number } | Uint8Array, controlHex: string, spentValue: bigint, spentScriptHex: string, issuerPublic: Uint8Array): string | null {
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
