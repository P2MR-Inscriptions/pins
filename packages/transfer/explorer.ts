// SPDX-License-Identifier: Apache-2.0

/**
 * Chain facts from the official Qbit explorer and its mempool API (an Esplora-style HTTP API). Browser-safe: only
 * `fetch`. The explorer serves chain facts only; it has no API for where a P2MR Inscription sits, so it cannot stand in
 * for the indexer (see `docs/transfer.md`).
 */
import type { ChainReads } from "./reads.ts";
import type { Network, OutputFact } from "./types.ts";

/** The official explorers. Regtest has none; a caller names its own there. */
export const OFFICIAL_EXPLORERS: Partial<Record<Network, string>> = {
  mainnet: "https://mempool.qbit.org",
  testnet4: "https://mempool-testnet.qbit.org",
};

const COINBASE_MATURITY = 100;

export function checkExplorerUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("the explorer URL is not valid");
  }
  if (parsed.username || parsed.password) throw new Error("the explorer URL must not contain credentials");
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname))) {
    throw new Error("the explorer URL must be https (or http on localhost)");
  }
  return parsed.origin + parsed.pathname.replace(/\/$/, "");
}

export function explorerChain(base: string, network: Network, fetcher: typeof fetch = fetch): ChainReads {
  const root = checkExplorerUrl(base);
  const get = async (path: string, as: "json" | "text"): Promise<unknown> => {
    const response = await fetcher(`${root}/api${path}`, { headers: { accept: as === "json" ? "application/json" : "text/plain" }, redirect: "error" });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`the explorer answered ${response.status} for ${path}`);
    return as === "json" ? response.json() : (await response.text()).trim();
  };
  const tipHeight = async () => {
    const text = String(await get("/blocks/tip/height", "text"));
    if (!/^(0|[1-9][0-9]{0,9})$/.test(text)) throw new Error("the explorer did not give a tip height");
    return Number(text);
  };
  return {
    // The explorer serves one network at a known URL: the network is the one its URL belongs to.
    chain: async () => ({ chain: network, syncing: false }),
    tipHeight,
    blockHash: async (height) => {
      const hash = String(await get(`/block-height/${height}`, "text"));
      if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error(`the explorer has no block ${height}`);
      return hash;
    },
    output: async (outpoint): Promise<OutputFact> => {
      const [txid, voutText] = outpoint.split(":");
      const vout = Number(voutText);
      const tx = (await get(`/tx/${txid}`, "json")) as null | {
        vin: { is_coinbase?: boolean }[];
        vout: { value: number; scriptpubkey: string }[];
        status: { confirmed: boolean; block_height?: number };
      };
      if (!tx || !tx.vout[vout]) return { outpoint, exists: false, spent: false, mempoolSpent: false, confirmations: 0, coinbaseImmature: false };
      const spend = (await get(`/tx/${txid}/outspend/${vout}`, "json")) as { spent: boolean; status?: { confirmed: boolean } } | null;
      if (!spend || typeof spend.spent !== "boolean") throw new Error(`the explorer did not say whether ${outpoint} is spent`);
      const tip = await tipHeight();
      const confirmations = tx.status.confirmed && tx.status.block_height !== undefined ? tip - tx.status.block_height + 1 : 0;
      const value = tx.vout[vout].value;
      if (!Number.isSafeInteger(value) || value < 0) throw new Error(`the explorer gave no value for ${outpoint}`);
      return {
        outpoint,
        exists: true,
        spent: spend.spent && spend.status?.confirmed === true,
        mempoolSpent: spend.spent && spend.status?.confirmed !== true,
        value: BigInt(value),
        scriptHex: tx.vout[vout].scriptpubkey,
        confirmations,
        coinbaseImmature: tx.vin[0]?.is_coinbase === true && confirmations < COINBASE_MATURITY,
      };
    },
  };
}

/** One transaction as the explorer serves it (`/tx/:txid`). */
export type ExplorerTx = {
  txid: string;
  vin: { txid: string; vout: number; is_coinbase?: boolean; prevout: { value: number; scriptpubkey: string } | null; witness?: string[] }[];
  vout: { value: number; scriptpubkey: string }[];
  status: { confirmed: boolean; block_height?: number };
};

export type ExplorerTxReads = {
  tx(txid: string): Promise<ExplorerTx | null>;
  outspend(txid: string, vout: number): Promise<{ spent: boolean; txid?: string; vin?: number; status?: { confirmed: boolean } }>;
};

export function explorerTxs(base: string, fetcher: typeof fetch = fetch): ExplorerTxReads {
  const root = checkExplorerUrl(base);
  const get = async (path: string): Promise<unknown> => {
    const response = await fetcher(`${root}/api${path}`, { headers: { accept: "application/json" }, redirect: "error" });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`the explorer answered ${response.status} for ${path}`);
    return response.json();
  };
  return {
    tx: async (txid) => {
      if (!/^[0-9a-f]{64}$/.test(txid)) throw new Error("not a txid");
      const tx = (await get(`/tx/${txid}`)) as ExplorerTx | null;
      if (tx && tx.txid !== txid) throw new Error(`the explorer answered for another transaction than ${txid}`);
      return tx;
    },
    outspend: async (txid, vout) => {
      const answer = (await get(`/tx/${txid}/outspend/${vout}`)) as { spent: boolean } | null;
      if (!answer || typeof answer.spent !== "boolean") throw new Error(`the explorer did not say whether ${txid}:${vout} is spent`);
      return answer;
    },
  };
}
