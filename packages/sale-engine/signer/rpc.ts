// SPDX-License-Identifier: Apache-2.0

/**
 * JSON-RPC client for the local Qbit node. Credentials come from a file, read on every call:
 * the node's `.cookie` (PINS_RPC_COOKIE_FILE) or a `qbit.conf` with `rpcuser` and
 * `rpcpassword` (PINS_RPC_CONF). They are never taken from a command line, never logged,
 * and never put in an error message. The URL must be loopback and carry no credentials.
 */
import { readFileSync } from "node:fs";
import { envName } from "./env.ts";

export type RpcAuthSource = { cookieFile?: string; confFile?: string };

/** `user:password` from a cookie file body (`__cookie__:hex`). */
export function authFromCookie(text: string): string {
  const line = text.split(/\r?\n/)[0]?.trim() ?? "";
  if (!/^[^:\s]+:\S+$/.test(line)) throw new Error("RPC cookie file is not user:password");
  return line;
}

/** `user:password` from a qbit.conf body. The last rpcuser and rpcpassword win, as in the node. */
export function authFromConf(text: string): string {
  let user = "";
  let password = "";
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    const match = /^(rpcuser|rpcpassword)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    if (match[1] === "rpcuser") user = match[2];
    else password = match[2];
  }
  if (!user || !password) throw new Error("RPC conf file has no rpcuser and rpcpassword");
  return `${user}:${password}`;
}

export function rpcUrl(value: string | undefined, network: "regtest" | "testnet4" | "mainnet"): URL {
  const fallback = network === "mainnet" ? "http://127.0.0.1:8352/" : network === "testnet4" ? "http://127.0.0.1:48352/" : "http://127.0.0.1:18443/";
  const url = new URL(value?.trim() || fallback);
  if (url.protocol !== "http:") throw new Error(`${envName("RPC_URL")} must be http on loopback`);
  if (url.username || url.password) throw new Error(`${envName("RPC_URL")} must not carry credentials`);
  if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost" && url.hostname !== "[::1]") throw new Error(`${envName("RPC_URL")} must be loopback`);
  return url;
}

export class RpcError extends Error {
  readonly code: number | null;
  constructor(code: number | null, message: string) {
    super(message);
    this.code = code;
  }
}

export type NodeRpc = <T>(method: string, params?: unknown[]) => Promise<T>;

function readAuth(source: RpcAuthSource): string {
  if (source.cookieFile) return authFromCookie(readFileSync(source.cookieFile, "utf8"));
  if (source.confFile) return authFromConf(readFileSync(source.confFile, "utf8"));
  throw new Error(`set ${envName("RPC_COOKIE_FILE")} or ${envName("RPC_CONF")}`);
}

export function nodeRpc(url: URL, source: RpcAuthSource, timeoutMs = 60_000): NodeRpc {
  return async <T>(method: string, params: unknown[] = []): Promise<T> => {
    let auth: string;
    try {
      auth = readAuth(source);
    } catch (error) {
      // The reason (it may name a file) goes to the server log only, never into an answer.
      console.error(`node credentials unavailable: ${error instanceof Error ? error.message : "read failed"}`);
      throw new RpcError(null, "node credentials unavailable; see the server log");
    }
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Basic ${Buffer.from(auth).toString("base64")}` },
        body: JSON.stringify({ jsonrpc: "1.0", id: "sale", method, params }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new RpcError(null, `node unreachable (${method})`);
    }
    if (response.status === 401 || response.status === 403) throw new RpcError(null, "node refused the credentials");
    const body = (await response.json().catch(() => null)) as { result?: T; error?: { code: number; message: string } | null } | null;
    if (!body) throw new RpcError(null, `node answered ${response.status} without JSON (${method})`);
    if (body.error) throw new RpcError(body.error.code, `${method}: ${body.error.message}`);
    return body.result as T;
  };
}

/** The client this server uses, from its environment. */
export function envRpc(env: Record<string, string | undefined>, network: "regtest" | "testnet4" | "mainnet"): NodeRpc {
  return nodeRpc(rpcUrl(env[envName("RPC_URL")], network), { cookieFile: env[envName("RPC_COOKIE_FILE")]?.trim() || undefined, confFile: env[envName("RPC_CONF")]?.trim() || undefined });
}
