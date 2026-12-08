// SPDX-License-Identifier: Apache-2.0

/**
 * Attestation: proof that `verify-psbt` ran on the operator's computer.
 *
 * `verify-psbt init` creates an ed25519 key on that computer. It controls no funds and never leaves it. Its public key
 * is pinned in the server's policy (`attestationKey`). A passing `verify-psbt` prints a short verdict: the ledger head
 * it checked against and a signature over
 *
 *   "pins-transfer-attest/1" | stage | network | subject | policy digest | request digest | ledger head hash
 *
 * where the subject is the PSBT's sha256 (stage a) or the raw transaction's sha256 (stage b). The server rebuilds the
 * message from its own ledger and policy and records `verified-a` or `verified-b` only when the signature verifies.
 * The server cannot compute a verdict, and a verdict for another PSBT, request, policy or ledger does not verify.
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const ATTEST_TAG = "pins-transfer-attest/1";
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export type AttestFields = { stage: "a" | "b"; network: string; subject: string; policyDigest: string; requestDigest: string; headHash: string };

export function attestMessage(f: AttestFields): Buffer {
  for (const [name, value] of Object.entries({ subject: f.subject, policyDigest: f.policyDigest, requestDigest: f.requestDigest, headHash: f.headHash })) {
    if (!/^[0-9a-f]{64}$/.test(value)) throw new Error(`the attestation needs a 64-hex ${name}`);
  }
  return Buffer.from([ATTEST_TAG, f.stage, f.network, f.subject, f.policyDigest, f.requestDigest, f.headHash].join("|"), "utf8");
}

/** `<stage><head seq>.<base64url signature>`, e.g. `a17.Zm9v…`. */
export function makeVerdict(privateKey: KeyObject, f: AttestFields, headSeq: number): string {
  return `${f.stage}${headSeq}.${sign(null, attestMessage(f), privateKey).toString("base64url")}`;
}

export function parseVerdict(text: string): { stage: "a" | "b"; headSeq: number; signature: Buffer } {
  const m = /^([ab])(0|[1-9][0-9]{0,9})\.([A-Za-z0-9_-]{86})$/.exec(text.replace(/\s+/g, ""));
  if (!m) throw new Error("that is not a verdict from verify-psbt");
  return { stage: m[1] as "a" | "b", headSeq: Number(m[2]), signature: Buffer.from(m[3], "base64url") };
}

export function publicKeyOf(hex: string): KeyObject {
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error("the attestation key is 64 hex characters");
  return createPublicKey({ key: Buffer.concat([SPKI_PREFIX, Buffer.from(hex, "hex")]), format: "der", type: "spki" });
}

export function verdictValid(publicKeyHex: string, f: AttestFields, signature: Buffer): boolean {
  return verify(null, attestMessage(f), publicKeyOf(publicKeyHex), signature);
}

/** The operator's local configuration: the attestation key and the pinned policy digest. */
export type OperatorConfig = { privateKey: KeyObject; publicKeyHex: string; policyDigest: string; network: string };

export function initOperator(dir: string, policyDigest: string, network: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const keyFile = join(dir, "attestation.key");
  if (existsSync(keyFile)) throw new Error(`${keyFile} exists; this computer is already set up`);
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  writeFileSync(keyFile, privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600, flag: "wx" });
  const publicKeyHex = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(SPKI_PREFIX.length).toString("hex");
  writeFileSync(join(dir, "operator.json"), `${JSON.stringify({ publicKey: publicKeyHex, policyDigest, network }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  return publicKeyHex;
}

export function loadOperator(dir: string): OperatorConfig {
  const config = JSON.parse(readFileSync(join(dir, "operator.json"), "utf8")) as { publicKey: string; policyDigest: string; network: string };
  const privateKey = createPrivateKey(readFileSync(join(dir, "attestation.key")));
  return { privateKey, publicKeyHex: config.publicKey, policyDigest: config.policyDigest, network: config.network };
}
