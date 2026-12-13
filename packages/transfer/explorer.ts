// SPDX-License-Identifier: Apache-2.0

/**
 * Chain facts from the official Qbit explorer and its mempool API (an Esplora-style HTTP API). Browser-safe: only
 * `fetch`. The explorer serves chain facts only; it has no API for where a P2MR Inscription sits, so it cannot stand in
 * for the indexer (see `docs/transfer.md`).
 *
 * Every transaction is read as raw bytes (`/tx/:txid/hex`) and must hash to the txid asked for, which binds its inputs,
 * outputs, values and scripts. The txid does not commit to witnesses: the witness bytes (and so the envelopes decoded
 * from them) are the explorer's word. Only spend status, confirmation heights and the tip come from the JSON API.
 */
import { rawTxFor, type RawTx } from "./rawtx.ts";
import type { ChainReads } from "./reads.ts";
import { COINBASE_MATURITY } from "./shape.ts";
import type { Network, OutputFact } from "./types.ts";

/** The official explorers. Regtest has none; a caller names its own there. */
export const OFFICIAL_EXPLORERS: Partial<Record<Network, string>> = {
  mainnet: "https://mempool.qbit.org",
  testnet4: "https://mempool-testnet.qbit.org",
};

/** A tip older than this counts as "still syncing": the explorer may be behind. */
export const STALE_TIP_SECONDS = 6 * 60 * 60;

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

export type Outspend = { spent: boolean; txid?: string; vin?: number; status?: { confirmed: boolean } };

/** Raw, txid-checked transactions and spend status. */
export type ExplorerTxReads = {
  raw(txid: string): Promise<RawTx | null>;
  status(txid: string): Promise<{ confirmed: boolean; block_height?: number } | null>;
  outspend(txid: string, vout: number): Promise<Outspend>;
};

function getter(base: string, fetcher: typeof fetch) {
  const root = checkExplorerUrl(base);
  return async (path: string, as: "json" | "text"): Promise<unknown> => {
    const response = await fetcher(`${root}/api${path}`, { headers: { accept: as === "json" ? "application/json" : "text/plain" }, redirect: "error" });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`the explorer answered ${response.status} for ${path}`);
    return as === "json" ? response.json() : (await response.text()).trim();
  };
}

export function explorerTxs(base: string, fetcher: typeof fetch = fetch): ExplorerTxReads {
  const get = getter(base, fetcher);
  const cache = new Map<string, RawTx | null>();
  const txidOk = (txid: string) => {
    if (!/^[0-9a-f]{64}$/.test(txid)) throw new Error("not a txid");
  };
  return {
    raw: async (txid) => {
      txidOk(txid);
      if (cache.has(txid)) return cache.get(txid)!;
      const hex = await get(`/tx/${txid}/hex`, "text");
      const tx = hex === null ? null : rawTxFor(txid, String(hex));
      cache.set(txid, tx);
      return tx;
    },
    status: async (txid) => {
      txidOk(txid);
      const s = (await get(`/tx/${txid}/status`, "json")) as { confirmed: boolean; block_height?: number } | null;
      if (s !== null && typeof s.confirmed !== "boolean") throw new Error(`the explorer gave no status for ${txid}`);
      return s;
    },
    outspend: async (txid, vout) => {
      txidOk(txid);
      const answer = (await get(`/tx/${txid}/outspend/${vout}`, "json")) as Outspend | null;
      if (!answer || typeof answer.spent !== "boolean") throw new Error(`the explorer did not say whether ${txid}:${vout} is spent`);
      return answer;
    },
  };
}

export function explorerChain(base: string, network: Network, fetcher: typeof fetch = fetch, now: () => number = () => Date.now()): ChainReads {
  const get = getter(base, fetcher);
  const txs = explorerTxs(base, fetcher);
  const tipHeight = async () => {
    const text = String(await get("/blocks/tip/height", "text"));
    if (!/^(0|[1-9][0-9]{0,9})$/.test(text)) throw new Error("the explorer did not give a tip height");
    return Number(text);
  };
  return {
    // The explorer serves one network at a known URL. "Syncing" is observed as a stale tip.
    chain: async () => {
      const hash = String(await get("/blocks/tip/hash", "text"));
      if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error("the explorer did not give a tip hash");
      const block = (await get(`/block/${hash}`, "json")) as { timestamp?: number } | null;
      if (!block || !Number.isSafeInteger(block.timestamp)) throw new Error("the explorer did not give the tip's time");
      return { chain: network, syncing: now() / 1000 - (block.timestamp as number) > STALE_TIP_SECONDS };
    },
    tipHeight,
    blockHash: async (height) => {
      const hash = String(await get(`/block-height/${height}`, "text"));
      if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error(`the explorer has no block ${height}`);
      return hash;
    },
    output: async (outpoint): Promise<OutputFact> => {
      const [txid, voutText] = outpoint.split(":");
      const vout = Number(voutText);
      const tx = await txs.raw(txid);
      if (!tx || !tx.outputs[vout]) return { outpoint, exists: false, spent: false, mempoolSpent: false, confirmations: 0, coinbaseImmature: false };
      const status = await txs.status(txid);
      if (!status) throw new Error(`the explorer gave no status for ${txid}`);
      const spend = await txs.outspend(txid, vout);
      const tip = await tipHeight();
      const confirmations = status.confirmed && status.block_height !== undefined ? tip - status.block_height + 1 : 0;
      const coinbase = tx.inputs.length === 1 && /^0{64}$/.test(tx.inputs[0].txid) && tx.inputs[0].vout === 0xffffffff;
      return {
        outpoint,
        exists: true,
        spent: spend.spent && spend.status?.confirmed === true,
        mempoolSpent: spend.spent && spend.status?.confirmed !== true,
        ...(spend.spent && spend.status?.confirmed !== true && typeof spend.txid === "string" ? { mempoolSpender: spend.txid } : {}),
        value: tx.outputs[vout].value,
        scriptHex: Array.from(tx.outputs[vout].script, (b) => b.toString(16).padStart(2, "0")).join(""),
        confirmations,
        coinbaseImmature: coinbase && confirmations < COINBASE_MATURITY,
      };
    },
  };
}
