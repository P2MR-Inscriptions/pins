// SPDX-License-Identifier: Apache-2.0

/**
 * Operator commands for the sale signer. Run as the signer's user, with the signer's environment file, while the
 * service is stopped (each command takes the store lock, so it refuses while the signer or another command runs):
 *   node --experimental-strip-types packages/sale-engine/signer/cli.ts stop --height <h>
 *   node --experimental-strip-types packages/sale-engine/signer/cli.ts resume --reason "<what was reviewed>" [--rescan-from <h>]
 *   node --experimental-strip-types packages/sale-engine/signer/cli.ts record --out <file> [--draft]
 *   node --experimental-strip-types packages/sale-engine/signer/cli.ts status [--json]
 *   node --experimental-strip-types packages/sale-engine/signer/cli.ts sweep-check --indexer-url <url> `--unsold-inscription` <id>
 *        --funding <funding.json> --out <sweep-bundle.json> [--min-confirmations n]
 * `sweep-check` (after the sale, service stopped) proves from the journal, the signer's node and the indexer that no
 * item can still move through L_sale, and writes the bundle the offline `sale-setup.ts sweep` signs from (sweep.ts).
 * `status` is read-only and runs while the signer runs (status.ts); it exits 0 (OK), 1 (WARNING) or 2 (CRITICAL).
 * deploy/bin/pins-sale wraps this file. No key is read by any command.
 */
import { activeCollection } from "../collection.ts";
import { unitName } from "./env.ts";
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { signerConfig } from "./config.ts";
import { FeedStore } from "./feed-store.ts";
import { Journal } from "./journal.ts";
import { resumeSale, saleRecordOf, stopSale } from "./operator.ts";
import { socketAnswers } from "./socket.ts";
import { nodeHealth, nodeHealthProblems, signerNodeConfig, signerNodeRpc } from "./node.ts";
import { outputFacts } from "../setup/setup.ts";
import { bundleProblems, bundleText, collectSweepBundle, fileSha256, journalEvidence, journalMarker, readJournalStrict, sha256Hex, type FundingRef, type SweepReads } from "./sweep.ts";
import { askSigner, feedHealth, formatStatus, journalHealth, statusVerdict, type SignerStatus, type StatusReport } from "./status.ts";
import { loadItems, StoreLocked, storeFiles, takeStoreLock, type StoreLockRelease } from "./store.ts";

