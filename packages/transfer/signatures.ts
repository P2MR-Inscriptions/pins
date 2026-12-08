// SPDX-License-Identifier: Apache-2.0

/**
 * P19 and P20: every signature in a PSBT is checked against the digest this code computes. `finalizeP2mrPsbt` does not
 * verify, so nothing is taken from the wallet on trust. The PQC verifier is passed in (`verify` of `@qbit-oss/pqc`, after
 * `init()`), so this module loads no WASM by itself.
 */
import {
  SIGHASH_DEFAULT,
  bytesToHex,
  decodeP2mrWitnessSignature,
  decodePsbt,
  p2mrSighash,
  psbtUnsignedTransaction,
  type Psbt,
} from "@qbit-oss/protocol";
import type { KeyCoin } from "./keys.ts";
import type { Problem } from "./types.ts";

export type Verify = (publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array) => boolean;

const FINAL_SCRIPTWITNESS = 0x08;

function readCompact(bytes: Uint8Array, at: number): [number, number] {
  const first = bytes[at];
  if (first === undefined) throw new Error("short witness");
  if (first < 0xfd) return [first, at + 1];
  if (first === 0xfd) return [bytes[at + 1] | (bytes[at + 2] << 8), at + 3];
  if (first === 0xfe) return [(bytes[at + 1] | (bytes[at + 2] << 8) | (bytes[at + 3] << 16)) + bytes[at + 4] * 0x1000000, at + 5];
  throw new Error("witness item too large");
}

/** The stack of a final script witness. */
export function witnessStack(value: Uint8Array): Uint8Array[] {
  let [count, at] = readCompact(value, 0);
  if (count > 16) throw new Error("too many witness items");
  const stack: Uint8Array[] = [];
  for (; count > 0; count -= 1) {
    let length: number;
    [length, at] = readCompact(value, at);
    if (at + length > value.length) throw new Error("short witness");
    stack.push(value.slice(at, at + length));
    at += length;
  }
  if (at !== value.length) throw new Error("trailing witness bytes");
  return stack;
}

/** Which key must sign each input. */
export type SignerPlan = { coin: KeyCoin; name: string }[];

/**
 * Checks the signatures present. With `mustSign` set to the inputs that must be signed, a missing one is a problem too.
 * Finalized inputs are checked through their witness: [signature, leaf script, control block].
 */
export function signatureProblems(psbt: Psbt, plan: SignerPlan, verify: Verify, mustSign: (index: number) => boolean): Problem[] {
  const problems: Problem[] = [];
  const tx = psbtUnsignedTransaction(psbt);
  const summary = decodePsbt(psbt);
  const spentOutputs = summary.inputs.map((input, i) => {
    if (!input.witnessUtxo) throw new Error(`input ${i} has no witness UTXO`);
    return { value: input.witnessUtxo.value, scriptPubKey: input.witnessUtxo.scriptPubKey };
  });
  summary.inputs.forEach((input, i) => {
    const { coin, name } = plan[i];
    const digest = p2mrSighash({ tx, inputIndex: i, spentOutputs, leafHash: coin.leafHash, hashType: SIGHASH_DEFAULT });
    const bad = (detail: string) => problems.push({ code: "signature", message: `Input ${i} (${name}): ${detail}.`, index: i });
    if (input.finalized) {
      const entry = psbt.inputs[i].find((kv) => kv.key.length === 1 && kv.key[0] === FINAL_SCRIPTWITNESS);
      let stack: Uint8Array[];
      try {
        stack = witnessStack(entry!.value);
      } catch (error) {
        bad(`the final witness cannot be read (${(error as Error).message})`);
        return;
      }
      if (stack.length !== 3 || bytesToHex(stack[1]) !== bytesToHex(coin.leafScript) || bytesToHex(stack[2]) !== bytesToHex(coin.controlBlock)) {
        bad("the final witness does not spend the expected leaf");
        return;
      }
      let signature;
      try {
        signature = decodeP2mrWitnessSignature(stack[0]);
      } catch {
        bad("the signature cannot be read");
        return;
      }
      if (signature.explicitHashType || signature.hashType !== SIGHASH_DEFAULT) bad("the signature names a sighash type");
      else if (!verify(coin.key, digest, signature.signature)) bad("the signature does not verify");
      return;
    }
    const sigs = input.scriptSigs;
    if (sigs.length === 0) {
      if (mustSign(i)) bad("it is not signed");
      return;
    }
    if (sigs.length !== 1) {
      bad(`it carries ${sigs.length} signatures`);
      return;
    }
    const sig = sigs[0];
    if (bytesToHex(sig.pubkey) !== bytesToHex(coin.key) || bytesToHex(sig.leafHash) !== bytesToHex(coin.leafHash)) bad(`it is signed by another key than the ${name} key`);
    else if (sig.signature.explicitHashType || sig.signature.hashType !== SIGHASH_DEFAULT) bad("the signature names a sighash type");
    else if (!verify(coin.key, digest, sig.signature.signature)) bad("the signature does not verify");
  });
  return problems;
}
