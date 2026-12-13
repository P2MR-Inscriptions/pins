// SPDX-License-Identifier: Apache-2.0

/**
 * Chain facts from the server's own node over RPC. Credentials come only from the environment
 * (QBIT_RPC_USER and QBIT_RPC_PASSWORD), a cookie file, or the node's configuration file: never from an argument.
 */
import { COINBASE_MATURITY } from "../shape.ts";
import { readFileSync } from "node:fs";
import { checkLogin, cookieFileIn, httpRpc, type Rpc, type RpcAuth } from "../../indexer/rpc.ts";
import type { ChainReads } from "../reads.ts";
import type { Network, OutputFact } from "../types.ts";

/**
 * Every node method the transfer engine calls, and nothing else: a deployment can give the engine a login whose
 * `rpcwhitelist` has exactly these (plus whatever else the same login is used for). The engine reads the tip from
 * `getblockchaininfo`, whether a transaction is in the mempool from a verbose `getrawtransaction` without a block
 * hash, and a block's place in the best chain from `getblockhash`; it never needs `getblockcount`, `getmempoolentry`
 * or `getblockheader`. A test scans the engine's sources against this list.
 */
export const ENGINE_NODE_METHODS = ["getblockchaininfo", "getblockhash", "getrawtransaction", "gettxout", "gettxspendingprevout", "testmempoolaccept", "sendrawtransaction"] as const;

/** The best chain's height, from `getblockchaininfo` (one of the methods above). */
export async function tipOf(rpc: Rpc): Promise<number> {
  const info = await rpc.call<{ blocks?: unknown }>("getblockchaininfo");
  if (typeof info?.blocks !== "number" || !Number.isSafeInteger(info.blocks) || info.blocks < 0) throw new Error("getblockchaininfo gave no height");
  return info.blocks;
}

/** Flags that would carry a credential: any rpc flag naming a user, password, auth or a cookie value (a cookie file path is fine). */
const CREDENTIAL_FLAG = /^-*rpc[-_]?(.*[-_])?(user(name)?|pass(word)?|auth|login|secret|cookie|token)$/i;

/** Refuse credentials given as arguments, including a user and password inside the RPC URL. */
export function refuseCredentialFlags(flag: Record<string, unknown>): void {
  for (const name of Object.keys(flag)) if (CREDENTIAL_FLAG.test(name)) throw new Error(`--${name} is refused: RPC credentials are never taken on the command line; use QBIT_RPC_USER and QBIT_RPC_PASSWORD, --rpc-cookie-file, --rpc-datadir or --rpc-conf`);
  for (const [name, value] of Object.entries(flag)) {
    if (typeof value === "string" && /^[a-z][a-z0-9+.-]*:\/\/[^/@]*@/i.test(value)) throw new Error(`--${name} is refused: a URL with a user or password in it; RPC credentials are never taken on the command line`);
  }
}

/** `rpcuser` and `rpcpassword` from a node configuration file (the last value wins, as the node reads it). */
export function loginFromConf(path: string): { user: string; password: string } {
  let user: string | undefined;
  let password: string | undefined;
  for (const raw of readFileSync(path, "utf8").split("\n")) {
    const line = raw.trim();
    if (line.startsWith("#") || !line.includes("=")) continue;
    const at = line.indexOf("=");
    const key = line.slice(0, at).trim();
    const value = line.slice(at + 1).trim();
    if (key === "rpcuser") user = value;
    if (key === "rpcpassword") password = value;
  }
  if (!user || !password) throw new Error(`${path} has no rpcuser and rpcpassword`);
  checkLogin(user, password);
  return { user, password };
}

export function rpcAuth(flag: Record<string, string | boolean | undefined>, network: Network, env: Record<string, string | undefined> = process.env): RpcAuth {
  refuseCredentialFlags(flag);
  const str = (name: string): string | undefined => {
    const value = flag[name];
    if (value === true) throw new Error(`--${name} needs a value`);
    return typeof value === "string" && value.length > 0 ? value : undefined;
  };
  const cookieFile = str("rpc-cookie-file") ?? env.QBIT_RPC_COOKIE_FILE;
  const datadir = str("rpc-datadir") ?? env.QBIT_RPC_DATADIR;
  const conf = str("rpc-conf") ?? env.QBIT_RPC_CONF;
  const envLogin = env.QBIT_RPC_USER !== undefined || env.QBIT_RPC_PASSWORD !== undefined;
  const kinds = [cookieFile, datadir, conf].filter((x) => x !== undefined).length + (envLogin ? 1 : 0);
  if (kinds === 0) throw new Error("missing the RPC login: set QBIT_RPC_USER and QBIT_RPC_PASSWORD, or give --rpc-cookie-file, --rpc-datadir or --rpc-conf");
  if (kinds > 1) throw new Error("give one RPC login, not a mix");
  if (cookieFile) return { cookieFile };
  if (datadir) return { cookieFile: cookieFileIn(datadir, network) };
  if (conf) return loginFromConf(conf);
  checkLogin(env.QBIT_RPC_USER ?? "", env.QBIT_RPC_PASSWORD ?? "");
  return { user: env.QBIT_RPC_USER!, password: env.QBIT_RPC_PASSWORD! };
}

export function nodeRpc(url: string, auth: RpcAuth): Rpc {
  return httpRpc(url, auth);
}

const bitsOf = (qbt: number): bigint => {
  const bits = Math.round(qbt * 1e8);
  if (!Number.isSafeInteger(bits) || bits < 0) throw new Error("the node gave a bad amount");
  return BigInt(bits);
};

type TxOut = { confirmations: number; value: number; coinbase: boolean; scriptPubKey: { hex: string } } | null;

export function nodeChain(rpc: Rpc): ChainReads {
  return {
    chain: async () => {
      const info = await rpc.call<{ chain: string; blocks: number; headers: number; initialblockdownload: boolean }>("getblockchaininfo");
      return { chain: info.chain, syncing: info.initialblockdownload || info.blocks !== info.headers };
    },
    tipHeight: () => tipOf(rpc),
    blockHash: (height) => rpc.call<string>("getblockhash", [height]),
    output: async (outpoint): Promise<OutputFact> => {
      const [txid, vout] = outpoint.split(":");
      const withMempool = await rpc.call<TxOut>("gettxout", [txid, Number(vout), true]);
      const chainOnly = withMempool ? withMempool : await rpc.call<TxOut>("gettxout", [txid, Number(vout), false]);
      const out = withMempool ?? chainOnly;
      if (!out) {
        return { outpoint, exists: false, spent: true, mempoolSpent: false, confirmations: 0, coinbaseImmature: false };
      }
      return {
        outpoint,
        exists: true,
        spent: false,
        mempoolSpent: withMempool === null,
        value: bitsOf(out.value),
        scriptHex: out.scriptPubKey.hex,
        confirmations: out.confirmations,
        coinbaseImmature: out.coinbase && out.confirmations < COINBASE_MATURITY,
      };
    },
  };
}
