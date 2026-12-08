// SPDX-License-Identifier: Apache-2.0

/**
 * The sale signer service. Run by systemd as its own user (deploy/systemd/pins-sale-signer.service):
 *   node --experimental-strip-types packages/sale-engine/signer/main.ts
 * It refuses to start:
 *   - without the unsold address, or with one that is S_item or R_v;
 *   - with a feed of another network, or a hot key that is not K_hot;
 * A feed that records `sale stopped`, or PINS_SALE_STOPPED=1, starts it stopped: K_hot is never loaded and only
 * refunds now (server_secret) are sent.
 *   - with an item order whose digest is not PINS_SALE_ORDER_SHA256, or an item with no cold signature;
 *   - with any node but its own (node.ts), or one that cannot give the spent outputs of a block;
 *   - with an unassigned item that is not unspent, v_U bits, at S_item;
 *   - while another signer answers on its socket, or another process holds the store lock.
 */
import { init, verify } from "@qbit-oss/pqc";
import { addressToScriptPubKey } from "@qbit-oss/protocol";
import { toHex } from "../../sale/committed.ts";
import { rpcChain } from "./chain.ts";
import { credential, signerConfig } from "./config.ts";
import { activeCollection } from "../collection.ts";
import { calibrateSigningRate } from "./pool.ts";
import { Engine } from "./engine.ts";
import { FeedStore } from "./feed-store.ts";
import { Journal } from "./journal.ts";
import {
  itemProblems,
  nodeFacts,
  nodeHealth,
  nodeHealthProblems,
  nodeIdentityProblems,
  signerNodeConfig,
  signerNodeRpc,
} from "./node.ts";
import { signerPool, type Signer } from "./pool.ts";
import { serve, socketAnswers } from "./socket.ts";
import { loadItems, StoreLocked, storeFiles, takeStoreLock, type StoreLockRelease } from "./store.ts";

const refuse = (reason: string): never => {
  process.stderr.write(`sale signer refuses to start: ${reason}\n`);
  process.exit(1);
};

const config = signerConfig(process.env);
// The collection: from setCollection (a site entry point) or the file named by <NAMESPACE>_SALE_COLLECTION.
const COLLECTION = (() => {
  try {
    return activeCollection(process.env);
  } catch (error) {
    return refuse(error instanceof Error ? error.message : "the collection config");
  }
})();
const node = signerNodeConfig(process.env, config.network);
await init();
if (await socketAnswers(config.socket)) refuse(`another signer answers on ${config.socket}`);
// the store lock is held for the signer's whole life, taken before any state is read.
let releaseLock: StoreLockRelease = Object.assign(() => undefined, { assertHeld: () => undefined });
try {
  releaseLock = takeStoreLock(config.store);
} catch (error) {
  refuse(error instanceof StoreLocked ? error.message : `the store lock: ${error instanceof Error ? error.message : "failed"}`);
}
const files = storeFiles(config.store);
const feed = FeedStore.open(files.feed, { repair: true, onRepair: (text) => process.stdout.write(`${text}\n`), guard: () => releaseLock.assertHeld() });
const terms = feed.state.terms;
if (!terms) refuse("the feed has no terms");
if (terms?.network !== config.network)
  refuse(`the feed is for ${terms?.network}, this signer runs on ${config.network}`);
const stopped = config.stopped || Boolean(feed.state.stopped);
const unsoldScript = toHex(addressToScriptPubKey(config.unsoldAddress));
if (unsoldScript === terms?.S_item || unsoldScript === terms?.R_v)
  refuse("the unsold address is the item script or the payment script; it must be the cold vault");
const items = loadItems(config.store, config.orderSha256, !stopped, COLLECTION.orderDigestTag);

const rpc = signerNodeRpc(node);
const problems = nodeIdentityProblems(node, await nodeFacts(node, rpc));
if (problems.length > 0) refuse(`not the signer's own node: ${problems.join("; ")}`);
// the node's freshness, at start (refuse) and on every pass (no deliveries while it is not fresh).
const healthNow = async (): Promise<string | null> => {
  const issues = nodeHealthProblems(await nodeHealth(rpc), Math.floor(Date.now() / 1000), config.network);
  return issues.length > 0 ? issues.join("; ") : null;
};
const startHealth = await healthNow();
if (startHealth) refuse(`the node is not ready: ${startHealth}`);
const chain = rpcChain(rpc);
const tip = await chain.tip();
if (tip >= config.scanFrom) await chain.block(config.scanFrom);

const serverSecret = credential(process.env, "sale-server-secret", 32);
const { journal, records } = Journal.open(files.journal, { guard: () => releaseLock.assertHeld() });
// Admission control starts from this host's own rate: a few signatures with a throwaway key, never K_hot,
// times the worker count. The engine replaces it with the rate it measures while signing.
const signingRate = stopped ? null : calibrateSigningRate(config.workers);
let signer: Signer | null = null;
const engineOf = (hot: Signer | null): Engine =>
  new Engine({
    chain,
    journal,
    records,
    feed,
    items,
    signer: hot,
    serverSecret,
    health: healthNow,
    wake: () => wake(),
    itemName: COLLECTION.itemName,
    parallel: config.parallel,
    admission: signingRate === null ? undefined : { signaturesPerSecond: signingRate, margin: config.admissionMargin },
    scanFrom: config.scanFrom,
    verifyCold: (message, signature) =>
      signature.length === 3681 &&
      signature[3680] === 0x83 &&
      verify(
        Uint8Array.from(Buffer.from(terms?.K_cold ?? "", "hex")),
        message,
        signature.slice(0, 3680),
      ),
  });
// Items first, with no key loaded: the check needs only the journal and the node.
const check = engineOf(null);
const itemIssues = await itemProblems(check.unassigned(), (txid, vout) => chain.utxo(txid, vout), {
  v_U: BigInt(terms?.v_U ?? "0"),
  S_item: Buffer.from(terms?.S_item ?? "", "hex"),
});
if (itemIssues.length > 0)
  refuse(
    `${itemIssues.length} items are not where items.json says: ${itemIssues.slice(0, 3).join("; ")}`,
  );
if (!stopped) {
  const hot = credential(process.env, "sale-hot-key", 64);
  if (toHex(hot.subarray(32)) !== terms?.K_hot) {
    hot.fill(0);
    refuse("the hot key credential is not the K_hot of the feed");
  }
  signer = await signerPool(hot, config.workers);
  hot.fill(0);
}
const engine = signer ? engineOf(signer) : check;

let timer: NodeJS.Timeout | null = null;
const run = (): void => {
  engine
    .tick()
    .catch((error: unknown) =>
      process.stderr.write(`tick failed: ${error instanceof Error ? error.message : "unknown"}\n`),
    );
};
const wake = (): void => {
  if (timer) clearTimeout(timer);
  timer = setTimeout(run, 250);
};
const server = serve(config.socket, engine, feed, wake, { unsoldAddress: config.unsoldAddress });
const interval = setInterval(run, 10_000);
run();
process.stdout.write(
  `sale signer ready on ${config.network}${stopped ? " (stopped sale: refunds only)" : ""}\n`,
);

const shutdown = (): void => {
  clearInterval(interval);
  server.close();
  const done = (): void => {
    journal.close();
    releaseLock();
    process.exit(0);
  };
  if (signer) void signer.close().finally(done);
  else done();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
