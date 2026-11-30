// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { assertRpcEndpoint } from "../../packages/indexer/rpc.ts";
import { cookieFileFromEnv, parseQbitConf } from "../scripts/credentials.ts";
import { assertHttpUrl, isLoopbackHost } from "./net.ts";
import { profile } from "./profile.ts";

export type Manifest = {
  note?: string;
  name: string;
  supply: number;
  first: number;
  genesisId: string;
  merkleRoot: string;
  itemType: string;
  image?: { width: number; height: number };
};

/** A login is a user and a password, or a cookie file (then `user` and `password` are empty and the file is read for every call). */
export type RpcConfig = { url: string; user: string; password: string; cookieFile?: string };

export type ExplorerConfig = {
  host: string;
  port: number;
  indexerUrl: string;
  pollMs: number;
  manifest: Manifest | null;
  manifestPath: string;
  rpc: RpcConfig | null;
  externalExplorer: string | null;
  trustedHosts: string[];
  trustProxy: boolean;
  contentMaxBytes: number;
  contentTimeoutMs: number;
  snapshotTimeoutMs: number;
  ratePerMinute: number;
  /** RATE_LIMIT_LOOPBACK=1: requests from this machine are rate-limited too. By default they are not. */
  rateLimitLoopback: boolean;
  maxConcurrency: number;
  maxInscriptions: number;
  version: string;
};

function int(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} is out of range`);
  return value;
}

/** The manifest is optional: no file means no featured collection. A file that is not JSON is an error, not a missing file. */
export function loadManifest(path: string): Manifest | null {
  let text: string;
  try {
    text = readFileSync(resolve(path), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`the manifest ${path} is not valid JSON: ${error instanceof Error ? error.message : "parse error"}`, { cause: error });
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`the manifest ${path} must be a JSON object`);
  return parsed as Manifest;
}

/** The version of this package, read from package.json so that it is written once. */
export function packageVersion(): string {
  const parsed = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: unknown };
  if (typeof parsed.version !== "string") throw new Error("package.json has no version");
  return parsed.version;
}

function rpcFrom(env: NodeJS.ProcessEnv): RpcConfig | null {
  let user = env.QBIT_RPC_USER ?? "";
  let password = env.QBIT_RPC_PASSWORD ?? "";
  let url = env.QBIT_RPC_URL ?? "";
  const cookieFile = cookieFileFromEnv(env);
  if (cookieFile !== undefined && (user || password)) throw new Error("give one RPC login: QBIT_RPC_USER with QBIT_RPC_PASSWORD, or QBIT_RPC_COOKIE_FILE or QBIT_RPC_DATADIR, not both");
  if ((cookieFile !== undefined ? !url : !user || !password || !url) && env.QBIT_CONF) {
    const conf = parseQbitConf(readFileSync(resolve(env.QBIT_CONF), "utf8"));
    if (cookieFile === undefined && !user) user = conf.rpcuser ?? "";
    if (cookieFile === undefined && !password) password = conf.rpcpassword ?? "";
    if (!url) url = `http://${conf.rpcbind && isLoopbackHost(conf.rpcbind) ? conf.rpcbind : "127.0.0.1"}:${conf.rpcport || "8352"}/`;
  }
  if (cookieFile !== undefined) {
    if (!url) throw new Error("set QBIT_RPC_URL (an address on this machine) with QBIT_RPC_COOKIE_FILE or QBIT_RPC_DATADIR");
    assertHttpUrl(url, "QBIT_RPC_URL", true);
    assertRpcEndpoint(url, { cookieFile });
    return { url, user: "", password: "", cookieFile };
  }
  if (!url && !user && !password) return null;
  if (!url || !user || !password) throw new Error("set QBIT_RPC_URL with QBIT_RPC_USER and QBIT_RPC_PASSWORD, or with QBIT_RPC_COOKIE_FILE or QBIT_RPC_DATADIR, or point QBIT_CONF at a qbit.conf");
  assertHttpUrl(url, "QBIT_RPC_URL", true);
  if (/[\r\n\0]/.test(user) || /[\r\n\0]/.test(password)) throw new Error("RPC credentials must be a single line");
  return { url, user, password };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ExplorerConfig {
  const host = env.HOST || "127.0.0.1";
  if (profile.forceLoopbackBind && !isLoopbackHost(host)) {
    throw new Error("this build only listens on loopback");
  }
  const indexerUrl = (env.INDEXER_URL || "http://127.0.0.1:8787").replace(/\/+$/, "");
  assertHttpUrl(indexerUrl, "INDEXER_URL", true);
  let externalExplorer: string | null = null;
  if (env.EXPLORER_URL) {
    assertHttpUrl(env.EXPLORER_URL, "EXPLORER_URL", false);
    externalExplorer = env.EXPLORER_URL.replace(/\/+$/, "");
  }
  const manifestPath = env.MANIFEST || profile.defaultManifest;
  return {
    host,
    port: int(env, "PORT", 8080, 1, 65535),
    indexerUrl,
    pollMs: Math.max(1000, int(env, "POLL_MS", 5000, 1000, 3_600_000)),
    manifest: loadManifest(manifestPath),
    manifestPath,
    rpc: rpcFrom(env),
    externalExplorer,
    trustedHosts: (env.TRUSTED_HOSTS || "").split(",").map((host) => host.trim().toLowerCase()).filter(Boolean),
    trustProxy: env.TRUST_PROXY === "1",
    contentMaxBytes: int(env, "CONTENT_MAX_BYTES", 2_000_000, 1, 32_000_000),
    contentTimeoutMs: int(env, "CONTENT_TIMEOUT_MS", 30_000, 1000, 120_000),
    snapshotTimeoutMs: int(env, "SNAPSHOT_TIMEOUT_MS", 180_000, 1000, 600_000),
    ratePerMinute: int(env, "RATE_PER_MINUTE", 2000, 1, 100_000),
    rateLimitLoopback: env.RATE_LIMIT_LOOPBACK === "1",
    maxConcurrency: int(env, "MAX_CONCURRENCY", 128, 1, 1000),
    maxInscriptions: int(env, "MAX_INSCRIPTIONS", 200_000, 1, 5_000_000),
    version: packageVersion(),
  };
}

export const config = loadConfig();
