// SPDX-License-Identifier: Apache-2.0

/**
 * The signer's own node (DECISIONS: node option B). The signer talks only to a pruned Qbit Core node of its own:
 * loopback, its own RPC port, its own data directory, a cookie readable only by the signer's user, no wallet,
 * and a prune target of at least 2,000 MiB. The site cannot reach that node, so a compromised site can neither
 * starve the signer's view of the chain nor change it.
 *
 * At start the signer refuses any other node: a port that is the network's default (the site's node), a node whose
 * log path is not in the configured data directory, a cookie another user could read, a loaded wallet, another
 * chain, or a node that keeps less than 2,000 MiB of blocks. The site's PINS_RPC_* settings are refused
 * outright, so the two can never be pointed at the same node by mistake.
 *
 *   PINS_SALE_NODE_PORT      the RPC port of the signer's node (not the network default)
 *   PINS_SALE_NODE_DATADIR   the node's data directory (absolute); the cookie is <datadir>/<network dir>/.cookie
 */
import { statSync } from "node:fs";
import { envName } from "./env.ts";
import { isAbsolute, join, normalize } from "node:path";
import { toHex } from "../../sale/committed.ts";
import type { Network } from "../../sale/feed.ts";
import { nodeRpc, type NodeRpc } from "./rpc.ts";

export const DEFAULT_RPC_PORT: Record<Network, number> = {
  mainnet: 8352,
  testnet4: 48352,
  regtest: 18452,
};
const CHAIN_NAME: Record<Network, string> = {
  mainnet: "main",
  testnet4: "testnet4",
  regtest: "regtest",
};
const NETWORK_DIR: Record<Network, string> = {
  mainnet: "",
  testnet4: "testnet4",
  regtest: "regtest",
};
/** 2,000 MiB, the smallest prune target the signer accepts. */
export const MIN_PRUNE_BYTES = 2_000 * 1024 * 1024;

export type SignerNode = {
  network: Network;
  port: number;
  datadir: string;
  netdir: string;
  cookieFile: string;
};

export function signerNodeConfig(
  env: Record<string, string | undefined>,
  network: Network,
): SignerNode {
  for (const name of [envName("RPC_URL"), envName("RPC_COOKIE_FILE"), envName("RPC_CONF")]) {
    if (env[name]?.trim())
      throw new Error(
        `${name} is the site's node setting; the signer uses only its own node (${envName("SALE_NODE_PORT")}, ${envName("SALE_NODE_DATADIR")})`,
      );
  }
  const port = Number(env[envName("SALE_NODE_PORT")]);
  if (!Number.isInteger(port) || port < 1024 || port > 65535)
    throw new Error(`${envName("SALE_NODE_PORT")} must be the RPC port of the signer's own node`);
  if (port === DEFAULT_RPC_PORT[network])
    throw new Error(
      `${envName("SALE_NODE_PORT")} is the ${network} default port, which belongs to the site's node; give the signer's node its own port`,
    );
  const datadir = env[envName("SALE_NODE_DATADIR")]?.trim();
  if (!datadir || !isAbsolute(datadir))
    throw new Error(
      `${envName("SALE_NODE_DATADIR")} must be the absolute data directory of the signer's own node`,
    );
  const netdir = normalize(join(datadir, NETWORK_DIR[network]));
  // a node running as its own user keeps its data directory at 0700, so its cookie is written elsewhere
  // (rpccookiefile=, in a directory the shared group can enter) and named here.
  const cookie = env[envName("SALE_NODE_COOKIE")]?.trim();
  if (cookie !== undefined && cookie !== "" && !isAbsolute(cookie))
    throw new Error(`${envName("SALE_NODE_COOKIE")} must be an absolute path (the node's rpccookiefile)`);
  return {
    network,
    port,
    datadir: normalize(datadir),
    netdir,
    cookieFile: cookie ? normalize(cookie) : join(netdir, ".cookie"),
  };
}

export type NodeFacts = {
  chain: string;
  /** From getrpcinfo; it names the node's own data directory. */
  logpath: string | null;
  /** From listwallets; null when the node runs with -disablewallet. */
  wallets: string[] | null;
  pruned: boolean;
  pruneTargetBytes: number | null;
  cookie: { mode: number; uid: number; gid: number } | null;
  uid: number;
  /** The signer's own groups (primary and supplementary). */
  groups: number[];
};

/** How fresh the node is. */
export type NodeHealth = {
  initialBlockDownload: boolean;
  blocks: number;
  headers: number;
  peers: number;
  /** Unix time of the tip block, in seconds. */
  tipTime: number;
};

/** A node older than this at its tip is treated as cut off. */
export const MAX_TIP_AGE_S = 3 * 60 * 60;

/** Why the node cannot be trusted for delivery heights right now; empty when it can. */
export function nodeHealthProblems(health: NodeHealth, nowS: number, network: Network): string[] {
  const problems: string[] = [];
  if (health.initialBlockDownload) problems.push("the node is still in its initial block download");
  if (health.headers > health.blocks + 2) problems.push(`the node has ${health.headers - health.blocks} headers it has not validated`);
  if (network !== "regtest") {
    if (health.peers === 0) problems.push("the node has no peers");
    if (nowS - health.tipTime > MAX_TIP_AGE_S) problems.push(`the node's tip is ${Math.round((nowS - health.tipTime) / 60)} minutes old`);
  }
  return problems;
}

