// SPDX-License-Identifier: Apache-2.0

/**
 * What the signer reads from and sends to its node. The engine only sees this interface, so the tests run it
 * against an in-memory chain. `rpcChain` is the real one, over the loopback JSON-RPC client of the site
 * (`src/lib/sale/rpc.ts`, credentials from a cookie or conf file, never from a command line).
 */
import type { NodeRpc } from "./rpc.ts";

export type BlockTx = {
  /** Raw transaction, with witnesses. */
  hex: string;
  /** The scripts (hex) and values of the outputs it spends, in input order. Empty for a coinbase. */
  prevouts: { script: string; value: bigint }[];
};

export type Block = { height: number; hash: string; txs: BlockTx[] };

export type SendResult = { ok: true; txid: string } | { ok: false; error: string };

export interface Chain {
  tip(): Promise<number>;
  blockHash(height: number): Promise<string>;
  block(height: number): Promise<Block>;
  /** True when the output is not in the confirmed UTXO set: spent in a block, or never existed. */
  spentOnChain(txid: string, vout: number): Promise<boolean>;
  /** The unspent output's value and script (hex), or null when it is spent or never existed. */
  utxo(txid: string, vout: number): Promise<{ value: bigint; script: string } | null>;
  send(hex: string): Promise<SendResult>;
  /** Fee estimate in bits per 1,000 bytes, or null when the node has none. */
  feePerKb(): Promise<bigint | null>;
}

/** QBT amount as the node prints it (a JSON number of coins) to bits, without float drift. */
export function bitsOf(value: number | string): bigint {
  const text = typeof value === "number" ? value.toFixed(8) : value;
  const match = /^(\d+)(?:\.(\d{1,8}))?$/.exec(text);
  if (!match) throw new Error(`not an amount: ${text}`);
  return BigInt(match[1]) * 100_000_000n + BigInt((match[2] ?? "").padEnd(8, "0"));
}

type RpcBlock = {
  hash: string;
  height: number;
  tx: {
    hex: string;
    vin: { coinbase?: string; prevout?: { value: number; scriptPubKey: { hex: string } } }[];
  }[];
};

export function rpcChain(rpc: NodeRpc): Chain {
  return {
    tip: () => rpc<number>("getblockcount"),
    blockHash: (height) => rpc<string>("getblockhash", [height]),
    async block(height) {
      const hash = await rpc<string>("getblockhash", [height]);
      const block = await rpc<RpcBlock>("getblock", [hash, 3]);
      const txs = block.tx.map((tx) => {
        const prevouts: BlockTx["prevouts"] = [];
        for (const input of tx.vin) {
          if (input.coinbase !== undefined) continue;
          if (!input.prevout)
            throw new Error(
              "the node's getblock does not give the spent outputs (verbosity 3); the signer needs them",
            );
          prevouts.push({
            script: input.prevout.scriptPubKey.hex,
            value: bitsOf(input.prevout.value),
          });
        }
        return { hex: tx.hex, prevouts };
      });
      return { height: block.height, hash: block.hash, txs };
    },
    async spentOnChain(txid, vout) {
      const out = await rpc<unknown>("gettxout", [txid, vout, false]);
      return out === null;
    },
    async utxo(txid, vout) {
      const out = await rpc<{ value: number; scriptPubKey: { hex: string } } | null>("gettxout", [
        txid,
        vout,
        false,
      ]);
      return out ? { value: bitsOf(out.value), script: out.scriptPubKey.hex } : null;
    },
    async send(hex) {
      try {
        return { ok: true, txid: await rpc<string>("sendrawtransaction", [hex]) };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : "send failed" };
      }
    },
    async feePerKb() {
      try {
        const estimate = await rpc<{ feerate?: number }>("estimatesmartfee", [6]);
        return typeof estimate.feerate === "number" && estimate.feerate > 0
          ? bitsOf(estimate.feerate)
          : null;
      } catch {
        return null;
      }
    },
  };
}
