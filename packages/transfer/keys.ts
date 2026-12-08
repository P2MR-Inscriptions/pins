// SPDX-License-Identifier: Apache-2.0

/** Scripts and leaves come from the 32-byte key, as `keyCoin` of `packages/sale/unsold.ts` does. Nothing is taken on trust. */
import {
  P2MR_LEAF_VERSION_V1,
  buildControlBlock,
  bytesToHex,
  hexToBytes,
  p2mrAddressFromPubkey,
  p2mrLeafHash,
  p2mrScriptPubKey,
  singleKeyLeafScript,
} from "@qbit-oss/protocol";
import type { Network } from "./types.ts";

export type KeyCoin = { key: Uint8Array; leafScript: Uint8Array; leafHash: Uint8Array; controlBlock: Uint8Array; script: Uint8Array; scriptHex: string; address: string };

export function coinOfKey(keyHex: string, network: Network): KeyCoin {
  if (!/^[0-9a-f]{64}$/.test(keyHex)) throw new Error("a key is 64 lowercase hex characters");
  const key = hexToBytes(keyHex);
  const leafScript = singleKeyLeafScript(key);
  const leafHash = p2mrLeafHash(P2MR_LEAF_VERSION_V1, leafScript);
  const script = p2mrScriptPubKey(leafHash);
  return { key, leafScript, leafHash, controlBlock: buildControlBlock(P2MR_LEAF_VERSION_V1, []), script, scriptHex: bytesToHex(script), address: p2mrAddressFromPubkey(key, network) };
}