export async function nodeHealth(rpc: NodeRpc): Promise<NodeHealth> {
  const info = await rpc<{ initialblockdownload: boolean; blocks: number; headers: number; bestblockhash: string }>("getblockchaininfo");
  const net = await rpc<{ connections: number }>("getnetworkinfo");
  const header = await rpc<{ time: number }>("getblockheader", [info.bestblockhash]);
  return { initialBlockDownload: info.initialblockdownload, blocks: info.blocks, headers: info.headers, peers: net.connections, tipTime: header.time };
}

/** Every reason this is not the signer's own node; empty when it is. */
export function nodeIdentityProblems(node: SignerNode, facts: NodeFacts): string[] {
  const problems: string[] = [];
  if (facts.chain !== CHAIN_NAME[node.network])
    problems.push(`the node is on chain ${facts.chain}, not ${CHAIN_NAME[node.network]}`);
  if (!facts.logpath || !normalize(facts.logpath).startsWith(`${node.netdir}/`))
    problems.push(
      `the node on port ${node.port} does not use the data directory ${node.datadir}; it is not the signer's node`,
    );
  if (facts.wallets !== null && facts.wallets.length > 0)
    problems.push(
      "the node has a wallet loaded; the signer's node runs with no wallet (disablewallet=1)",
    );
  if (!facts.pruned || facts.pruneTargetBytes === null || facts.pruneTargetBytes < MIN_PRUNE_BYTES)
    problems.push("the signer's node must be pruned with prune=2000 or more (MiB)");
  // the node may run as its own user (rpccookieperms=group): the cookie is then owned by that user and readable
  // through a group the signer is in, a group no other service uses. Nothing may write it but its owner, and no one
  // outside the owner and that group may read it.
  if (!facts.cookie) problems.push(`no cookie at ${node.cookieFile}`);
  else {
    const { mode, uid, gid } = facts.cookie;
    if ((mode & 0o022) !== 0) problems.push("the node's cookie is writable by its group or by everyone");
    if ((mode & 0o007) !== 0) problems.push("the node's cookie is readable by other users; use rpccookieperms=owner or group");
    if ((mode & 0o111) !== 0) problems.push("the node's cookie is executable");
    if (uid !== facts.uid && ((mode & 0o040) === 0 || !facts.groups.includes(gid)))
      problems.push("the node's cookie is not owned by the signer's user and not readable through one of the signer's groups");
  }
  return problems;
}

/** The RPC client of the signer's node: loopback, its port, its cookie. Never credentials on a command line. */
export function signerNodeRpc(node: SignerNode): NodeRpc {
  return nodeRpc(new URL(`http://127.0.0.1:${node.port}/`), { cookieFile: node.cookieFile });
}

export async function nodeFacts(node: SignerNode, rpc: NodeRpc): Promise<NodeFacts> {
  const info = await rpc<{ chain: string; pruned: boolean; prune_target_size?: number }>(
    "getblockchaininfo",
  );
  const rpcInfo = await rpc<{ logpath?: string }>("getrpcinfo");
  let wallets: string[] | null;
  try {
    wallets = await rpc<string[]>("listwallets");
  } catch (error) {
    if (!/method not found/i.test(error instanceof Error ? error.message : "")) throw error;
    wallets = null;
  }
  let cookie: NodeFacts["cookie"];
  try {
    const stat = statSync(node.cookieFile);
    cookie = { mode: stat.mode & 0o777, uid: stat.uid, gid: stat.gid };
  } catch {
    cookie = null;
  }
  return {
    chain: info.chain,
    logpath: rpcInfo.logpath ?? null,
    wallets,
    pruned: info.pruned,
    pruneTargetBytes: typeof info.prune_target_size === "number" ? info.prune_target_size : null,
    cookie,
    uid: process.getuid?.() ?? -1,
    groups: [...new Set([process.getgid?.() ?? -1, ...(process.getgroups?.() ?? [])])],
  };
}

/**
 * The startup check of the items (with the order digest of store.ts): every item not yet assigned must be
 * unspent on the signer's node, with exactly v_U bits, at S_item. Returns the problems; empty when all hold.
 */
export async function itemProblems(
  items: readonly { txid: string; vout: number }[],
  utxo: (txid: string, vout: number) => Promise<{ value: bigint; script: string } | null>,
  expected: { v_U: bigint; S_item: Uint8Array },
): Promise<string[]> {
  const problems: string[] = [];
  const script = toHex(expected.S_item);
  for (const item of items) {
    const out = await utxo(item.txid, item.vout);
    if (!out) problems.push(`item ${item.txid}:${item.vout} is not unspent on the signer's node`);
    else if (out.value !== expected.v_U || out.script !== script)
      problems.push(`item ${item.txid}:${item.vout} is not ${expected.v_U} bits at S_item`);
  }
  return problems;
}