/** The flag that names the P2MR Inscription of the unsold items (sweep-check). */
const UNSOLD_FLAG = "--unsold-inscription";
const [command, ...rest] = process.argv.slice(2);
const { values } = parseArgs({ args: rest, options: { height: { type: "string" }, reason: { type: "string" }, "rescan-from": { type: "string" }, out: { type: "string" }, draft: { type: "boolean" }, json: { type: "boolean" }, "indexer-url": { type: "string" }, "unsold-inscription": { type: "string" }, funding: { type: "string" }, "min-confirmations": { type: "string" } } });
if (command === "status") {
  // Any failure of the check itself is CRITICAL (exit 2), never mistaken for a WARNING.
  process.on("uncaughtException", (error) => {
    process.stdout.write(`sale status: CRITICAL\n  - the status check failed: ${error instanceof Error ? error.message : "unknown"}\n`);
    process.exit(2);
  });
}
const config = signerConfig(process.env);
if (command === "status") {
  const files = storeFiles(config.store);
  const report: StatusReport = { now: Date.now(), signer: null, signerError: null, node: null, journal: journalHealth(files.journal), feed: feedHealth(files.feed) };
  try {
    report.signer = await askSigner<SignerStatus>(config.socket, "status");
  } catch (error) {
    report.signerError = error instanceof Error ? error.message : "no answer";
  }
  try {
    const health = await nodeHealth(signerNodeRpc(signerNodeConfig(process.env, config.network)));
    const nowS = Math.floor(Date.now() / 1000);
    report.node = { problems: nodeHealthProblems(health, nowS, config.network), tipAgeSeconds: nowS - health.tipTime, blocks: health.blocks, headers: health.headers, peers: health.peers };
  } catch {
    report.node = null;
  }
  const verdict = statusVerdict(report);
  process.stdout.write(values.json ? `${JSON.stringify({ verdict, report })}\n` : formatStatus(report, verdict));
  process.exit(verdict.exitCode);
}
if (await socketAnswers(config.socket)) {
  process.stderr.write(`a signer answers on ${config.socket}; stop the service first (systemctl stop ${unitName("signer")})\n`);
  process.exit(1);
}
let storeLock: StoreLockRelease = Object.assign(() => undefined, { assertHeld: () => undefined });
try {
  storeLock = takeStoreLock(config.store);
} catch (error) {
  process.stderr.write(`${error instanceof StoreLocked ? error.message : "the store lock could not be taken"}\n`);
  process.exit(1);
}
const files = storeFiles(config.store);
if (command === "stop") {
  stopSale(files, Number(values.height), () => storeLock.assertHeld());
  process.stdout.write(`sale stopped at ${values.height}: start the signer again to refund every open commitment\n`);
} else if (command === "resume") {
  const halt = resumeSale(files, values.reason ?? "", values["rescan-from"] === undefined ? undefined : Number(values["rescan-from"]), () => storeLock.assertHeld());
  process.stdout.write(`halt cleared: ${halt}\n`);
} else if (command === "sweep-check") {
  for (const name of ["indexer-url", "unsold-inscription", "funding", "out"] as const) if (!values[name]) throw new Error(`--${name} is required`);
  const feed = FeedStore.open(files.feed);
  const items = loadItems(config.store, config.orderSha256, false, activeCollection(process.env).orderDigestTag);
  const { evidence, problems } = journalEvidence(readJournalStrict(files.journal), feed, items);
  if (!evidence) {
    process.stderr.write(`the sweep is refused:\n  ${problems.join("\n  ")}\n`);
    process.exit(1);
  }
  const rpc = signerNodeRpc(signerNodeConfig(process.env, config.network));
  const indexer = values["indexer-url"] as string;
  const bundle = await collectSweepBundle({
    evidence,
    feed,
    feedSha256: fileSha256(files.feed),
    journal: journalMarker(files.journal),
    network: config.network,
    unsoldAddress: config.unsoldAddress,
    unsoldInscription: (values["unsold-inscription"] as string).trim(),
    funding: JSON.parse(readFileSync(values.funding as string, "utf8")) as FundingRef[],
    minConfirmations: values["min-confirmations"] ? Number(values["min-confirmations"]) : undefined,
    outputFacts,
    reads: {
      tip: () => rpc<number>("getblockcount"),
      blockHash: (height) => rpc<string>("getblockhash", [height]),
      // include the mempool, so an output already spent by an unconfirmed transaction reads as
      // spent (an item or funding coin moving right now is refused) and a mempool-only output has 0 confirmations.
      txout: (txid, vout) => rpc("gettxout", [txid, vout, true]),
      indexerOutput: async (outpoint) => {
        const answer = await fetch(new URL(`/output/${outpoint}`, indexer));
        // The indexer's answer is checked field by field in sweep.ts (collectSweepBundle), with the tip it was read at.
        if (!answer.ok) return null;
        const tip = /^(\d+):([0-9a-f]{64})$/.exec(answer.headers.get("x-indexed-tip") ?? "");
        return { ...((await answer.json()) as object), tip: tip ? { height: Number(tip[1]), hash: tip[2] } : null };
      },
      indexerInscription: async (id) => {
        const answer = await fetch(new URL(`/inscription/${id}`, indexer));
        if (!answer.ok) return null;
        const tip = /^(\d+):([0-9a-f]{64})$/.exec(answer.headers.get("x-indexed-tip") ?? "");
        const row = (await answer.json()) as NonNullable<Awaited<ReturnType<SweepReads["indexerInscription"]>>>["row"];
        return { row, tip: tip ? { height: Number(tip[1]), hash: tip[2] } : null };
      },
    },
  });
  const doubts = bundleProblems(bundle);
  if (doubts.length > 0) {
    process.stderr.write(`the sweep is refused:\n  ${doubts.join("\n  ")}\n`);
    process.exit(1);
  }
  const text = bundleText(bundle);
  writeFileSync(values.out as string, text, { mode: 0o600, flag: "wx" });
  process.stdout.write(`${values.out}: ${bundle.unsold.length} items to sweep, ${bundle.delivered.length} delivered, ${bundle.commitments.length} commitments settled; copy it and feed.json to the offline computer\n`);
  // the offline step requires this digest; carry it by a separate channel (read it off this screen).
  process.stdout.write(`bundle sha256: ${sha256Hex(text)}\n`);
} else if (command === "record") {
  if (!values.out) throw new Error("--out is required");
  const { journal, records } = Journal.open(files.journal);
  journal.close();
  const { record, problems } = saleRecordOf(records, FeedStore.open(files.feed), loadItems(config.store, config.orderSha256, false, activeCollection(process.env).orderDigestTag), Boolean(values.draft));
  writeFileSync(values.out, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o644 });
  process.stdout.write(`${values.out}: ${record.assignments.length} assignments, ${record.swept.length} items to sweep${problems.length ? `; DRAFT, ${problems.length} open points` : ""}\n`);
} else {
  process.stderr.write(`usage: cli.ts status [--json] | sweep-check --indexer-url <url> ${UNSOLD_FLAG} <id> --funding <file> --out <file> | stop --height <h> | resume --reason <text> [--rescan-from <h>] | record --out <file> [--draft]\n`);
  process.exit(2);
}
